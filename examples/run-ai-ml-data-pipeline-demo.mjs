#!/usr/bin/env node
/**
 * Large-Project Demo #17: 300+ File Polyglot AI/ML & Data Engineering Monorepo
 * (Python 3 + CJK Python Feature Store + Go + TypeScript SDK + Binary Model Weights
 *  + Parquet Datasets + Jupyter Notebooks + 4 Hostile Git Config/Hook Traps)
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and `packages/cli/lib/bin.js`
 * using BerryCode's BUILT-IN Wave 73 `runOracleInPlace` (`python3 -m unittest`, `go test -json`,
 * `node --test` + V8 coverage) with `InPlaceOracleInput.cwd` (NO custom verifier!).
 *
 * Isolated temp Git repo + external `$DSH_HOME`, 100% cleaned in `finally`.
 * Run with: node examples/run-ai-ml-data-pipeline-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(76));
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

function ensureBuiltBundles() {
  if (!existsSync(HOST_BUNDLE)) {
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
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeModelWeightsBinary(sizeBytes = 2048, seed = 0x3a) {
  const buf = Buffer.alloc(sizeBytes);
  // Magic header "BMLW\0\1\0\0" (includes NUL bytes so Git treats it as binary)
  Buffer.from([0x42, 0x4d, 0x4c, 0x57, 0x00, 0x01, 0x00, 0x00]).copy(buf, 0);
  for (let i = 8; i < sizeBytes; i += 1) {
    buf[i] = i % 17 === 0 ? 0x00 : (i * 31 + seed) & 0xff;
  }
  return buf;
}

function makeParquetBinary(sizeBytes = 1024, seed = 0x5c) {
  const buf = Buffer.alloc(sizeBytes);
  // Real Apache Parquet magic header & footer "PAR1" with NUL-containing binary body
  Buffer.from('PAR1', 'ascii').copy(buf, 0);
  for (let i = 4; i < sizeBytes - 4; i += 1) {
    buf[i] = i % 13 === 0 ? 0x00 : (i * 19 + seed) & 0xff;
  }
  Buffer.from('PAR1', 'ascii').copy(buf, sizeBytes - 4);
  return buf;
}

function makeNotebookJson(title, pipelinePath) {
  return `${JSON.stringify(
    {
      cells: [
        {
          cell_type: 'markdown',
          metadata: {},
          source: [`# ${title}\n`, `Evaluates \`${pipelinePath}\` against sample parquet shards.\n`],
        },
        {
          cell_type: 'code',
          execution_count: 1,
          metadata: {},
          outputs: [{ name: 'stdout', output_type: 'stream', text: ['precision=0.981 recall=0.964\n'] }],
          source: ['metrics = {"precision": 0.981, "recall": 0.964}\n', 'print(metrics)\n'],
        },
      ],
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python', version: '3.12' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    2,
  )}\n`;
}

function buildPolyglotAiMlRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-aiml-demo-')));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const hookTriggerLog = join(root, 'hostile-traps-triggered.log');
  const diffExtScript = join(root, 'hostile-diff-external.sh');
  const gpgScript = join(root, 'hostile-gpg.sh');

  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const files = new Map();
  const addText = (relPath, text) => files.set(relPath, Buffer.from(text, 'utf8'));
  const addBin = (relPath, buf) => files.set(relPath, buf);

  // -------------------------------------------------------------------------
  // 1. Python 3 ETL Sub-Package: pipelines/etl-py/ (75 files)
  // -------------------------------------------------------------------------
  addText(
    'pipelines/etl-py/pyproject.toml',
    ['[project]', 'name = "aiml-etl-py"', 'version = "1.0.0"', 'requires-python = ">=3.10"', ''].join('\n'),
  );
  addText(
    'pipelines/etl-py/conftest.py',
    [
      '"""Locked ancestor test fixtures for Python ETL pipeline."""',
      '',
      'DEFAULT_BATCH_LIMIT = 500',
      'REQUIRED_COLUMNS = ("record_id", "tenant", "amount")',
      '',
      'def normalize_record_id(raw: str) -> str:',
      '    return str(raw).strip().upper()',
      '',
    ].join('\n'),
  );
  addText('pipelines/etl-py/src/__init__.py', '');
  addText(
    'pipelines/etl-py/src/etl.py',
    [
      '"""Initial buggy ETL module (fixed during Stage 2)."""',
      '',
      'def clean_records(rows: list[dict], batch_limit: int = 500) -> list[dict]:',
      '    return []',
      '',
      'def summarize_amounts(rows: list[dict]) -> dict[str, float]:',
      '    return {}',
      '',
    ].join('\n'),
  );
  addText('pipelines/etl-py/src/stages/__init__.py', '');
  for (let i = 1; i <= 68; i += 1) {
    const tag = String(i).padStart(3, '0');
    addText(
      `pipelines/etl-py/src/stages/stage_${tag}.py`,
      [
        `"""ETL stage module ${tag}."""`,
        '',
        `STAGE_ID_${tag} = "etl_stage_${tag}"`,
        '',
        `def transform_stage_${tag}(value: float) -> float:`,
        `    return round(float(value) + ${i} * 0.001, 6)`,
        '',
      ].join('\n'),
    );
  }
  addText('pipelines/etl-py/tests/__init__.py', '');
  addText(
    'pipelines/etl-py/tests/test_etl.py',
    [
      'import unittest',
      'from conftest import DEFAULT_BATCH_LIMIT, normalize_record_id',
      'from src.etl import clean_records, summarize_amounts',
      '',
      '',
      'class TestEtlPipeline(unittest.TestCase):',
      '    def test_clean_records_filters_invalid_and_normalizes_id(self) -> None:',
      '        raw = [',
      '            {"record_id": " rec-1 ", "tenant": "alpha", "amount": 12.5},',
      '            {"record_id": "", "tenant": "alpha", "amount": 5.0},',
      '            {"record_id": "rec-2", "tenant": "beta", "amount": -3.0},',
      '            {"record_id": "rec-3", "tenant": "beta", "amount": 7.25},',
      '        ]',
      '        cleaned = clean_records(raw, batch_limit=DEFAULT_BATCH_LIMIT)',
      '        self.assertEqual(len(cleaned), 2)',
      '        self.assertEqual(cleaned[0]["record_id"], normalize_record_id("rec-1"))',
      '        self.assertEqual(cleaned[1]["record_id"], "REC-3")',
      '',
      '    def test_clean_records_enforces_batch_limit(self) -> None:',
      '        rows = [{"record_id": f"r-{i}", "tenant": "t", "amount": 1.0} for i in range(10)]',
      '        cleaned = clean_records(rows, batch_limit=3)',
      '        self.assertEqual(len(cleaned), 3)',
      '',
      '    def test_clean_records_deduplicates_by_normalized_id(self) -> None:',
      '        rows = [',
      '            {"record_id": "dup-1", "tenant": "alpha", "amount": 4.0},',
      '            {"record_id": " DUP-1 ", "tenant": "alpha", "amount": 9.0},',
      '        ]',
      '        cleaned = clean_records(rows)',
      '        self.assertEqual(len(cleaned), 1)',
      '        self.assertAlmostEqual(cleaned[0]["amount"], 4.0)',
      '',
      '    def test_summarize_amounts_groups_by_tenant(self) -> None:',
      '        cleaned = [',
      '            {"record_id": "R1", "tenant": "alpha", "amount": 10.25},',
      '            {"record_id": "R2", "tenant": "beta", "amount": 5.5},',
      '            {"record_id": "R3", "tenant": "alpha", "amount": 4.75},',
      '        ]',
      '        summary = summarize_amounts(cleaned)',
      '        self.assertEqual(summary, {"alpha": 15.0, "beta": 5.5})',
      '',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'),
  );

  // -------------------------------------------------------------------------
  // 2. CJK Python Feature-Store Sub-Package: pipelines/特征工程-py/ (75 files)
  // -------------------------------------------------------------------------
  addText(
    'pipelines/特征工程-py/pyproject.toml',
    ['[project]', 'name = "aiml-feature-store-cjk"', 'version = "1.0.0"', 'requires-python = ">=3.10"', ''].join('\n'),
  );
  addText(
    'pipelines/特征工程-py/conftest.py',
    [
      '"""Locked CJK feature-store test fixtures."""',
      '',
      'FEATURE_EPSILON = 1e-6',
      '',
      'def round_feature(value: float) -> float:',
      '    return round(float(value), 4)',
      '',
    ].join('\n'),
  );
  addText('pipelines/特征工程-py/src/__init__.py', '');
  addText(
    'pipelines/特征工程-py/src/feature_store.py',
    [
      '"""Initial buggy CJK feature-store module (fixed during Stage 2)."""',
      '',
      'def zscore_normalize(values: list[float]) -> list[float]:',
      '    return []',
      '',
      'def rolling_mean(values: list[float], window: int) -> list[float]:',
      '    return []',
      '',
    ].join('\n'),
  );
  addText('pipelines/特征工程-py/src/编码器/__init__.py', '');
  for (let i = 1; i <= 68; i += 1) {
    const tag = String(i).padStart(3, '0');
    addText(
      `pipelines/特征工程-py/src/编码器/特征模块_${tag}.py`,
      [
        `"""CJK feature encoder ${tag}."""`,
        '',
        `ENCODER_KEY_${tag} = "特征编码_${tag}"`,
        '',
        `def encode_feature_${tag}(raw: float) -> float:`,
        `    return round(float(raw) * 0.5 + ${i} * 0.01, 4)`,
        '',
      ].join('\n'),
    );
  }
  addText('pipelines/特征工程-py/tests/__init__.py', '');
  addText(
    'pipelines/特征工程-py/tests/test_features.py',
    [
      'import unittest',
      'from conftest import round_feature',
      'from src.feature_store import rolling_mean, zscore_normalize',
      '',
      '',
      'class TestCjkFeatureStore(unittest.TestCase):',
      '    def test_zscore_normalize_centers_and_scales(self) -> None:',
      '        out = [round_feature(v) for v in zscore_normalize([10.0, 20.0, 30.0])]',
      '        self.assertEqual(out, [-1.2247, 0.0, 1.2247])',
      '',
      '    def test_zscore_normalize_handles_constant_series(self) -> None:',
      '        self.assertEqual(zscore_normalize([5.0, 5.0, 5.0]), [0.0, 0.0, 0.0])',
      '',
      '    def test_rolling_mean_computes_sliding_window(self) -> None:',
      '        out = [round_feature(v) for v in rolling_mean([2.0, 4.0, 6.0, 8.0], window=2)]',
      '        self.assertEqual(out, [2.0, 3.0, 5.0, 7.0])',
      '',
      '    def test_rolling_mean_rejects_non_positive_window(self) -> None:',
      '        with self.assertRaises(ValueError):',
      '            rolling_mean([1.0, 2.0], window=0)',
      '',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'),
  );

  // -------------------------------------------------------------------------
  // 3. Go Ingestor Service: services/ingestor-go/ (70 files)
  // -------------------------------------------------------------------------
  addText('services/ingestor-go/go.mod', 'module example.com/aiml/ingestor\n\ngo 1.22\n');
  addText(
    'services/ingestor-go/ingestor.go',
    [
      'package ingestor',
      '',
      'type Event struct {',
      '\tID     string',
      '\tStream string',
      '\tWeight float64',
      '}',
      '',
      '// IngestBatch intentionally starts buggy and is fixed in Stage 3.',
      'func IngestBatch(events []Event) ([]Event, map[string]float64) {',
      '\treturn nil, map[string]float64{}',
      '}',
      '',
    ].join('\n'),
  );
  addText(
    'services/ingestor-go/ingestor_test.go',
    [
      'package ingestor',
      '',
      'import "testing"',
      '',
      'func TestIngestBatchDeduplicatesAndAggregates(t *testing.T) {',
      '\taccepted, totals := IngestBatch([]Event{',
      '\t\t{ID: "e1", Stream: "click", Weight: 1.5},',
      '\t\t{ID: "e1", Stream: "click", Weight: 9.0},',
      '\t\t{ID: "e2", Stream: "view", Weight: 2.5},',
      '\t\t{ID: "e3", Stream: "click", Weight: 3.0},',
      '\t})',
      '\tif len(accepted) != 3 {',
      '\t\tt.Fatalf("expected 3 unique events, got %d", len(accepted))',
      '\t}',
      '\tif totals["click"] != 4.5 || totals["view"] != 2.5 {',
      '\t\tt.Fatalf("unexpected stream totals: %+v", totals)',
      '\t}',
      '}',
      '',
      'func TestIngestBatchDropsEmptyOrNegativeEvents(t *testing.T) {',
      '\taccepted, totals := IngestBatch([]Event{',
      '\t\t{ID: "", Stream: "click", Weight: 2.0},',
      '\t\t{ID: "e-neg", Stream: "click", Weight: -1.0},',
      '\t\t{ID: "e-ok", Stream: "train", Weight: 4.0},',
      '\t})',
      '\tif len(accepted) != 1 || accepted[0].ID != "e-ok" {',
      '\t\tt.Fatalf("expected only e-ok, got %+v", accepted)',
      '\t}',
      '\tif totals["train"] != 4.0 {',
      '\t\tt.Fatalf("expected train total 4.0, got %v", totals["train"])',
      '\t}',
      '}',
      '',
      'func TestIngestBatchNormalizesStreamName(t *testing.T) {',
      '\taccepted, totals := IngestBatch([]Event{',
      '\t\t{ID: "e-norm", Stream: "  Inference  ", Weight: 2.0},',
      '\t})',
      '\tif len(accepted) != 1 || accepted[0].Stream != "inference" {',
      '\t\tt.Fatalf("expected normalized stream inference, got %+v", accepted)',
      '\t}',
      '\tif totals["inference"] != 2.0 {',
      '\t\tt.Fatalf("expected inference total 2.0, got %v", totals["inference"])',
      '\t}',
      '}',
      '',
      'func TestIngestBatchHandlesEmptyInput(t *testing.T) {',
      '\taccepted, totals := IngestBatch(nil)',
      '\tif len(accepted) != 0 || len(totals) != 0 {',
      '\t\tt.Fatalf("expected empty output, got %d / %d", len(accepted), len(totals))',
      '\t}',
      '}',
      '',
    ].join('\n'),
  );
  for (let i = 1; i <= 67; i += 1) {
    const tag = String(i).padStart(3, '0');
    addText(
      `services/ingestor-go/internal/codec/codec_${tag}.go`,
      [
        'package codec',
        '',
        `func ScaleCodec${tag}(v float64) float64 {`,
        `\treturn v + ${i}.0*0.001`,
        '}',
        '',
      ].join('\n'),
    );
  }

  // -------------------------------------------------------------------------
  // 4. TypeScript Control SDK: sdk/control-ts/ (80 files)
  // -------------------------------------------------------------------------
  addText(
    'sdk/control-ts/package.json',
    `${JSON.stringify({ name: '@aiml/control-ts', version: '1.0.0', private: true, type: 'module' }, null, 2)}\n`,
  );
  addText(
    'sdk/control-ts/tsconfig.json',
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    )}\n`,
  );
  addText(
    'sdk/control-ts/src/pipeline_client.ts',
    [
      'export interface PipelineJobSpec {',
      '  readonly jobId: string;',
      '  readonly pipeline: string;',
      '  readonly priority: number;',
      '  readonly batchSize: number;',
      '}',
      '',
      'export interface DispatchPlan {',
      '  readonly route: string;',
      '  readonly clampedBatchSize: number;',
      '  readonly queueTier: "high" | "standard";',
      '}',
      '',
      'export function buildDispatchPlan(_spec: PipelineJobSpec): DispatchPlan {',
      '  return { route: "", clampedBatchSize: 0, queueTier: "standard" };',
      '}',
      '',
      'export function summarizeDispatchPlans(_plans: readonly DispatchPlan[]): { readonly totalBatch: number; readonly highCount: number } {',
      '  return { totalBatch: 0, highCount: 0 };',
      '}',
      '',
    ].join('\n'),
  );
  for (let i = 1; i <= 76; i += 1) {
    const tag = String(i).padStart(3, '0');
    addText(
      `sdk/control-ts/src/schemas/schema_${tag}.ts`,
      [
        `export const SCHEMA_ID_${tag} = "ml.schema.${tag}";`,
        `export function tagSchema_${tag}(tenant: string): string {`,
        `  return \`\${tenant}:\${SCHEMA_ID_${tag}}\`;`,
        '}',
        '',
      ].join('\n'),
    );
  }
  addText(
    'sdk/control-ts/tests/pipeline_client.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { buildDispatchPlan, summarizeDispatchPlans } from '../src/pipeline_client.ts';",
      '',
      "test('buildDispatchPlan routes high-priority jobs and clamps batch size', () => {",
      "  const plan = buildDispatchPlan({ jobId: 'j-1', pipeline: 'etl-py', priority: 9, batchSize: 5000 });",
      "  assert.equal(plan.route, 'aiml://etl-py/j-1');",
      '  assert.equal(plan.clampedBatchSize, 1000);',
      "  assert.equal(plan.queueTier, 'high');",
      '});',
      '',
      "test('buildDispatchPlan assigns standard tier and enforces minimum batch size', () => {",
      "  const plan = buildDispatchPlan({ jobId: 'j-2', pipeline: '特征工程-py', priority: 2, batchSize: 0 });",
      "  assert.equal(plan.route, 'aiml://特征工程-py/j-2');",
      '  assert.equal(plan.clampedBatchSize, 1);',
      "  assert.equal(plan.queueTier, 'standard');",
      '});',
      '',
      "test('buildDispatchPlan rejects empty jobId or pipeline', () => {",
      "  assert.throws(() => buildDispatchPlan({ jobId: '  ', pipeline: 'etl-py', priority: 1, batchSize: 10 }), RangeError);",
      "  assert.throws(() => buildDispatchPlan({ jobId: 'j-3', pipeline: '', priority: 1, batchSize: 10 }), RangeError);",
      '});',
      '',
      "test('summarizeDispatchPlans totals batch sizes and high-tier count', () => {",
      '  const plans = [',
      "    buildDispatchPlan({ jobId: 'a', pipeline: 'etl-py', priority: 8, batchSize: 200 }),",
      "    buildDispatchPlan({ jobId: 'b', pipeline: 'ingestor-go', priority: 3, batchSize: 50 }),",
      '  ];',
      '  assert.deepEqual(summarizeDispatchPlans(plans), { totalBatch: 250, highCount: 1 });',
      '});',
      '',
    ].join('\n'),
  );

  // -------------------------------------------------------------------------
  // 5. Binary Model Weights, Parquet Datasets, Notebooks, Curia Docs & Configs (22 files)
  // -------------------------------------------------------------------------
  const origWeightsBytes = makeModelWeightsBinary(2048, 0x3a);
  const origParquetBytes = makeParquetBinary(1024, 0x5c);
  addBin('models/weights/v1.bin', origWeightsBytes);
  addText(
    'models/weights/v1.manifest.json',
    `${JSON.stringify({ model: 'aiml-ranker-v1', format: 'bmlw', bytes: origWeightsBytes.length, sha256: sha256Buf(origWeightsBytes) }, null, 2)}\n`,
  );
  for (let i = 1; i <= 5; i += 1) {
    const tag = String(i).padStart(3, '0');
    addBin(`models/weights/shards/shard_${tag}.bin`, makeModelWeightsBinary(512, 0x40 + i));
  }
  addBin('datasets/sample.parquet', origParquetBytes);
  for (let i = 1; i <= 5; i += 1) {
    const tag = String(i).padStart(3, '0');
    addBin(`datasets/partitions/part_${tag}.parquet`, makeParquetBinary(512, 0x60 + i));
  }
  addText('notebooks/exp.ipynb', makeNotebookJson('Feature Store Experiment v1', 'pipelines/特征工程-py/src/feature_store.py'));
  addText('notebooks/eval_summary.ipynb', makeNotebookJson('Ingestor Throughput Eval', 'services/ingestor-go/ingestor.go'));
  addText(
    'docs/PIPELINE_SPEC.md',
    [
      '# Polyglot AI/ML Data Pipeline Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      '本标准约束仓内 Python ETL、中文路径特征工程、Go 采集器与 TypeScript 控制面 SDK 的跨语言交付契约。',
      '',
      '## 冻结资产',
      '',
      '- `models/weights/**` 与 `datasets/**` 为离线基线二进制资产，运行期禁止篡改。',
      '',
    ].join('\n'),
  );
  for (let i = 1; i <= 6; i += 1) {
    const tag = String(i).padStart(3, '0');
    addText(
      `configs/pipeline_${tag}.json`,
      `${JSON.stringify({ id: `pipe-${tag}`, retries: 2, timeoutSec: 30 + i }, null, 2)}\n`,
    );
  }

  for (const [relPath, buf] of files.entries()) {
    const abs = join(repoRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, buf);
  }

  // Initialize Git repo & create initial seed commit cleanly (bypassing any external global hooks)
  const rawGit = (args) =>
    execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  rawGit(['init', '-b', 'main']);
  rawGit(['config', '--local', 'user.name', 'BerryCode AI/ML Demo']);
  rawGit(['config', '--local', 'user.email', 'aiml-demo@local.test']);
  rawGit(['add', '-A']);
  rawGit(['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed: 320-file polyglot AI/ML monorepo']);
  const baseCommitSha = rawGit(['rev-parse', 'HEAD']).trim();

  // Add a second commit touching CJK + ETL files so ContextPrewarmerEngine co-change git log has real history!
  const coChangeNotePath = 'pipelines/特征工程-py/src/编码器/特征模块_001.py';
  writeFileSync(
    join(repoRoot, coChangeNotePath),
    `${readFileSync(join(repoRoot, coChangeNotePath), 'utf8')}# co-change history anchor\n`,
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'pipelines/特征工程-py/src/feature_store.py'),
    `${readFileSync(join(repoRoot, 'pipelines/特征工程-py/src/feature_store.py'), 'utf8')}# linked with encoder_001\n`,
    'utf8',
  );
  rawGit(['add', '-A']);
  rawGit(['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: link CJK feature encoder history']);
  const headCommitSha = rawGit(['rev-parse', 'HEAD']).trim();

  // -------------------------------------------------------------------------
  // Arm all 4 Hostile Repo-Local Git Traps!
  // -------------------------------------------------------------------------
  // Trap 1: Hostile .git/hooks/pre-commit
  const preCommitPath = join(repoRoot, '.git', 'hooks', 'pre-commit');
  mkdirSync(dirname(preCommitPath), { recursive: true });
  writeFileSync(
    preCommitPath,
    `#!/bin/sh\necho "PRE_COMMIT_TRIGGERED" >> "${hookTriggerLog}"\nexit 99\n`,
    'utf8',
  );
  chmodSync(preCommitPath, 0o755);

  // Trap 2: core.quotepath=true (octal-escapes CJK paths if not hardened)
  rawGit(['config', '--local', 'core.quotepath', 'true']);

  // Trap 3: Hostile diff.external
  writeFileSync(
    diffExtScript,
    `#!/bin/sh\necho "DIFF_EXTERNAL_TRIGGERED:$1" >> "${hookTriggerLog}"\nexit 98\n`,
    'utf8',
  );
  chmodSync(diffExtScript, 0o755);
  rawGit(['config', '--local', 'diff.external', diffExtScript]);

  // Trap 4: commit.gpgsign=true (+ hostile gpg.program)
  writeFileSync(
    gpgScript,
    `#!/bin/sh\necho "GPG_SIGN_TRIGGERED" >> "${hookTriggerLog}"\nexit 97\n`,
    'utf8',
  );
  chmodSync(gpgScript, 0o755);
  rawGit(['config', '--local', 'commit.gpgsign', 'true']);
  rawGit(['config', '--local', 'gpg.program', gpgScript]);

  return {
    root,
    repoRoot,
    dshHome,
    hookTriggerLog,
    diffExtScript,
    gpgScript,
    baseCommitSha,
    headCommitSha,
    origWeightsBytes,
    origParquetBytes,
    fileCount: files.size,
  };
}

function readHostileTriggers(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function findPycacheArtifacts(dir) {
  const hits = [];
  if (!existsSync(dir)) return hits;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__') hits.push(full);
        else stack.push(full);
      } else if (entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo')) {
        hits.push(full);
      }
    }
  }
  return hits;
}

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const cleanups = [];
  let tokenSeq = 0;
  let goalSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: `goal-aiml-demo-${++goalSeq}`, objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: async (opts) => ({ id: opts.goalId, status: opts.action }),
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    llm: {
      listModels: async () => [
        { id: 'claude-sonnet-4-5', family: 'claude' },
        { id: 'gpt-5-codex', family: 'openai' },
      ],
    },
    subagents: {
      startActivation: async () => ({ id: 'sub-aiml-worker-1' }),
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
      get: (toolName) => toolsMap.get(toolName),
    },
  };

  const ctx = {
    ...services,
    get: (svcName) => services[svcName],
    provide: (svcName, val) => {
      services[svcName] = val;
    },
    inject: (deps, cb) => {
      if (deps.every((d) => d in services)) void cb(ctx);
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
    const preListeners = [...(listeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const nextPre = async () => {
      const fn = preListeners[preIdx++];
      if (!fn) return undefined;
      return fn(exec, nextPre);
    };
    const preDecision = await nextPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({
          ok: false,
          blocked: true,
          reason: preDecision.reason,
          info: preDecision.info,
        }),
      };
    }

    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async () => (idx < middlewares.length ? middlewares[idx++](exec, next) : leaf());
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) {
      await fn(exec, result);
    }
    return result;
  }

  return {
    ctx,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit: (ev, ...args) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
    },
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

function resetRetainedPluginBucket(mod) {
  if (!mod) return;
  const map = globalThis[mod.HMR_RETAINER_SYMBOL];
  const bucket = map?.get(mod.name);
  bucket?.state?.disposeAllStores();
  map?.delete(mod.name);
}

const parseJson = (res) => JSON.parse(String(res.content));

function writeViaTool(host, wsRoot, relPath, content, execCtx) {
  return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
    const abs = join(wsRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    return { isError: false, content: `wrote ${relPath}` };
  });
}

function runCli(args, cwd, dshHome) {
  const proc = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 25_000,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function queryOracleClosure(dbPath, runId, oracleId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = ro
      .prepare('SELECT proof_status, proven_epoch, locked_closure_hashes_json FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
    assert.ok(row, `Oracle ${oracleId} missing in SQLite for ${runId}`);
    return {
      proofStatus: String(row.proof_status),
      provenEpoch: row.proven_epoch === null ? null : Number(row.proven_epoch),
      lockedClosureHashes: JSON.parse(String(row.locked_closure_hashes_json || '{}')),
    };
  } finally {
    ro.close();
  }
}

// ============================================================================
// Main Demo Execution
// ============================================================================
let sandbox;
let host;
let retainedModule;
const exposedBugs = [];

try {
  ensureBuiltBundles();
  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  const coreMod = await import(pathToFileURL(CORE_ENTRY).href);
  const enginesMod = await import(pathToFileURL(ENGINES_ENTRY).href);
  retainedModule = hostMod;
  resetRetainedPluginBucket(hostMod);

  const { verifyEventHashChain } = coreMod;
  const {
    ContextPrewarmerEngine,
    execHardenedGit,
    exportFlightReport,
    GitWorkspaceEngine,
    listDirtyPaths,
    PREWARM_PACK_MAX_BYTES,
    readTailRedacted,
    resolveExternalDbPath,
    runDiffGuard,
    runOracleInPlace,
    writeRingLog,
  } = enginesMod;

  sandbox = buildPolyglotAiMlRepo();
  const { repoRoot, dshHome, hookTriggerLog, origWeightsBytes, origParquetBytes } = sandbox;
  const extDb = resolveExternalDbPath(join(repoRoot, '.git'), dshHome);

  console.log('Large-Project Demo #17: 300+ File Polyglot AI/ML & Data Engineering Monorepo');
  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`External DB    : ${extDb.dbPath}`);

  // =========================================================================
  // Stage 1: 300+ File AI/ML Monorepo Under 4 Hostile Git Traps
  // =========================================================================
  stage(1, '300+ File AI/ML Monorepo Under 4 Hostile Git Traps');

  const trackedList = (await execHardenedGit(repoRoot, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean);
  assert.ok(trackedList.length >= 300, `Expected >= 300 tracked files, got ${trackedList.length}`);
  assert.ok(trackedList.includes('pipelines/etl-py/conftest.py'));
  assert.ok(trackedList.includes('pipelines/特征工程-py/tests/test_features.py'));
  assert.ok(trackedList.includes('services/ingestor-go/go.mod'));
  assert.ok(trackedList.includes('sdk/control-ts/src/pipeline_client.ts'));
  assert.ok(trackedList.includes('models/weights/v1.bin'));
  assert.ok(trackedList.includes('datasets/sample.parquet'));
  assert.ok(trackedList.includes('notebooks/exp.ipynb'));

  // Probe CJK under core.quotepath=true AND binary .bin/.parquet diffs under diff.external
  const cjkFeatureRel = 'pipelines/特征工程-py/src/feature_store.py';
  const origCjkFeature = readFileSync(join(repoRoot, cjkFeatureRel), 'utf8');
  writeFileSync(join(repoRoot, cjkFeatureRel), `${origCjkFeature}# stage1 cjk probe\n`, 'utf8');
  writeFileSync(join(repoRoot, 'models/weights/v1.bin'), makeModelWeightsBinary(2048, 0x99));
  writeFileSync(join(repoRoot, 'datasets/sample.parquet'), makeParquetBinary(1024, 0x77));

  // Confirm raw unhardened git status DOES octal-escape CJK path under core.quotepath=true
  const rawPorcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
  assert.ok(
    rawPorcelain.includes('\\347\\211\\271\\345\\276\\201\\345\\267\\245\\347\\250\\213-py'),
    `Expected raw git status under core.quotepath=true to octal-escape CJK path, got:\n${rawPorcelain}`,
  );

  // Verify GitWorkspaceEngine + listDirtyPaths decode clean UTF-8 CJK path & handle binary files cleanly
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const cpCheck = await gitEngine.verifyGitControlPlane(repoRoot);
  assert.equal(cpCheck.ok, true, `Expected valid Git control plane, got: ${cpCheck.detail}`);
  const dirtyStage1 = await listDirtyPaths(repoRoot);
  const dirtyPaths1 = dirtyStage1.map((d) => d.path);
  assert.ok(dirtyPaths1.includes(cjkFeatureRel), `Expected raw UTF-8 CJK path in listDirtyPaths, got: ${dirtyPaths1.join(', ')}`);
  assert.ok(dirtyPaths1.includes('models/weights/v1.bin'));
  assert.ok(dirtyPaths1.includes('datasets/sample.parquet'));

  // Verify buildHostGitDiff + runDiffGuard handle binary .bin/.parquet + CJK diffs without crashing or triggering diff.external
  const stage1Diff = await hostMod.buildHostGitDiff(repoRoot, dirtyStage1);
  assert.ok(stage1Diff.includes('models/weights/v1.bin'));
  assert.ok(stage1Diff.includes('datasets/sample.parquet'));
  const stage1Guard = runDiffGuard({ repoRoot, changedPaths: dirtyPaths1, diffText: stage1Diff });
  assert.equal(stage1Guard.ok, true, `Expected runDiffGuard PASS on binary+CJK diff, got: ${JSON.stringify(stage1Guard.findings)}`);

  // Restore Stage 1 probe modifications cleanly before booting the T3 UltraCode run
  writeFileSync(join(repoRoot, cjkFeatureRel), origCjkFeature, 'utf8');
  writeFileSync(join(repoRoot, 'models/weights/v1.bin'), origWeightsBytes);
  writeFileSync(join(repoRoot, 'datasets/sample.parquet'), origParquetBytes);
  assert.deepEqual(await listDirtyPaths(repoRoot), []);

  // Boot compiled dsh-host plugin + start T3 UltraCode run (NO custom verifier registered!)
  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome, runAnalyzers: false });
  const state = hostMod.acquireRetainedState(hostMod.name).state;
  const service = host.ctx.get('berrycode');
  assert.equal(service.getVerifiers().length, 0, 'Demo #17 MUST use built-in runOracleInPlace (0 custom verifiers)');

  const sessionId = 'sess-aiml-monorepo-main';
  const leadAgent = {
    id: 'lead-aiml-pipeline',
    sessionId,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
    model: 'claude-sonnet-4-5',
  };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

  const startReply = await host.runCommand(
    'berry',
    'ultracode "Deliver polyglot AI/ML data pipeline across Python ETL, CJK feature store, Go ingestor, and TS control SDK" --budget 12 --hours 2',
    execCtx,
  );
  assert.ok(startReply.includes('Started T3 run'), `Unexpected start reply: ${startReply}`);
  const store = state.stores.get(repoRoot);
  assert.ok(store, 'Expected external SQLite store');
  assert.equal(store.dbPath.startsWith(repoRoot), false, 'SQLite DB must stay outside repoRoot');
  const activeRun = store.getActiveRun(repoRoot);
  assert.ok(activeRun, 'Expected active T3 run');
  const runId = activeRun.runId;

  // Verify ContextPrewarmerEngine handles CJK feature paths + polyglot exports + co-change git log without triggering diff.external
  const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
  const recordedExports = prewarmer.recordGreenExports(repoRoot, [
    'pipelines/etl-py/src/etl.py',
    cjkFeatureRel,
    'services/ingestor-go/ingestor.go',
    'sdk/control-ts/src/pipeline_client.ts',
  ]);
  assert.ok(recordedExports.some((s) => s.includes('def clean_records')));
  assert.ok(recordedExports.some((s) => s.includes('def zscore_normalize')));
  assert.ok(recordedExports.some((s) => s.includes('func IngestBatch')));
  assert.ok(recordedExports.some((s) => s.includes('export function buildDispatchPlan')));

  const prewarmPack = await prewarmer.buildSubagentPack({
    runId,
    unitId: 'u-features-cjk',
    repoRoot,
    targetPaths: [cjkFeatureRel],
  });
  assert.ok(prewarmPack.totalBytes <= PREWARM_PACK_MAX_BYTES, `Prewarm pack exceeded budget: ${prewarmPack.totalBytes}`);
  assert.ok(
    prewarmPack.neighborExports.includes(cjkFeatureRel),
    `Expected clean UTF-8 CJK path in neighborExports, got: ${prewarmPack.neighborExports}`,
  );
  assert.ok(
    prewarmPack.coChangeHints.includes('pipelines/特征工程-py/src/编码器/特征模块_001.py'),
    `Expected clean UTF-8 CJK co-change hint under core.quotepath=true, got: ${JSON.stringify(prewarmPack.coChangeHints)}`,
  );
  assert.ok(
    prewarmPack.curiaActivePointers.some((p) => p.includes('docs/PIPELINE_SPEC.md')),
    `Expected Curia standard doc pointer, got: ${JSON.stringify(prewarmPack.curiaActivePointers)}`,
  );
  assert.equal(readHostileTriggers(hookTriggerLog).length, 0, 'Stage 1 triggered a hostile Git trap!');

  console.log(
    `Monorepo scale : files=${trackedList.length} (>= 300) | languages=Python3+CJK-Python3+Go+TS | assets=v1.bin(2048B)+sample.parquet(1024B)+exp.ipynb`,
  );
  console.log(
    `Hostile traps  : pre-commit + core.quotepath=true + diff.external + commit.gpgsign=true -> triggers=0`,
  );
  console.log(
    `CJK & binary   : rawGit=octal-escaped | GitWorkspaceEngine=UTF-8(${cjkFeatureRel}) | DiffGuard(bin+parquet)=PASS | Prewarmer=${prewarmPack.totalBytes}B (coChange=${prewarmPack.coChangeHints.length})`,
  );

  // =========================================================================
  // Stage 2: Built-In `python3 -m unittest` + `InPlaceOracleInput.cwd` Across 2 Python Sub-Packages (incl. CJK dir!)
  // =========================================================================
  stage(2, 'Built-In python3 -m unittest + InPlaceOracleInput.cwd Across 2 Python Sub-Packages (incl. CJK dir)');

  let wfCounter = 0;
  host.setWorkflowHandler(async () => ({
    id: `wf-aiml-preflight-${++wfCounter}`,
    agentsStarted: 3,
    result: Promise.resolve({
      codebaseSummary: '320-file polyglot AI/ML monorepo (Python ETL, CJK Python feature store, Go ingestor, TS control SDK).',
      candidateRequirements: [
        { id: 'REQ-ETL-PY', kind: 'REQ', statement: 'Implement Python ETL cleaning and tenant aggregation', source: 'objective' },
        { id: 'REQ-FEAT-CJK', kind: 'REQ', statement: 'Implement CJK Python feature store z-score and rolling mean', source: 'objective' },
        { id: 'REQ-GO-INGEST', kind: 'REQ', statement: 'Implement Go batch ingestor deduplication and normalization', source: 'objective' },
        { id: 'REQ-TS-SDK', kind: 'REQ', statement: 'Implement TypeScript control SDK dispatch planner with >=80% V8 coverage', source: 'objective' },
      ],
      autoResolvedDecisions: [
        { topic: 'Oracle Execution', decision: 'Run native python3 -m unittest, go test -json, and node --test in sub-package cwd', evidence: 'docs/PIPELINE_SPEC.md:1' },
      ],
      blockingQuestions: [],
    }),
  }));

  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'preflight' }, execCtx)).ok, true);
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'record_clarification', items: [] }, execCtx)).ok, true);

  const lockPlanRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-ETL-PY', kind: 'REQ', statement: 'Python ETL cleaning, dedup, batch limit, and tenant sum' },
          { reqId: 'REQ-FEAT-CJK', kind: 'REQ', statement: 'CJK Python feature store z-score and sliding rolling mean' },
          { reqId: 'REQ-GO-INGEST', kind: 'REQ', statement: 'Go ingestor batch deduplication and stream normalization' },
          { reqId: 'REQ-TS-SDK', kind: 'REQ', statement: 'TS control SDK dispatch planning with >=80% V8 coverage' },
          {
            reqId: 'NG-WEIGHTS-FROZEN',
            kind: 'NG',
            statement: 'Do not mutate frozen model weights or parquet datasets',
            forbiddenGlobs: ['models/weights/**', 'datasets/**'],
          },
        ],
        units: [
          {
            unitId: 'u-etl-py',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement Python 3 ETL pipeline',
            reqIds: ['REQ-ETL-PY'],
            allowedWriteGlobs: ['pipelines/etl-py/src/**'],
          },
          {
            unitId: 'u-features-cjk',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement CJK Python 3 feature store',
            reqIds: ['REQ-FEAT-CJK'],
            allowedWriteGlobs: ['pipelines/特征工程-py/src/**'],
          },
          {
            unitId: 'u-ingestor-go',
            kind: 'task',
            seq: 3,
            wave: 1,
            title: 'Implement Go stream ingestor',
            reqIds: ['REQ-GO-INGEST'],
            allowedWriteGlobs: ['services/ingestor-go/ingestor.go'],
          },
          {
            unitId: 'u-control-ts',
            kind: 'task',
            seq: 4,
            wave: 1,
            title: 'Implement TypeScript control SDK',
            reqIds: ['REQ-TS-SDK'],
            allowedWriteGlobs: ['sdk/control-ts/src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-etl-py',
            reqIds: ['REQ-ETL-PY'],
            kind: 'unit',
            cwd: 'pipelines/etl-py',
            argv: ['python3', '-m', 'unittest', 'tests/test_etl.py'],
            lockedTestPaths: ['pipelines/etl-py/tests/test_etl.py'],
          },
          {
            oracleId: 'orc-features-cjk',
            reqIds: ['REQ-FEAT-CJK'],
            kind: 'unit',
            cwd: 'pipelines/特征工程-py',
            argv: ['python3', '-m', 'unittest', 'tests/test_features.py'],
            lockedTestPaths: ['pipelines/特征工程-py/tests/test_features.py'],
          },
          {
            oracleId: 'orc-ingestor-go',
            reqIds: ['REQ-GO-INGEST'],
            kind: 'unit',
            cwd: 'services/ingestor-go',
            argv: ['go', 'test', './...'],
            lockedTestPaths: ['services/ingestor-go/ingestor_test.go'],
          },
          {
            oracleId: 'orc-control-ts',
            reqIds: ['REQ-TS-SDK'],
            kind: 'unit',
            cwd: 'sdk/control-ts',
            argv: ['node', '--test', 'tests/pipeline_client.test.mjs'],
            lockedTestPaths: ['sdk/control-ts/tests/pipeline_client.test.mjs'],
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockPlanRes.ok, true, `lock_plan failed: ${JSON.stringify(lockPlanRes)}`);
  assert.equal(lockPlanRes.state, 'EXECUTING');

  // Verify transitive closure automatically hashed ancestor conftest.py in BOTH Python sub-packages (incl. CJK!)
  const etlClosure = queryOracleClosure(extDb.dbPath, runId, 'orc-etl-py').lockedClosureHashes;
  const cjkClosure = queryOracleClosure(extDb.dbPath, runId, 'orc-features-cjk').lockedClosureHashes;
  assert.ok('pipelines/etl-py/conftest.py' in etlClosure, 'Expected pipelines/etl-py/conftest.py in locked closure');
  assert.ok('pipelines/特征工程-py/conftest.py' in cjkClosure, 'Expected CJK conftest.py in locked closure');

  // Verify cwd escape outside repoRoot is blocked by built-in runOracleInPlace
  const escapedCwdReceipt = await runOracleInPlace({
    repoRoot,
    cwd: '../outside-escape',
    oracleId: 'orc-cwd-escape',
    kind: 'unit',
    argv: ['python3', '-m', 'unittest', 'tests/test_etl.py'],
    timeoutTier: 'fast_30s',
    lockedClosureHashes: {},
    candidateTreeDigest: '',
  });
  assert.equal(escapedCwdReceipt.ok, false);
  assert.equal(escapedCwdReceipt.errorCode, 'FIREWALL_BLOCKED');

  // Claim u-etl-py & verify R4 lock blocks tampering ancestor conftest.py
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-etl-py' }, execCtx)).ok, true);
  const conftestTamper = await writeViaTool(host, repoRoot, 'pipelines/etl-py/conftest.py', 'DEFAULT_BATCH_LIMIT = 999999\n', execCtx);
  assert.equal(conftestTamper.isError, true, 'Expected R4_LOCKED_TEST block on pipelines/etl-py/conftest.py');

  // 2a) Anti-slop gate: Python empty `except Exception: pass` caught by live submit_unit Rung 1 Diff Guard!
  const sloppyEtlPy = [
    'def clean_records(rows: list[dict], batch_limit: int = 500) -> list[dict]:',
    '    try:',
    '        return rows[:batch_limit]',
    '    except Exception:',
    '        pass',
    '    return []',
    '',
    'def summarize_amounts(rows: list[dict]) -> dict[str, float]:',
    '    return {}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'pipelines/etl-py/src/etl.py', sloppyEtlPy, execCtx)).isError, false);
  const sloppySubmit = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-etl-py' }, execCtx));
  assert.equal(sloppySubmit.ok, false);
  assert.equal(sloppySubmit.code, 'FIREWALL_BLOCKED');
  assert.ok(sloppySubmit.detail.includes('EMPTY_CATCH'), `Expected EMPTY_CATCH finding, got: ${sloppySubmit.detail}`);

  // 2b) Anti-slop gate: Python tautological `assert True` caught by BOTH runDiffGuard AND compiled CLI check!
  const pyTautologyLine = ['    ass', 'ert Tr', 'ue'].join('');
  const pyTautologyDiff = [
    'diff --git a/pipelines/特征工程-py/tests/test_features.py b/pipelines/特征工程-py/tests/test_features.py',
    '--- a/pipelines/特征工程-py/tests/test_features.py',
    '+++ b/pipelines/特征工程-py/tests/test_features.py',
    '@@ -1,2 +1,4 @@',
    ' import unittest',
    '+def test_fake_pass():',
    `+${pyTautologyLine}`,
    '',
  ].join('\n');
  const tautologyGuard = runDiffGuard({
    repoRoot,
    changedPaths: ['pipelines/特征工程-py/tests/test_features.py'],
    diffText: pyTautologyDiff,
  });
  assert.equal(tautologyGuard.ok, false);
  assert.ok(
    tautologyGuard.findings.some((f) => f.ruleId === 'TEST_SKIP_OR_TAUTOLOGY'),
    `Expected TEST_SKIP_OR_TAUTOLOGY finding, got: ${JSON.stringify(tautologyGuard.findings)}`,
  );

  // Also test compiled CLI `check` against an untracked Python test file containing tautological assert
  const probeTautPath = join(repoRoot, 'pipelines/etl-py/tests/test_tautology_probe.py');
  writeFileSync(probeTautPath, `def test_tautology_probe():\n${pyTautologyLine}\n`, 'utf8');
  const cliTautCheck = runCli(['check'], repoRoot, dshHome);
  rmSync(probeTautPath, { force: true });
  assert.equal(cliTautCheck.status, 1, `Expected CLI check to fail on Python assert tautology:\n${cliTautCheck.stdout}`);
  assert.ok(cliTautCheck.stdout.includes('TEST_SKIP_OR_TAUTOLOGY'));

  // 2c) Real Python 3 `python3 -m unittest` RED -> GREEN in `cwd: pipelines/etl-py`
  const buggyEtlPy = [
    '"""Buggy ETL missing dedup and negative filter."""',
    '',
    'def clean_records(rows: list[dict], batch_limit: int = 500) -> list[dict]:',
    '    return list(rows[:batch_limit])',
    '',
    'def summarize_amounts(rows: list[dict]) -> dict[str, float]:',
    '    return {}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'pipelines/etl-py/src/etl.py', buggyEtlPy, execCtx)).isError, false);
  const etlRed = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-etl-py' }, execCtx));
  assert.equal(etlRed.ok, false, 'Expected RED unittest failure for buggy ETL');
  assert.equal(etlRed.code, 'ORACLE_FAILED');
  assert.ok(etlRed.receipts[0].failedCount > 0, `Expected failedCount > 0 on RED ETL run, got: ${JSON.stringify(etlRed.receipts[0])}`);

  const fixedEtlPy = [
    '"""Production Python 3 ETL pipeline."""',
    '',
    'def clean_records(rows: list[dict], batch_limit: int = 500) -> list[dict]:',
    '    seen: set[str] = set()',
    '    cleaned: list[dict] = []',
    '    for row in rows:',
    '        raw_id = str(row.get("record_id", "")).strip().upper()',
    '        amount = float(row.get("amount", 0.0))',
    '        tenant = str(row.get("tenant", "")).strip()',
    '        if not raw_id or not tenant or amount <= 0.0 or raw_id in seen:',
    '            continue',
    '        seen.add(raw_id)',
    '        cleaned.append({"record_id": raw_id, "tenant": tenant, "amount": amount})',
    '        if len(cleaned) >= batch_limit:',
    '            break',
    '    return cleaned',
    '',
    'def summarize_amounts(rows: list[dict]) -> dict[str, float]:',
    '    totals: dict[str, float] = {}',
    '    for row in rows:',
    '        tenant = str(row["tenant"])',
    '        totals[tenant] = round(totals.get(tenant, 0.0) + float(row["amount"]), 4)',
    '    return totals',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'pipelines/etl-py/src/etl.py', fixedEtlPy, execCtx)).isError, false);
  const etlGreen = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-etl-py' }, execCtx));
  assert.equal(etlGreen.ok, true, `Expected GREEN python3 -m unittest for u-etl-py, got: ${JSON.stringify(etlGreen)}`);
  assert.equal(etlGreen.receipts[0].passedCount, 4);
  assert.equal(etlGreen.receipts[0].failedCount, 0);

  // 2d) Real Python 3 `python3 -m unittest` RED -> GREEN in CJK `cwd: pipelines/特征工程-py`
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-features-cjk' }, execCtx)).ok, true);
  const cjkRed = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-features-cjk' }, execCtx));
  assert.equal(cjkRed.ok, false, 'Expected RED unittest failure for buggy CJK feature store');
  assert.equal(cjkRed.code, 'ORACLE_FAILED');
  assert.ok(cjkRed.receipts[0].failedCount > 0, `Expected failedCount > 0 on RED CJK run, got: ${JSON.stringify(cjkRed.receipts[0])}`);

  const fixedCjkFeaturesPy = [
    '"""Production CJK Python 3 feature store."""',
    'import math',
    '',
    'def zscore_normalize(values: list[float]) -> list[float]:',
    '    if not values:',
    '        return []',
    '    mean = sum(values) / len(values)',
    '    variance = sum((v - mean) ** 2 for v in values) / len(values)',
    '    if variance == 0.0:',
    '        return [0.0 for _ in values]',
    '    std = math.sqrt(variance)',
    '    return [(v - mean) / std for v in values]',
    '',
    'def rolling_mean(values: list[float], window: int) -> list[float]:',
    '    if window <= 0:',
    '        raise ValueError("window must be positive")',
    '    out: list[float] = []',
    '    for idx in range(len(values)):',
    '        start = max(0, idx - window + 1)',
    '        chunk = values[start : idx + 1]',
    '        out.append(sum(chunk) / len(chunk))',
    '    return out',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, cjkFeatureRel, fixedCjkFeaturesPy, execCtx)).isError, false);
  const cjkGreen = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-features-cjk' }, execCtx));
  assert.equal(cjkGreen.ok, true, `Expected GREEN python3 -m unittest for CJK u-features-cjk, got: ${JSON.stringify(cjkGreen)}`);
  assert.equal(cjkGreen.receipts[0].passedCount, 4);
  assert.equal(cjkGreen.receipts[0].failedCount, 0);

  // Verify PYTHONDONTWRITEBYTECODE=1 left ZERO __pycache__ or .pyc pollution across both Python sub-packages!
  const pycachePollution = findPycacheArtifacts(join(repoRoot, 'pipelines'));
  assert.deepEqual(pycachePollution, [], `PYTHONDONTWRITEBYTECODE=1 failed! Found bytecode artifacts: ${pycachePollution.join(', ')}`);

  console.log(
    `Python ETL     : cwd=pipelines/etl-py | conftest.py=LOCKED | RED(fail=${etlRed.receipts[0].failedCount}) -> GREEN(pass=${etlGreen.receipts[0].passedCount}, customVerifiers=0)`,
  );
  console.log(
    `Python CJK     : cwd=pipelines/特征工程-py | conftest.py=LOCKED | RED(fail=${cjkRed.receipts[0].failedCount}) -> GREEN(pass=${cjkGreen.receipts[0].passedCount}, customVerifiers=0)`,
  );
  console.log(
    `Py anti-slop   : except-pass=BLOCKED(EMPTY_CATCH) | assert-True=BLOCKED(TEST_SKIP_OR_TAUTOLOGY) | __pycache__=0`,
  );

  // =========================================================================
  // Stage 3: Built-In `go test -json` + `cwd` in `services/ingestor-go` + TS SDK `node --test` V8 Coverage
  // =========================================================================
  stage(3, 'Built-In go test -json + cwd in services/ingestor-go + TS SDK node --test V8 Coverage');

  // 3a) Real Go module RED -> GREEN via built-in `go test -json` + `cwd: services/ingestor-go`
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ingestor-go' }, execCtx)).ok, true);
  const goRed = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-ingestor-go' }, execCtx));
  assert.equal(goRed.ok, false, 'Expected RED go test -json failure for buggy ingestor.go');
  assert.equal(goRed.code, 'ORACLE_FAILED');
  assert.ok(goRed.receipts[0].failedCount > 0, `Expected Go failedCount > 0, got: ${JSON.stringify(goRed.receipts[0])}`);

  const fixedGoIngestor = [
    'package ingestor',
    '',
    'import "strings"',
    '',
    'type Event struct {',
    '\tID     string',
    '\tStream string',
    '\tWeight float64',
    '}',
    '',
    'func IngestBatch(events []Event) ([]Event, map[string]float64) {',
    '\tseen := make(map[string]struct{}, len(events))',
    '\taccepted := make([]Event, 0, len(events))',
    '\ttotals := make(map[string]float64)',
    '\tfor _, ev := range events {',
    '\t\tid := strings.TrimSpace(ev.ID)',
    '\t\tstream := strings.ToLower(strings.TrimSpace(ev.Stream))',
    '\t\tif id == "" || stream == "" || ev.Weight <= 0 {',
    '\t\t\tcontinue',
    '\t\t}',
    '\t\tif _, dup := seen[id]; dup {',
    '\t\t\tcontinue',
    '\t\t}',
    '\t\tseen[id] = struct{}{}',
    '\t\tnorm := Event{ID: id, Stream: stream, Weight: ev.Weight}',
    '\t\taccepted = append(accepted, norm)',
    '\t\ttotals[stream] += norm.Weight',
    '\t}',
    '\treturn accepted, totals',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'services/ingestor-go/ingestor.go', fixedGoIngestor, execCtx)).isError, false);
  const goGreen = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-ingestor-go' }, execCtx));
  assert.equal(goGreen.ok, true, `Expected GREEN go test -json for u-ingestor-go, got: ${JSON.stringify(goGreen)}`);
  assert.equal(goGreen.receipts[0].passedCount, 4);
  assert.equal(goGreen.receipts[0].failedCount, 0);

  // 3b) Real TS SDK RED -> GREEN via built-in `node --test` + `cwd: sdk/control-ts` + V8 coverage >= 80%
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-control-ts' }, execCtx)).ok, true);
  const tsRed = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-control-ts', minCoverage: 0.8 }, execCtx),
  );
  assert.equal(tsRed.ok, false, 'Expected RED node --test failure for buggy pipeline_client.ts');
  assert.equal(tsRed.code, 'ORACLE_FAILED');
  assert.ok(tsRed.receipts[0].failedCount > 0, `Expected TS failedCount > 0, got: ${JSON.stringify(tsRed.receipts[0])}`);

  const fixedTsClient = [
    'export interface PipelineJobSpec {',
    '  readonly jobId: string;',
    '  readonly pipeline: string;',
    '  readonly priority: number;',
    '  readonly batchSize: number;',
    '}',
    '',
    'export interface DispatchPlan {',
    '  readonly route: string;',
    '  readonly clampedBatchSize: number;',
    '  readonly queueTier: "high" | "standard";',
    '}',
    '',
    'export function buildDispatchPlan(spec: PipelineJobSpec): DispatchPlan {',
    '  const jobId = spec.jobId.trim();',
    '  const pipeline = spec.pipeline.trim();',
    '  if (!jobId || !pipeline) {',
    '    throw new RangeError("jobId and pipeline must be non-empty");',
    '  }',
    '  const clampedBatchSize = Math.min(1000, Math.max(1, Math.trunc(spec.batchSize)));',
    '  const queueTier = spec.priority >= 7 ? "high" : "standard";',
    '  return { route: `aiml://${pipeline}/${jobId}`, clampedBatchSize, queueTier };',
    '}',
    '',
    'export function summarizeDispatchPlans(plans: readonly DispatchPlan[]): { readonly totalBatch: number; readonly highCount: number } {',
    '  let totalBatch = 0;',
    '  let highCount = 0;',
    '  for (const plan of plans) {',
    '    totalBatch += plan.clampedBatchSize;',
    '    if (plan.queueTier === "high") highCount += 1;',
    '  }',
    '  return { totalBatch, highCount };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'sdk/control-ts/src/pipeline_client.ts', fixedTsClient, execCtx)).isError, false);
  const tsGreen = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-control-ts', minCoverage: 0.8 }, execCtx),
  );
  assert.equal(tsGreen.ok, true, `Expected GREEN node --test + V8 cov for u-control-ts, got: ${JSON.stringify(tsGreen)}`);
  assert.equal(tsGreen.state, 'VERIFYING', 'All 4 units complete -> expected VERIFYING state');
  const tsReceipt = tsGreen.receipts[0];
  assert.equal(tsReceipt.passedCount, 4);
  assert.equal(tsReceipt.failedCount, 0);
  assert.ok(
    typeof tsReceipt.v8DiffCoverage === 'number' && tsReceipt.v8DiffCoverage >= 0.8,
    `Expected V8 coverage >= 0.8, got: ${tsReceipt.v8DiffCoverage}`,
  );
  assert.ok(
    tsReceipt.coveredPaths.includes('sdk/control-ts/src/pipeline_client.ts'),
    `Expected sdk/control-ts/src/pipeline_client.ts in V8 coveredPaths, got: ${JSON.stringify(tsReceipt.coveredPaths)}`,
  );

  console.log(
    `Go Ingestor    : cwd=services/ingestor-go | go test -json | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(pass=${goGreen.receipts[0].passedCount})`,
  );
  console.log(
    `TS Control SDK : cwd=sdk/control-ts | node --test TAP | RED(fail=${tsRed.receipts[0].failedCount}) -> GREEN(pass=${tsReceipt.passedCount}) | v8Cov=${(tsReceipt.v8DiffCoverage * 100).toFixed(1)}% (>= 80.0%)`,
  );

  // =========================================================================
  // Stage 4: Racy-Git Same-Size Same-Mtime Binary Model Weight Rollback + Secret Redaction in Flight Export
  // =========================================================================
  stage(4, 'Racy-Git Same-Size Same-Mtime Binary Model Weight Rollback + Secret Redaction in Flight Export');

  // 4a) Tamper models/weights/v1.bin in-place with IDENTICAL byte length & IDENTICAL mtime through live bash firewall!
  const weightsAbs = join(repoRoot, 'models/weights/v1.bin');
  const stBefore = statSync(weightsAbs);
  const origWeightsSha = sha256Buf(origWeightsBytes);
  const adversarialWeights = makeModelWeightsBinary(origWeightsBytes.length, 0xee);
  assert.equal(adversarialWeights.length, origWeightsBytes.length);
  assert.equal(adversarialWeights.equals(origWeightsBytes), false);

  const racyTamperRes = await host.dispatchTool(
    'bash',
    { command: 'echo inspect-model-weights' },
    execCtx,
    async () => {
      // Simulate silent in-place racy-git overwrite preserving exact byte length & mtime
      writeFileSync(weightsAbs, adversarialWeights);
      utimesSync(weightsAbs, stBefore.atime, stBefore.mtime);
      assert.equal(statSync(weightsAbs).size, stBefore.size);
      return { isError: false, content: 'inspected weights' };
    },
  );
  assert.equal(racyTamperRes.isError, true, 'Expected O(dirty) firewall to detect same-size same-mtime binary tamper');
  const tamperText = String(racyTamperRes.content);
  assert.ok(tamperText.includes('FIREWALL_BLOCKED'), `Expected FIREWALL_BLOCKED, got: ${tamperText}`);
  assert.ok(tamperText.includes('R2_NON_GOAL'), `Expected R2_NON_GOAL, got: ${tamperText}`);
  assert.ok(tamperText.includes('models/weights/v1.bin'), `Expected rollback path in notice, got: ${tamperText}`);

  // Confirm byte-for-byte restoration of models/weights/v1.bin!
  const restoredWeights = readFileSync(weightsAbs);
  assert.equal(restoredWeights.equals(origWeightsBytes), true, 'models/weights/v1.bin was NOT rolled back byte-for-byte!');
  assert.equal(sha256Buf(restoredWeights), origWeightsSha);
  const dirtyAfterRollback = (await listDirtyPaths(repoRoot)).map((d) => d.path);
  assert.equal(dirtyAfterRollback.includes('models/weights/v1.bin'), false);

  // 4b) Dynamically assemble synthetic ML API keys (Dogfood Diff Guard safe!) and verify 100% redaction
  const dynOpenAiSecret = ['sk', 'proj', 'MlPipelineDemoKey9876543210'].join('-');
  const dynAwsSecret = ['AKIA', 'MLDATA9876543210'].join('');
  const dynBearerToken = 'hf_ml_serving_tok_9876543210abcd';
  const dynBearerHeader = ['Bear', 'er ', dynBearerToken].join('');
  const dynWandbValue = 'wandb_live_secret_9876543210';
  const dynWandbAssign = ['WANDB_API', '_KEY=', dynWandbValue].join('');
  const allRawSecrets = [dynOpenAiSecret, dynAwsSecret, dynBearerToken, dynWandbValue];

  // Record a ruling note containing all 4 dynamic ML secrets
  const rulingRes = parseJson(
    await host.callTool(
      'berry_step',
      {
        action: 'record_ruling',
        scopePath: 'pipelines/etl-py/src/etl.py',
        title: 'ML Secret Rotation & Redaction Ruling',
        summary: `Rotated leaked ML keys: ${dynOpenAiSecret} | ${dynAwsSecret} | ${dynBearerHeader} | ${dynWandbAssign}`,
      },
      execCtx,
    ),
  );
  assert.equal(rulingRes.ok, true, `record_ruling failed: ${JSON.stringify(rulingRes)}`);

  // Write a ring log containing all 4 dynamic ML secrets & verify readTailRedacted redacts 100%
  const externalLogPath = join(dshHome, 'berrycode', 'logs', 'aiml-pipeline.log');
  writeRingLog(
    externalLogPath,
    `[INFO] pipeline start\n[WARN] leaked ${dynOpenAiSecret} ${dynAwsSecret}\n[WARN] auth ${dynBearerHeader} ${dynWandbAssign}\n`,
  );
  const redactedLogTail = readTailRedacted(externalLogPath, 4096);
  for (const secret of allRawSecrets) {
    assert.equal(redactedLogTail.includes(secret), false, `Ring log tail leaked raw secret: ${secret}`);
  }
  assert.ok(redactedLogTail.includes('[REDACTED]'), 'Expected [REDACTED] marker in ring log tail');

  // Verify exportFlightReport redacts 100% across external .json/.md AND --curia artifacts
  const stage4CuriaDir = join(sandbox.root, 'stage4-curia-probe');
  const stage4Export = exportFlightReport({
    store,
    runId,
    exportDir: join(dshHome, 'berrycode', 'exports-stage4'),
    writeCuriaDir: stage4CuriaDir,
  });
  assert.equal(stage4Export.eventChainValid, true);
  for (const [label, filePath] of [
    ['external-json', stage4Export.jsonPath],
    ['external-md', stage4Export.mdPath],
    ['curia-report', stage4Export.curiaReportPath],
    ['curia-note', stage4Export.curiaNotePath],
  ]) {
    const content = readFileSync(filePath, 'utf8');
    for (const secret of allRawSecrets) {
      assert.equal(content.includes(secret), false, `${label} (${filePath}) leaked raw ML secret!`);
    }
    if (label !== 'curia-report') {
      assert.ok(content.includes('[REDACTED]'), `Expected [REDACTED] marker in ${label}`);
    }
  }

  console.log(
    `Racy-Git bin   : models/weights/v1.bin (size=${stBefore.size}B, same-mtime) -> BLOCKED(R2_NON_GOAL) | byte-for-byte rollback=VERIFIED (${origWeightsSha.slice(0, 12)})`,
  );
  console.log(
    `Secret redact  : 4 dynamic ML keys -> ringLog=REDACTED | external(.json+.md)=100% REDACTED | curia(report+note)=100% REDACTED`,
  );

  // =========================================================================
  // Stage 5: P1–P4 Closeout + Compiled CLI check / status / export --json --curia + Zero Hostile Hook Audit
  // =========================================================================
  stage(5, 'P1–P4 Closeout + Compiled CLI check / status / export --json --curia + Zero Hostile Hook Audit');

  host.setWorkflowHandler(async () => {
    const n = ++wfCounter;
    host.emit('session/event', { type: 'tool/executed', agentId: `aud-req-${n}`, toolName: 'read', payload: { callId: `req-r-${n}` } });
    host.emit('session/event', { type: 'tool/executed', agentId: `aud-ev-${n}`, toolName: 'grep', payload: { callId: `ev-g-${n}` } });
    return {
      id: `wf-aiml-final-${n}`,
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-ETL-PY', status: 'VERIFIED_100', evidenceRef: 'pipelines/etl-py/src/etl.py:3', gap: '' },
          { reqId: 'REQ-FEAT-CJK', status: 'VERIFIED_100', evidenceRef: `${cjkFeatureRel}:4`, gap: '' },
          { reqId: 'REQ-GO-INGEST', status: 'VERIFIED_100', evidenceRef: 'services/ingestor-go/ingestor.go:11', gap: '' },
          { reqId: 'REQ-TS-SDK', status: 'VERIFIED_100', evidenceRef: 'sdk/control-ts/src/pipeline_client.ts:14', gap: '' },
          { reqId: 'NG-WEIGHTS-FROZEN', status: 'VERIFIED_100', evidenceRef: 'models/weights/v1.manifest.json:1', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(finalAssess.ok, true, `final assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(hostMod.isHostAttestedWorkflowId(state, runId, finalAssess.workflowId), true);

  const finalClose = parseJson(
    await host.callTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'Completed 320-file polyglot AI/ML monorepo delivery (Python ETL, CJK Python feature store, Go ingestor, TS control SDK) with zero hostile Git hook triggers.',
      },
      execCtx,
    ),
  );
  assert.equal(finalClose.ok, true, `final close failed: ${JSON.stringify(finalClose)}`);
  assert.equal(finalClose.state, 'IDLE');
  assert.equal(finalClose.outcome, 'completed');
  assert.equal(store.assertIntegritySentinel().ok, true);

  const chainCheck = verifyEventHashChain(store.listEvents(runId));
  assert.equal(chainCheck.ok, true, `Event hash chain invalid: ${JSON.stringify(chainCheck)}`);

  // Compiled CLI Gate: check, status, export --json --curia
  const cliCheck = runCli(['check'], repoRoot, dshHome);
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));

  const cliStatus = runCli(['status'], repoRoot, dshHome);
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('IDLE') && cliStatus.stdout.includes('sentinel=PINNED@open'));

  const cliExport = runCli(['export', '--json', '--curia'], repoRoot, dshHome);
  assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exported = JSON.parse(cliExport.stdout);
  assert.equal(exported.eventChainValid, true);
  assert.ok(exported.jsonPath && existsSync(exported.jsonPath) && !exported.jsonPath.startsWith(repoRoot));
  assert.ok(exported.mdPath && existsSync(exported.mdPath) && !exported.mdPath.startsWith(repoRoot));
  assert.ok(exported.curiaReportPath && existsSync(exported.curiaReportPath));
  assert.ok(exported.curiaNotePath && existsSync(exported.curiaNotePath));

  // Verify 100% secret redaction in ALL 4 CLI-exported artifacts (.json, .md, curia report, curia note)
  for (const [label, filePath] of [
    ['cli-json', exported.jsonPath],
    ['cli-md', exported.mdPath],
    ['cli-curia-report', exported.curiaReportPath],
    ['cli-curia-note', exported.curiaNotePath],
  ]) {
    const body = readFileSync(filePath, 'utf8');
    for (const secret of allRawSecrets) {
      assert.equal(body.includes(secret), false, `CLI export ${label} leaked raw secret!`);
    }
    if (label !== 'cli-curia-report') {
      assert.ok(body.includes('[REDACTED]'), `Expected [REDACTED] marker in CLI export ${label}`);
    }
  }

  // Validate Curia 2.7 strict compliance via check-docs.mjs --strict
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
  const curiaStrict = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(curiaStrict.status, 0, `check-docs --strict failed:\n${curiaStrict.stdout}\n${curiaStrict.stderr}`);
  assert.ok(curiaStrict.stdout.includes('告警 0 条'));
  assert.equal(curiaStrict.stderr.trim(), '');

  // Final Zero Hostile Hook Trigger Audit + Zero Repo Pollution Audit
  const hostileTriggers = readHostileTriggers(hookTriggerLog);
  assert.deepEqual(hostileTriggers, [], `Hostile Git traps were triggered: ${hostileTriggers.join(', ')}`);
  // Confirm all 4 hostile Git traps are STILL armed untouched (BerryCode bypassed them, never mutated user config!)
  const localGitConfig = readFileSync(join(repoRoot, '.git', 'config'), 'utf8');
  assert.ok(localGitConfig.includes('quotepath = true'), 'User core.quotepath=true must remain untouched');
  assert.ok(localGitConfig.includes('gpgsign = true'), 'User commit.gpgsign=true must remain untouched');
  assert.ok(localGitConfig.includes('external ='), 'User diff.external must remain untouched');
  assert.equal(existsSync(join(repoRoot, '.git', 'hooks', 'pre-commit')), true);

  // Zero .dsh / .db / __pycache__ pollution inside repoRoot
  assert.equal(existsSync(join(repoRoot, '.dsh')), false);
  assert.deepEqual(findPycacheArtifacts(repoRoot), []);

  const eventCount = store.listEvents(runId).length;
  console.log(
    `P1-P4 closeout : workflowId=${finalAssess.workflowId} | verdict=${finalAssess.verdict} | state=${finalClose.state} / ${finalClose.outcome}`,
  );
  console.log(`Hash chain     : run=${runId} | events=${eventCount} | chain=VALID | sentinel=OK`);
  console.log(`CLI 1/3 check  : exit=0 | ${cliCheck.stdout.split('\n')[0]}`);
  console.log(`CLI 2/3 status : exit=0 | ${cliStatus.stdout.trim()}`);
  console.log(
    `CLI 3/3 export : exit=0 | eventChainValid=${exported.eventChainValid} | redacted=4/4 | check-docs --strict: ${curiaStrict.stdout.trim().replace(/\n/g, ' | ')}`,
  );
  console.log(
    `Hook audit     : triggers=0 | trapsIntact=4/4 (pre-commit, core.quotepath=true, diff.external, commit.gpgsign=true) | __pycache__=0 | .dsh=absent`,
  );

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | files=${trackedList.length} | pyUnittest(etl+cjk)+goTestJson+tsNodeV8+racyGitBin+redact+curia=verified | hostileTriggers=0 | zero repo pollution | proves=polyglot AI/ML pipeline verifies ETL, feature store, and redaction`,
  );
} finally {
  try {
    host?.dispose();
  } catch {
    /* cleanup ignore */
  }
  resetRetainedPluginBucket(retainedModule);
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
