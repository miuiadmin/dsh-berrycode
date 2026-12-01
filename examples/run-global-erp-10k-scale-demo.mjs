#!/usr/bin/env node
/**
 * Large-Project Demo #27: 10,000-File 25-Package Global Enterprise ERP Monorepo
 * (ULTIMATE 10K-FILE SCALE TORTURE TEST: 25 x 400 = 10,000 Real Tracked Files,
 * 25 Separate `tsconfig.json`s, 25-Layer `.berrycode/arch-manifest.yaml` (250,000 Layer-File Pairs),
 * Multi-Line Import vs Wave 76 `git grep` Pre-Filter, 10K `O(dirty)` + `tscRepoDigest` +
 * Multi-Slice T3 UltraCode + `ContextPrewarmerEngine` + Non-Destructive Crash Recovery +
 * Deep Nested `erp/mod-25/src/` Compiled CLI).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with isolated temp Git repo + external `$DSH_HOME`,
 * 100% cleaned in `finally`.
 *
 * Run with: node examples/run-global-erp-10k-scale-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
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
import { dirname, join, relative, resolve } from 'node:path';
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

const PACKAGE_COUNT = 25;
const FILES_PER_PACKAGE = 400; // 25 x 400 = 10,000 real tracked package files!
const TOTAL_ERP_FILES = PACKAGE_COUNT * FILES_PER_PACKAGE;
const LAYER_FILE_PAIRS = TOTAL_ERP_FILES * PACKAGE_COUNT; // 250,000 layer-file pairs!
const DIRTY_TSC_PACKAGES = ['mod-01', 'mod-12', 'mod-25'];
const REUSE_CATALOG_MAX_BYTES = 1200;
const PREWARM_PACK_MAX_BYTES = 2200;
const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const FAST_IMPORT_FLUSH_BYTES = 512 * 1024;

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo27=${tag}-${++importSeq}-${Date.now()}`);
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

function gitSync(cwd, args, extraEnv = {}, timeout = 45_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout,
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

function listSqliteFiles(dirRoot) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(ent.name)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
}

// ============================================================================
// 25-Package Global Enterprise ERP Architecture & Multi-Slice Unit Specs
// ============================================================================

const ERP_PACKAGES = Array.from({ length: PACKAGE_COUNT }, (_, idx) => `mod-${String(idx + 1).padStart(2, '0')}`);

function buildArchManifestYaml() {
  const lines = ['# 25-Layer Global Enterprise ERP Monorepo Architecture Manifest', 'layers:'];
  for (let i = 0; i < ERP_PACKAGES.length; i += 1) {
    const mod = ERP_PACKAGES[i];
    const forbidden = ERP_PACKAGES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${mod}`);
    lines.push(`    globs: ["erp/${mod}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeErpConsolidationHash: erp/mod-25/src/unit.mjs');
  lines.push('public_api:');
  lines.push('  erp/mod-25/src/unit.mjs: [computeErpConsolidationHash]');
  return `${lines.join('\n')}\n`;
}

function makePackageTsconfig() {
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

function makeModIndexTs(modNum, modName, extraComment = '') {
  const id = String(modNum).padStart(2, '0');
  return [
    extraComment ? `// ${extraComment}` : `// Entry point for @global-erp/${modName}`,
    'export interface ErpModuleRule {',
    '  readonly layer: number;',
    '  readonly moduleCode: string;',
    '  readonly multiplier: number;',
    '}',
    '',
    `export type Mod${id}LedgerRule = ErpModuleRule;`,
    '',
    `export const MOD_${id}_LAYER = ${modNum};`,
    '',
    `export function createMod${id}Rule(multiplier: number): Mod${id}LedgerRule {`,
    `  return { layer: ${modNum}, moduleCode: '${modName}', multiplier };`,
    '}',
    '',
    `export function evaluateMod${id}Rule(rule: Mod${id}LedgerRule, amountCents: number): number {`,
    '  return rule.layer * rule.multiplier + amountCents;',
    '}',
    '',
  ].join('\n');
}

function makeMod25BrokenIndexTs() {
  return [
    '// Deliberate TS2322 type regression in erp/mod-25/src/index.ts (#25 alphabetically)',
    'export interface ErpModuleRule {',
    '  readonly layer: number;',
    '  readonly moduleCode: string;',
    '  readonly multiplier: number;',
    '}',
    '',
    'export type Mod25LedgerRule = ErpModuleRule;',
    '',
    'export const MOD_25_LAYER = 25;',
    '',
    'export function createMod25Rule(multiplier: number): Mod25LedgerRule {',
    "  const invalidLayer: number = 'erp-layer-25-mismatch';",
    "  return { layer: invalidLayer, moduleCode: 'mod-25', multiplier };",
    '}',
    '',
    'export function evaluateMod25Rule(rule: Mod25LedgerRule, amountCents: number): number {',
    '  return rule.layer * rule.multiplier + amountCents;',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitMjs(modNum) {
  const id = String(modNum).padStart(2, '0');
  if (modNum === 25) {
    return [
      'export function computeErpConsolidationHash(payload, layer = 25) {',
      '  return `erp-stub:${layer}:${String(payload)}`;',
      '}',
      '',
    ].join('\n');
  }
  return [
    `export function computeMod${id}Metric(input) {`,
    `  return Number(input) + ${modNum};`,
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitTestMjs(modNum) {
  const id = String(modNum).padStart(2, '0');
  if (modNum === 25) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeErpConsolidationHash } from '../src/unit.mjs';",
      '',
      "test('computeErpConsolidationHash produces deterministic consolidation token', () => {",
      "  const out = computeErpConsolidationHash('FY26-Q4', 25);",
      "  assert.equal(out, 'erp-25:FY26-Q4:175');",
      '});',
      '',
    ].join('\n');
  }
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import { computeMod${id}Metric } from '../src/unit.mjs';`,
    '',
    `test('computeMod${id}Metric executes module ${id} formula', () => {`,
    `  assert.equal(computeMod${id}Metric(10), ${10 + modNum});`,
    '});',
    '',
  ].join('\n');
}

// 9 concrete task units across 3 slices (S-1: mod-01..03, S-2: mod-12..14, S-3: mod-23..25)
const SLICE_SPECS = [
  { sliceId: 'S-1', title: 'Slice 1: Core Ledger & Tax (mod-01..mod-03)', mods: [1, 2, 3] },
  { sliceId: 'S-2', title: 'Slice 2: Supply Chain & Treasury (mod-12..mod-14)', mods: [12, 13, 14] },
  { sliceId: 'S-3', title: 'Slice 3: Global Reporting & Consolidation (mod-23..mod-25)', mods: [23, 24, 25] },
];

function buildUnitSpecs() {
  const specs = {};
  const sliceUnitIds = { 'S-1': [], 'S-2': [], 'S-3': [] };

  for (let sIdx = 0; sIdx < SLICE_SPECS.length; sIdx += 1) {
    const slice = SLICE_SPECS[sIdx];
    for (let uIdx = 0; uIdx < slice.mods.length; uIdx += 1) {
      const modNum = slice.mods[uIdx];
      const idStr = String(modNum).padStart(2, '0');
      const mod = `mod-${idStr}`;
      const unitId = `u-s${sIdx + 1}-0${uIdx + 1}`;
      const reqId = `REQ-S${sIdx + 1}-0${uIdx + 1}`;
      const oracleId = `orc-s${sIdx + 1}-0${uIdx + 1}`;
      const isConsolidator = modNum === 25;
      const fnName = isConsolidator ? 'computeErpConsolidationHash' : `computeMod${idStr}Metric`;
      const srcPath = `erp/${mod}/src/unit.mjs`;
      const testPath = `erp/${mod}/tests/unit.test.mjs`;

      const stub = isConsolidator
        ? [
            'export function computeErpConsolidationHash(payload, layer = 25) {',
            "  return `stub:${layer}:${String(payload)}`;",
            '}',
            '',
          ].join('\n')
        : `export function ${fnName}() { return -1; }\n`;

      const impl = isConsolidator
        ? [
            "import { computeMod24Metric } from '../../mod-24/src/unit.mjs';",
            '',
            'export function computeErpConsolidationHash(payload, layer = 25) {',
            '  const normalized = String(payload).trim().toUpperCase();',
            '  const upstreamScore = computeMod24Metric(10);',
            '  const checksum = normalized.length * layer;',
            '  if (upstreamScore <= 0) throw new RangeError("invalid upstream score");',
            '  return `erp-${layer}:${normalized}:${checksum}`;',
            '}',
            '',
          ].join('\n')
        : [
            `export function ${fnName}(input) {`,
            `  const n = Number(input);`,
            `  if (!Number.isFinite(n)) throw new TypeError('input must be finite');`,
            `  return n * ${modNum} + ${modNum * 10};`,
            '}',
            '',
          ].join('\n');

      const test = isConsolidator
        ? [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            "import { computeErpConsolidationHash } from '../src/unit.mjs';",
            '',
            "test('computeErpConsolidationHash aggregates mod-24 & produces deterministic consolidation token', () => {",
            "  assert.equal(computeErpConsolidationHash('fy26-q4', 25), 'erp-25:FY26-Q4:175');",
            "  assert.equal(computeErpConsolidationHash('emea', 25), 'erp-25:EMEA:100');",
            '});',
            '',
          ].join('\n')
        : [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            `import { ${fnName} } from '../src/unit.mjs';`,
            '',
            `test('${fnName} computes verified ERP ${mod} metric', () => {`,
            `  assert.equal(${fnName}(10), ${10 * modNum + modNum * 10});`,
            `  assert.equal(${fnName}(0), ${modNum * 10});`,
            `  assert.throws(() => ${fnName}(Number.NaN), TypeError);`,
            '});',
            '',
          ].join('\n');

      specs[unitId] = {
        unitId,
        sliceId: slice.sliceId,
        seq: uIdx + 1,
        reqId,
        oracleId,
        modNum,
        mod,
        fnName,
        srcPath,
        testPath,
        title: `Implement ${fnName} in erp/${mod}`,
        statement: `${fnName} in ${srcPath} must satisfy ${mod} ERP contract and pass ${testPath}`,
        stub,
        impl,
        test,
      };
      sliceUnitIds[slice.sliceId].push(unitId);
    }
  }

  return { specs, sliceUnitIds };
}

const { specs: UNIT_SPECS, sliceUnitIds: SLICE_UNIT_IDS } = buildUnitSpecs();
const UNIT_BY_MOD = new Map(Object.values(UNIT_SPECS).map((u) => [u.mod, u]));

// ============================================================================
// ULTRA-FAST `git fast-import` 10,000-File Seeding (3-Commit Co-Change History) +
// `git checkout -f HEAD` + `git gc --quiet`
// ============================================================================

async function seedViaGitFastImport(repoRoot, filesToSeed, sharedTsconfig) {
  const proc = spawn('git', ['-c', 'gc.auto=0', 'fast-import', '--quiet'], {
    cwd: repoRoot,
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
      `author Global ERP Release <release@global-erp.local> ${epoch} +0000`,
      `committer Global ERP Release <release@global-erp.local> ${epoch} +0000`,
      `data ${commitMsgBytes}`,
      commitMsg,
    ];
    if (fromMark !== null) lines.push(`from :${fromMark}`);
    await pushStr(`${lines.join('\n')}\n`);
  };

  // Mark :1 = shared tsconfig.json blob reused across all 25 packages!
  const tsconfigBytes = Buffer.byteLength(sharedTsconfig, 'utf8');
  await pushStr(`blob\nmark :1\ndata ${tsconfigBytes}\n${sharedTsconfig}\n`);

  // Commit #1 (root): all 10,006 real tracked files in ONE single-stream fast-import!
  await pushCommitHeader(2, 'feat(erp): seed 10,000-file 25-package global ERP monorepo', null, 1764500000);
  for (const [relPath, content] of filesToSeed) {
    if (content === sharedTsconfig) await pushStr(`M 100644 :1 ${relPath}\n`);
    else await pushInlineFile(relPath, content);
  }
  await pushStr('\n');

  // Commit #2 & #3: co-change mod-01 index.ts + entity-001.ts / entity-002.ts so prewarmer gets real coChangeHints!
  const mod01IndexRev2 = makeModIndexTs(1, 'mod-01', 'Entry point for @global-erp/mod-01 (rev 2)');
  const mod01Entity001Rev2 =
    "import type { ErpModuleRule } from '../index.js';\nexport const ERP_ENT_001_CODE = 1001;\nexport function calcErpEnt001(rule: ErpModuleRule, v: number): number { return rule.layer + v + 1001; } // rev 2\n";
  await pushCommitHeader(3, 'chore(mod-01): align ledger index with entity-001', 2, 1764500001);
  await pushInlineFile('erp/mod-01/src/index.ts', mod01IndexRev2);
  await pushInlineFile('erp/mod-01/src/entities/entity-001.ts', mod01Entity001Rev2);
  await pushStr('\n');

  const mod01IndexRev3 = makeModIndexTs(1, 'mod-01', 'Entry point for @global-erp/mod-01 (rev 3)');
  const mod01Entity002Rev3 =
    "import type { ErpModuleRule } from '../index.js';\nexport const ERP_ENT_002_CODE = 1002;\nexport function calcErpEnt002(rule: ErpModuleRule, v: number): number { return rule.layer + v + 1002; } // rev 3\n";
  await pushCommitHeader(4, 'chore(mod-01): align ledger index with entity-002', 3, 1764500002);
  await pushInlineFile('erp/mod-01/src/index.ts', mod01IndexRev3);
  await pushInlineFile('erp/mod-01/src/entities/entity-002.ts', mod01Entity002Rev3);
  await pushStr('\n');

  await pushStr('done\n');
  await flush();
  proc.stdin.end();
  await exitPromise;
}

async function createGlobalErp10kSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-global-erp-10k-demo-')));
  try {
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    const filesToSeed = [
      ['.gitignore', ['node_modules/', 'dist/', 'erp/*/dist/', '.env.local', ''].join('\n')],
      [
        'package.json',
        `${JSON.stringify(
          {
            name: 'global-enterprise-erp-10k-monorepo',
            private: true,
            type: 'module',
            workspaces: ['erp/*'],
          },
          null,
          2,
        )}\n`,
      ],
      [
        'README.md',
        '# Global Enterprise ERP Monorepo (10,000 Files / 25 Packages)\n\n25 workspace packages (`erp/mod-01` .. `erp/mod-25`) x 400 tracked files = 10,000 real tracked files, 25 separate `tsconfig.json`s (no root `tsconfig.json`), and a 25-layer `.berrycode/arch-manifest.yaml` (250,000 layer-file pairs).\n',
      ],
      [
        'docs/ERP_ARCHITECTURE.md',
        [
          '# Global Enterprise ERP Architecture Standard',
          '',
          'Type: standard',
          'Status: current',
          'Updated: 2026-11-30',
          'Version: 2.0.0',
          '',
          'Strict 25-layer unidirectional ERP DAG (`erp/mod-01` through `erp/mod-25`) with per-package TypeScript projects and canonical global consolidation ownership in `erp/mod-25/src/unit.mjs`.',
          '',
        ].join('\n'),
      ],
      ['.berrycode/arch-manifest.yaml', buildArchManifestYaml()],
      [
        '.berrycode/specs/global-erp-contract.md',
        [
          '# Global Enterprise ERP 25-Layer Contract',
          '',
          '- Lower ERP modules (`mod-01..mod-24`) must never import from higher modules (single-line OR multi-line).',
          '- `computeErpConsolidationHash` is canonically owned by `erp/mod-25/src/unit.mjs`.',
          '- Every module maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
          '',
        ].join('\n'),
      ],
    ];

    const sharedTsconfig = makePackageTsconfig();
    for (let p = 0; p < ERP_PACKAGES.length; p += 1) {
      const modNum = p + 1;
      const idStr = String(modNum).padStart(2, '0');
      const mod = ERP_PACKAGES[p];
      const unitSpec = UNIT_BY_MOD.get(mod);

      const pkgEntries = [
        [
          `erp/${mod}/package.json`,
          `${JSON.stringify({ name: `@global-erp/${mod}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
        ],
        [`erp/${mod}/tsconfig.json`, sharedTsconfig],
        [`erp/${mod}/src/index.ts`, makeModIndexTs(modNum, mod)],
        [`erp/${mod}/src/unit.mjs`, unitSpec ? unitSpec.stub : makeDefaultUnitMjs(modNum)],
        [`erp/${mod}/tests/unit.test.mjs`, unitSpec ? unitSpec.test : makeDefaultUnitTestMjs(modNum)],
      ];

      const entityCount = FILES_PER_PACKAGE - pkgEntries.length; // 395 real .ts entity files per package
      assert.equal(entityCount, 395);
      for (let e = 1; e <= entityCount; e += 1) {
        const eStr = String(e).padStart(3, '0');
        // Include a real intra-package TypeScript import on every entity so arch-fitness
        // genuinely evaluates all 10,000 files x 25 layers (250,000 layer-file pairs)!
        pkgEntries.push([
          `erp/${mod}/src/entities/entity-${eStr}.ts`,
          `import type { ErpModuleRule } from '../index.js';\nexport const ERP_ENT_${eStr}_CODE = ${1000 + e};\nexport function calcErpEnt${eStr}(rule: ErpModuleRule, v: number): number { return rule.layer + v + ${1000 + e}; }\n`,
        ]);
      }

      assert.equal(pkgEntries.length, FILES_PER_PACKAGE, `Expected ${FILES_PER_PACKAGE} files in ${mod}`);
      for (const entry of pkgEntries) filesToSeed.push(entry);
    }

    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Global ERP Release']);
    gitSync(repoRoot, ['config', 'user.email', 'release@global-erp.local']);
    gitSync(repoRoot, ['config', 'gc.auto', '0']);

    // CRITICAL SPEED TECHNIQUE: Stream ALL 10,006 real tracked files + the 3-commit co-change
    // history (ContextPrewarmerEngine coChangeHints!) via a single `git fast-import`!
    const tFastImport0 = performance.now();
    await seedViaGitFastImport(repoRoot, filesToSeed, sharedTsconfig);
    const fastImportMs = Math.round(performance.now() - tFastImport0);

    // Materialize all 10,006 files into working tree + index via `git checkout -f HEAD`
    const tCheckout0 = performance.now();
    gitSync(repoRoot, ['-c', 'core.preloadIndex=true', 'checkout', '-f', '-q', 'HEAD'], {}, 180_000);
    const checkoutMs = Math.round(performance.now() - tCheckout0);

    // Pack ALL 10,000+ objects AND refs via REAL `git gc --quiet`!
    const tGc0 = performance.now();
    gitSync(repoRoot, ['gc', '--quiet'], {}, 240_000);
    const gitGcMs = Math.round(performance.now() - tGc0);

    // Wire ignored node_modules/.bin/tsc symlink to workspace TypeScript compiler
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const seedMs = Math.round(performance.now() - t0);
    return { root, repoRoot, dshHome, seedMs, fastImportMs, checkoutMs, gitGcMs };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Cordis-Faithful Host + Browser Dock Harness (Compiled dsh-host + client.js)
// ============================================================================

function createCordisHostHarness() {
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
  let tokenSeq = 0;

  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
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
          id: `goal-${Date.now()}`,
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
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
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
    mountedBrowserDock = null;
  };

  return {
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getActiveMod: () => {
      assert.ok(activeScope, 'No active BerryCode host mounted');
      return activeScope.mod;
    },
    getState: () => {
      assert.ok(activeScope, 'No active BerryCode host mounted');
      return activeScope.mod.acquireRetainedState(activeScope.mod.name).state;
    },
    emit,
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      assert.ok(def, `Command /${commandName} not registered`);
      return def.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        input,
        agent: execCtx.agent,
      });
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      assert.ok(entry, `Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${++tokenSeq}`,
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
        token: `tok-${++tokenSeq}`,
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
// Main Demo Execution
// ============================================================================

verifyBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  ContextPrewarmerEngine,
  GitWorkspaceEngine,
  detectNativeAnalyzers,
  recoverCrashNonDestructively,
  runArchFitnessCheck,
  runNativeAnalyzers,
  verifyGitControlPlane,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

let sandbox = null;
let host = null;
let lastHostMod = null;
const exposedBugs = [];

try {
  sandbox = await createGlobalErp10kSandbox();
  const { repoRoot, dshHome, seedMs, fastImportMs, checkoutMs, gitGcMs } = sandbox;

  console.log('Large-Project Demo #27: 10,000-File 25-Package Global Enterprise ERP Monorepo');
  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 10,000-File O(dirty) & Control-Plane Benchmark
  // ==========================================================================
  stage(1, '10,000-File O(dirty) & Control-Plane Benchmark (Zero ENOBUFS)');

  const trackedErpFiles = gitSync(repoRoot, ['ls-files', 'erp']).split('\n').filter(Boolean);
  assert.equal(trackedErpFiles.length, TOTAL_ERP_FILES, `Expected 10,000 tracked ERP files, got ${trackedErpFiles.length}`);
  const trackedTotal = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean).length;
  assert.equal(existsSync(join(repoRoot, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
  const modTsconfigs = ERP_PACKAGES.filter((m) => existsSync(join(repoRoot, `erp/${m}/tsconfig.json`)));
  assert.equal(modTsconfigs.length, PACKAGE_COUNT, `Expected 25 separate tsconfig.json files, got ${modTsconfigs.length}`);

  // 1a. verifyGitControlPlane on 10,000 tracked files
  const tCp = performance.now();
  const cpCheck = await verifyGitControlPlane(repoRoot);
  const cpMs = performance.now() - tCp;
  assert.equal(cpCheck.ok, true, `verifyGitControlPlane failed on 10,000 files: ${cpCheck.detail}`);
  assert.match(cpCheck.digest, /^[0-9a-f]{64}$/);
  if (cpMs > machineBudget(10)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:108,163 verifyGitControlPlane() took ${cpMs.toFixed(1)}ms on 10,000 tracked files (exceeding its "<3ms" contract) because \`git ls-files -v -z\` streams all 10,000 index entries (~420KB) on every pre/post dispatch check.`,
    );
  }

  // 1b. O(dirty) capture + reconcile benchmark across 10,000 real tracked files (< 900ms) + zero ENOBUFS
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'erp/mod-01/src/entities/entity-001.ts';
  const benchOrig = readFileSync(join(repoRoot, benchRel), 'utf8');
  const runDirtyCycle = async (tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['erp/mod-01/tests/unit.test.mjs']);
    writeFileSync(join(repoRoot, benchRel), `${benchOrig}// bench10k:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['erp/mod-01/src/**'],
      lockedPaths: ['erp/mod-01/tests/unit.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected 10k benchmark cycle ok, got: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };

  await runDirtyCycle('warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) {
    dirtyLatencies.push(await runDirtyCycle(`iter-${i}`));
  }
  writeFileSync(join(repoRoot, benchRel), benchOrig, 'utf8');
  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  assert.ok(medianDirtyMs < perfBudget(900), `Expected O(dirty) median < 900ms on 10,000 files, got ${medianDirtyMs.toFixed(1)}ms`);
  if (medianDirtyMs > machineBudget(100)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:188 listDirtyInternal() unconditionally executes \`git ls-tree -r -z HEAD\` over all 10,000 tracked files (~960KB stdout) twice per capture+reconcile cycle even when the repo has 0 submodules, making O(dirty) capture+reconcile O(N_tracked) (${medianDirtyMs.toFixed(1)}ms median at 10k files).`,
    );
  }

  // 1c. Verify out-of-scope firewall rollback works cleanly at 10,000 files
  const snapBlocked = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['erp/mod-25/tests/unit.test.mjs']);
  const strayRel = 'erp/mod-25/src/entities/entity-395.ts';
  const strayOrig = readFileSync(join(repoRoot, strayRel), 'utf8');
  writeFileSync(join(repoRoot, strayRel), `${strayOrig}// unauthorized-write\n`, 'utf8');
  const recBlocked = await gitEngine.reconcilePostDispatch({
    repoRoot,
    snapshot: snapBlocked,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['erp/mod-01/src/**'],
    lockedPaths: ['erp/mod-25/tests/unit.test.mjs'],
  });
  assert.equal(recBlocked.ok, false, 'Expected out-of-scope write to mod-25 to be blocked');
  assert.equal(recBlocked.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recBlocked.rolledBackPaths.includes(strayRel));
  assert.equal(readFileSync(join(repoRoot, strayRel), 'utf8'), strayOrig);

  console.log(
    `Scale verified : 25 packages x 400 = ${trackedErpFiles.length} ERP files (${trackedTotal} tracked) | git fast-import=${(fastImportMs).toFixed(1)}ms, checkout=${(checkoutMs).toFixed(1)}ms, gc=${(gitGcMs).toFixed(1)}ms (totalSeed=${(seedMs).toFixed(1)}ms) | tsconfigs=${modTsconfigs.length} (no root) | layers=25 (${LAYER_FILE_PAIRS} pairs)`,
  );
  console.log(
    `Control plane  : verifyGitControlPlane=PASS (${cpMs.toFixed(1)}ms) | digest=${cpCheck.digest.slice(0, 12)} | ENOBUFS=0`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 900ms across 5 cycles on 10,000 files) | firewallRollback=PASS`,
  );

  // ==========================================================================
  // Stage 2 — 10,000-File tscRepoDigest + 25-Package allMode + arch-fitness (250,000 Pairs!)
  // ==========================================================================
  stage(2, '10,000-File tscRepoDigest + 25-Package allMode + arch-fitness (250,000 Pairs + Multi-Line Import)');

  // 2a. Verify detectNativeAnalyzers(repoRoot, []) discovers ALL 25/25 tsconfig.json files in allMode!
  const tAllMode = performance.now();
  const allModeTscSpecs = detectNativeAnalyzers(repoRoot, []).filter((s) => s.name === 'tsc');
  const allModeMs = performance.now() - tAllMode;
  assert.equal(
    allModeTscSpecs.length,
    PACKAGE_COUNT,
    `Expected allMode detectNativeAnalyzers(repoRoot, []) to discover 25/25 tsconfigs, got ${allModeTscSpecs.length}`,
  );
  const allModeCfgs = allModeTscSpecs.map((s) => s.args[1]);
  assert.ok(allModeCfgs.includes('erp/mod-01/tsconfig.json'), 'Expected erp/mod-01/tsconfig.json in allMode');
  assert.ok(allModeCfgs.includes('erp/mod-12/tsconfig.json'), 'Expected erp/mod-12/tsconfig.json in allMode');
  assert.ok(allModeCfgs.includes('erp/mod-25/tsconfig.json'), 'Expected erp/mod-25/tsconfig.json in allMode');

  // 2b. Dirty mod-01, mod-12, and mod-25 (with a real TS2322 in erp/mod-25/src/index.ts!)
  const dirtyTsPaths = DIRTY_TSC_PACKAGES.map((m) => `erp/${m}/src/index.ts`);
  const origIndexContents = new Map();
  for (const rel of dirtyTsPaths) {
    origIndexContents.set(rel, readFileSync(join(repoRoot, rel), 'utf8'));
  }

  const detectedDirtyTsc = detectNativeAnalyzers(repoRoot, dirtyTsPaths).filter((s) => s.name === 'tsc');
  assert.equal(detectedDirtyTsc.length, 3, `Expected 3 dirty tsc specs, got ${detectedDirtyTsc.length}`);

  writeFileSync(join(repoRoot, 'erp/mod-01/src/index.ts'), `${origIndexContents.get('erp/mod-01/src/index.ts')}// dirty-stage2:mod-01\n`, 'utf8');
  writeFileSync(join(repoRoot, 'erp/mod-12/src/index.ts'), `${origIndexContents.get('erp/mod-12/src/index.ts')}// dirty-stage2:mod-12\n`, 'utf8');
  writeFileSync(join(repoRoot, 'erp/mod-25/src/index.ts'), makeMod25BrokenIndexTs(), 'utf8');

  const tFail = performance.now();
  const failReport = await runNativeAnalyzers(repoRoot, dirtyTsPaths);
  const failMs = performance.now() - tFail;
  assert.equal(failReport.ok, false, 'Expected runNativeAnalyzers to fail on TS2322 in erp/mod-25/src/index.ts');
  const ts2322 = failReport.findings.find(
    (f) => f.analyzer === 'tsc' && f.path === 'erp/mod-25/src/index.ts' && f.message.includes('TS2322'),
  );
  assert.ok(ts2322, `Expected TS2322 finding in erp/mod-25/src/index.ts, got: ${JSON.stringify(failReport.findings)}`);

  // 2c. Fix erp/mod-25/src/index.ts -> measure cold vs cached tscRepoDigest at 10,000 files!
  writeFileSync(
    join(repoRoot, 'erp/mod-25/src/index.ts'),
    `${origIndexContents.get('erp/mod-25/src/index.ts')}// fixed-stage2:mod-25\n`,
    'utf8',
  );

  const tCold = performance.now();
  const coldReport = await runNativeAnalyzers(repoRoot, dirtyTsPaths);
  const coldMs = performance.now() - tCold;
  assert.equal(coldReport.ok, true, `Expected clean cold pass after fixing mod-25, got: ${JSON.stringify(coldReport.findings)}`);
  assert.equal(coldReport.findings.length, 0);

  const tCached = performance.now();
  const cachedReport = await runNativeAnalyzers(repoRoot, dirtyTsPaths);
  const cachedMs = performance.now() - tCached;
  assert.equal(cachedReport.ok, true, `Expected clean cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
  assert.equal(cachedReport.findings.length, 0);
  const speedup = coldMs / Math.max(cachedMs, 0.1);
  assert.ok(cachedMs < coldMs, `Expected cached (${cachedMs.toFixed(1)}ms) faster than cold (${coldMs.toFixed(1)}ms)`);

  if (cachedMs > machineBudget(300)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/native-analyzers.ts:57-84 tscRepoDigest() cached re-run on 10,000 tracked files took ${cachedMs.toFixed(1)}ms (cold=${coldMs.toFixed(1)}ms, ${speedup.toFixed(2)}x speedup).`,
    );
  }

  // 2d. Benchmark arch-fitness at 10,000 files x 25 layers (250,000 pairs!): incremental (3 files) vs full-repo (10,000 files)
  const tArchInc = performance.now();
  const archIncClean = runArchFitnessCheck(repoRoot, dirtyTsPaths);
  const archIncMs = performance.now() - tArchInc;
  assert.equal(archIncClean.length, 0, `Unexpected incremental arch findings: ${JSON.stringify(archIncClean)}`);

  const tArchFull = performance.now();
  const archFullClean = runArchFitnessCheck(repoRoot, []);
  const archFullMs = performance.now() - tArchFull;
  assert.equal(archFullClean.length, 0, `Unexpected full-repo arch findings: ${JSON.stringify(archFullClean)}`);

  if (archFullMs > machineBudget(600)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/arch-fitness.ts:129-178 runArchFitnessCheck(repoRoot, []) full-repo scan on 10,000 files x 25 layers (250,000 pairs) took ${archFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental on 3 files): gitGrepCandidates() searches generic tokens ["import","require","from"] which match ~9,900/10,000 real TS files (~0% selectivity), then line 156 calls addSafe()->realpathSync() per file (~9,900 syscalls) before ~9,900 synchronous readFileSync() calls.`,
    );
  }

  // 2e. Empirically test MULTI-LINE illegal upward import mod-01 -> mod-25 against BOTH incremental AND full-repo Wave 76 git grep pre-filter!
  const multiLineIllegalTs = [
    '// Multi-line upward import torture test (mod-01 -> mod-25)',
    'import {',
    '  MOD_25_LAYER,',
    '} from \'../../mod-25/src/index.ts\';',
    '',
    'export const BAD_UPWARD_REF = MOD_25_LAYER;',
    '',
  ].join('\n');
  writeFileSync(join(repoRoot, 'erp/mod-01/src/index.ts'), multiLineIllegalTs, 'utf8');

  const multiLineIncFindings = runArchFitnessCheck(repoRoot, ['erp/mod-01/src/index.ts']);
  const multiLineFullFindings = runArchFitnessCheck(repoRoot, []);
  const incHit = multiLineIncFindings.find(
    (f) => f.path === 'erp/mod-01/src/index.ts' && f.message.includes('Layer layer-mod-01 forbids import'),
  );
  const fullHit = multiLineFullFindings.find(
    (f) => f.path === 'erp/mod-01/src/index.ts' && f.message.includes('Layer layer-mod-01 forbids import'),
  );
  assert.ok(incHit, `Incremental arch-fitness missed multi-line import: ${JSON.stringify(multiLineIncFindings)}`);
  if (!fullHit) {
    exposedBugs.push(
      `[BUG] packages/engines/src/arch-fitness.ts:129-145 gitGrepCandidates() pre-filter MISSED multi-line illegal upward import in erp/mod-01/src/index.ts during full-repo runArchFitnessCheck(repoRoot, [])!`,
    );
  }
  assert.ok(fullHit, `Full-repo arch-fitness (git grep pre-filter) missed multi-line import: ${JSON.stringify(multiLineFullFindings)}`);

  // Also test a multi-line dynamic import() with string literal on next line!
  const multiLineDynImportTs = [
    '// Multi-line dynamic import() torture test (mod-01 -> mod-25)',
    'export async function loadIllegalMod25() {',
    '  return import(',
    "    '../../mod-25/src/index.ts'",
    '  );',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(repoRoot, 'erp/mod-01/src/index.ts'), multiLineDynImportTs, 'utf8');
  const dynFullFindings = runArchFitnessCheck(repoRoot, []);
  const dynHit = dynFullFindings.find(
    (f) => f.path === 'erp/mod-01/src/index.ts' && f.message.includes('Layer layer-mod-01 forbids import'),
  );
  if (!dynHit) {
    exposedBugs.push(
      `[BUG] packages/engines/src/arch-fitness.ts:12/129-145 full-repo runArchFitnessCheck(repoRoot, []) missed multi-line dynamic import(\\n '../../mod-25/src/index.ts' \\n) in erp/mod-01/src/index.ts.`,
    );
  }
  assert.ok(dynHit, `Full-repo arch-fitness missed multi-line dynamic import(): ${JSON.stringify(dynFullFindings)}`);

  // Restore clean Stage 2 files before Stage 3
  for (const [rel, orig] of origIndexContents.entries()) {
    writeFileSync(join(repoRoot, rel), orig, 'utf8');
  }

  console.log(
    `allMode 25-pkg : detectNativeAnalyzers(repoRoot, []) discovered ${allModeTscSpecs.length}/25 tsconfigs (${allModeMs.toFixed(1)}ms) | dirty=3/3 [mod-01, mod-12, mod-25] | caught TS2322 in erp/mod-25/src/index.ts (${failMs.toFixed(1)}ms)`,
  );
  console.log(
    `10k tscDigest  : cold=${coldMs.toFixed(1)}ms (3x tsc parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, 10,000-file digest) | speedup=${speedup.toFixed(2)}x`,
  );
  console.log(
    `Arch-fitness10k: incremental(3 files)=${archIncMs.toFixed(1)}ms | full-repo(10,000 files x 25 layers = 250,000 pairs)=${archFullMs.toFixed(1)}ms | multi-line import=CAUGHT(inc+full) | dynamic-multiline=CAUGHT`,
  );

  // ==========================================================================
  // Stage 3 — Multi-Slice T3 UltraCode + Real node --test + Prewarmer + Crash Recovery at 10,000 Files
  // ==========================================================================
  stage(3, 'Multi-Slice T3 UltraCode + Real node --test + ContextPrewarmerEngine + Crash Recovery at 10,000 Files');

  const hostMod = await importBuiltHost('v1');
  lastHostMod = hostMod;
  const clientMod = loadBuiltClient();
  host = createCordisHostHarness();
  await host.mountBuiltHost(hostMod, { dshHome });
  host.mountBuiltClient(clientMod);

  const agent = { id: 'agent-erp-10k', sessionId: 'sess-erp-10k', parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
  host.registerAgent(agent);
  const execCtx = { sessionId: agent.sessionId, workspaceRoot: repoRoot, agent };

  // 3a. Start T3 UltraCode run
  const startRes = await host.runCommandHandler(
    'ultracode',
    'Deliver 10,000-file 25-package Global Enterprise ERP core across 3 slices --budget 2.00 --hours 4',
    execCtx,
  );
  assert.equal(startRes.ok, true, `UltraCode start failed: ${startRes.text}`);
  assert.ok(startRes.text.includes('Started T3 run'));

  const state = host.getState();
  const store = state.stores.get(repoRoot);
  assert.ok(store, 'Expected host SqliteStateStore bound to repoRoot');
  const activeRun = store.getActiveRun(repoRoot);
  assert.ok(activeRun, 'Expected active T3 run');
  const runId = activeRun.runId;
  assert.equal(activeRun.tier, 3);

  // 3b. Preflight + Clarification + Lock 3-Slice Plan (S-1 concrete + S-2..S-3 sketches)
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, host.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-erp-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-erp-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-erp-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-erp-10k',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '10,000-file 25-package Global Enterprise ERP monorepo with 25 separate tsconfig.json files and 25-layer arch-manifest.yaml',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm 25-layer unidirectional ERP DAG and canonical consolidation owner in mod-25?' }],
        autoResolvedDecisions: [
          {
            topic: '25-layer ERP DAG',
            decision: 'mod-01 -> mod-25 strict DAG enforced by .berrycode/arch-manifest.yaml',
            evidence: '.berrycode/arch-manifest.yaml:1',
          },
        ],
      }),
    };
  });
  const preflight = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx));
  assert.equal(preflight.ok, true, `preflight failed: ${JSON.stringify(preflight)}`);

  host.emit('session/event', {
    type: 'ask_user/resolved',
    sessionId: execCtx.sessionId,
    payload: {
      answers: [
        {
          id: 'Q1',
          answer: 'Enforce strict mod-01..mod-25 25-layer DAG and canonical computeErpConsolidationHash in erp/mod-25/src/unit.mjs',
        },
      ],
    },
  });

  const clarify = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'record_clarification',
        items: [
          {
            reqId: 'CLAR-1',
            statement: 'Enforce strict 25-layer mod-01..mod-25 DAG and canonical consolidation in erp/mod-25/src/unit.mjs',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(clarify.ok, true, `record_clarification failed: ${JSON.stringify(clarify)}`);

  const lockS1 = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: SLICE_UNIT_IDS['S-1'].map((id) => ({
          reqId: UNIT_SPECS[id].reqId,
          kind: 'REQ',
          statement: UNIT_SPECS[id].statement,
        })),
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: SLICE_SPECS[0].title,
            reqIds: ['CLAR-1', ...SLICE_UNIT_IDS['S-1'].map((id) => UNIT_SPECS[id].reqId)],
          },
          ...SLICE_UNIT_IDS['S-1'].map((id, idx) => ({
            unitId: id,
            parentId: 'S-1',
            kind: 'task',
            seq: idx + 1,
            wave: idx === 0 ? 0 : 1,
            title: UNIT_SPECS[id].title,
            reqIds: idx === 0 ? ['CLAR-1', UNIT_SPECS[id].reqId] : [UNIT_SPECS[id].reqId],
            allowedWriteGlobs: [`erp/${UNIT_SPECS[id].mod}/src/**`],
          })),
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: `${SLICE_SPECS[1].title} (Sketch)`,
            reqIds: SLICE_UNIT_IDS['S-2'].map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 3,
            isSketch: true,
            title: `${SLICE_SPECS[2].title} (Sketch)`,
            reqIds: SLICE_UNIT_IDS['S-3'].map((id) => UNIT_SPECS[id].reqId),
          },
        ],
        oracles: SLICE_UNIT_IDS['S-1'].map((id, idx) => ({
          oracleId: UNIT_SPECS[id].oracleId,
          kind: 'unit',
          reqIds: idx === 0 ? ['CLAR-1', UNIT_SPECS[id].reqId] : [UNIT_SPECS[id].reqId],
          argv: [process.execPath, '--test', UNIT_SPECS[id].testPath],
          lockedTestPaths: [UNIT_SPECS[id].testPath],
          timeoutTier: 'fast_30s',
        })),
      },
      execCtx,
    ),
  );
  assert.equal(lockS1.ok, true, `lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);
  assert.equal(lockS1.state, 'EXECUTING');

  const reqEvidenceRef = new Map([['CLAR-1', '.berrycode/arch-manifest.yaml:1']]);
  const provenReqIds = ['CLAR-1'];
  const reuseCatalogSnapshots = [];

  const executeUnit = async (unitId, alreadyClaimed = false) => {
    const spec = UNIT_SPECS[unitId];
    if (!alreadyClaimed) {
      const claim = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId }, execCtx));
      assert.equal(claim.ok, true, `claim_unit ${unitId} failed: ${JSON.stringify(claim)}`);
    }
    const writeRes = await host.dispatchWriteTool(spec.srcPath, spec.impl, execCtx);
    assert.equal(writeRes.isError, false, `write ${spec.srcPath} failed: ${writeRes.content}`);
    const submit = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId, summary: `Verified ${spec.mod} (${spec.fnName})` },
        execCtx,
      ),
    );
    assert.equal(submit.ok, true, `submit_unit ${unitId} failed: ${JSON.stringify(submit)}`);
    const ruling = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'record_ruling',
          scopePath: spec.srcPath,
          title: `ERP 25-layer contract ${spec.mod}`,
          summary: `Verified ${spec.fnName} in ${spec.srcPath} at 10,000-file scale.`,
        },
        execCtx,
      ),
    );
    assert.equal(ruling.ok, true, `record_ruling ${unitId} failed: ${JSON.stringify(ruling)}`);
    reqEvidenceRef.set(spec.reqId, `${spec.srcPath}:1`);
    provenReqIds.push(spec.reqId);
    return submit;
  };

  // 3c. Catch illegal MULTI-LINE upward import mod-01 -> mod-25 via T3 submit_unit arch-manifest gate!
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-01' }, execCtx)).ok, true);
  const illegalMultiLineUnitSrc = [
    'import {',
    '  computeErpConsolidationHash',
    "} from '../../mod-25/src/unit.mjs';",
    'export function computeMod01Metric(input) {',
    '  return computeErpConsolidationHash(input, 25).length;',
    '}',
    '',
  ].join('\n');
  assert.equal((await host.dispatchWriteTool(UNIT_SPECS['u-s1-01'].srcPath, illegalMultiLineUnitSrc, execCtx)).isError, false);
  const badSubmit = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-01', summary: 'Attempt illegal multi-line import mod-01 -> mod-25' },
      execCtx,
    ),
  );
  assert.equal(badSubmit.ok, false, 'Expected T3 submit_unit arch-manifest gate to block multi-line mod-01 -> mod-25 import');
  assert.equal(badSubmit.code, 'ORACLE_FAILED');
  assert.ok(String(badSubmit.detail).includes('Layer layer-mod-01 forbids import'), `Unexpected detail: ${badSubmit.detail}`);
  await executeUnit('u-s1-01', true);
  for (const id of SLICE_UNIT_IDS['S-1'].slice(1)) await executeUnit(id);

  const closeSliceAndRefineNext = async (doneSliceId, nextSliceId, wfSeq) => {
    host.setWorkflowHandler(async (opts) => {
      assert.ok(opts?.args, 'Expected workflow args on slice_closeout');
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-s-${wfSeq}-a`, toolName: 'read', payload: { callId: `s-r-${wfSeq}` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-s-${wfSeq}-b`, toolName: 'grep', payload: { callId: `s-g-${wfSeq}` } });
      return {
        id: `wf-erp-slice-${doneSliceId}-${wfSeq}`,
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

    const closeout = parseJson(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
    );
    assert.equal(closeout.ok, true, `slice_closeout ${doneSliceId} failed: ${JSON.stringify(closeout)}`);
    assert.equal(closeout.verdict, 'REFINE_NEXT_SLICE');

    const nextIds = SLICE_UNIT_IDS[nextSliceId];
    const refine = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'refine_sketch',
          sliceId: nextSliceId,
          reqIds: nextIds.map((id) => UNIT_SPECS[id].reqId),
          tasks: nextIds.map((id) => ({
            unitId: id,
            seq: UNIT_SPECS[id].seq,
            wave: 1,
            title: UNIT_SPECS[id].title,
            reqIds: [UNIT_SPECS[id].reqId],
            allowedWriteGlobs: [`erp/${UNIT_SPECS[id].mod}/src/**`],
          })),
          oracles: nextIds.map((id) => ({
            oracleId: UNIT_SPECS[id].oracleId,
            kind: 'unit',
            reqIds: [UNIT_SPECS[id].reqId],
            argv: [process.execPath, '--test', UNIT_SPECS[id].testPath],
            lockedTestPaths: [UNIT_SPECS[id].testPath],
            timeoutTier: 'fast_30s',
          })),
        },
        execCtx,
      ),
    );
    assert.equal(refine.ok, true, `refine_sketch ${nextSliceId} failed: ${JSON.stringify(refine)}`);
    assert.equal(refine.tasksUpserted, 3);

    const lockNext = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          sliceId: nextSliceId,
          reqs: nextIds.map((id) => ({
            reqId: UNIT_SPECS[id].reqId,
            kind: 'REQ',
            statement: UNIT_SPECS[id].statement,
          })),
        },
        execCtx,
      ),
    );
    assert.equal(lockNext.ok, true, `lock_plan ${nextSliceId} failed: ${JSON.stringify(lockNext)}`);
    assert.equal(lockNext.state, 'EXECUTING');

    const catalog = state.reuseCatalogs.get(runId) ?? '';
    const catalogBytes = Buffer.byteLength(catalog, 'utf8');
    assert.ok(catalogBytes > 0 && catalogBytes <= REUSE_CATALOG_MAX_BYTES, `Invalid reuse catalog bytes: ${catalogBytes}`);
    reuseCatalogSnapshots.push({ slice: nextSliceId, bytes: catalogBytes });
  };

  // Close S-1 -> refine S-2
  await closeSliceAndRefineNext('S-1', 'S-2', 1);

  // 3d. ContextPrewarmerEngine at 10,000 files!
  const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
  const tPrewarm = performance.now();
  const prewarmPack = await prewarmer.buildSubagentPack({
    runId,
    unitId: 'u-s2-01',
    repoRoot,
    targetPaths: ['erp/mod-01/src/index.ts', 'erp/mod-01/src/unit.mjs'],
  });
  const prewarmMs = performance.now() - tPrewarm;
  assert.ok(prewarmPack.totalBytes <= PREWARM_PACK_MAX_BYTES, `Prewarm pack exceeded ${PREWARM_PACK_MAX_BYTES} B: ${prewarmPack.totalBytes}`);
  assert.ok(prewarmPack.reuseCatalog.length > 0, 'Expected non-empty reuseCatalog');
  assert.ok(prewarmPack.neighborExports.length > 0, 'Expected non-empty neighborExports');
  assert.ok(prewarmPack.coChangeHints.length >= 1, `Expected >= 1 coChangeHints, got ${JSON.stringify(prewarmPack.coChangeHints)}`);
  assert.ok(prewarmPack.relevantNotes.length >= 1, 'Expected >= 1 relevantNotes');
  assert.ok(
    prewarmPack.curiaActivePointers.some((p) => p.includes('docs/ERP_ARCHITECTURE.md')),
    `Expected docs/ERP_ARCHITECTURE.md in curiaActivePointers: ${JSON.stringify(prewarmPack.curiaActivePointers)}`,
  );

  // 3e. Non-Destructive Crash Recovery (recoverCrashNonDestructively) at 10,000 Files!
  const headBeforeCrash = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  const managedRel = 'erp/mod-12/src/unit.mjs';
  const managedOrig = readFileSync(join(repoRoot, managedRel), 'utf8');
  const wipRel = 'notes/erp-human-wip.txt';
  const wipContent = 'Human ERP architect WIP notes — must survive SIGKILL crash recovery untouched at 10,000 files.\n';
  const staleLockRel = '.git/index.lock';

  // Simulate mid-execution crash: dirty managed file + untracked human WIP + stale .git/index.lock
  writeFileSync(join(repoRoot, managedRel), '// partial-crashed-write-before-sigkill\nexport const CRASHED = true;\n', 'utf8');
  mkdirSync(join(repoRoot, 'notes'), { recursive: true });
  writeFileSync(join(repoRoot, wipRel), wipContent, 'utf8');
  writeFileSync(join(repoRoot, staleLockRel), '999999\n', 'utf8');

  const tCrash = performance.now();
  const recoveryPlan = await recoverCrashNonDestructively({
    repoRoot,
    runId,
    state: 'EXECUTING',
    activeUnitId: 'u-s2-01',
    managedPaths: [managedRel],
    preRunWipPaths: [wipRel],
    lastEventsSummary: ['slice S-1 verified', 'claimed u-s2-01', 'SIGKILL simulated at 10k files'],
    isPidAlive: () => false,
  });
  const crashMs = performance.now() - tCrash;

  assert.ok(
    recoveryPlan.crashRef && recoveryPlan.crashRef.startsWith('refs/berrycode/crash/'),
    `Expected refs/berrycode/crash/... snapshot ref, got: ${recoveryPlan.crashRef}`,
  );
  const crashRefSha = gitSync(repoRoot, ['rev-parse', '--verify', recoveryPlan.crashRef]);
  assert.match(crashRefSha, /^[0-9a-f]{40,64}$/);
  assert.ok(recoveryPlan.clearedLocks.includes(staleLockRel), `Expected stale lock cleared: ${JSON.stringify(recoveryPlan.clearedLocks)}`);
  assert.equal(existsSync(join(repoRoot, staleLockRel)), false, 'Stale .git/index.lock must be removed');
  assert.ok(recoveryPlan.restoredPaths.includes(managedRel), `Expected managed file restored: ${JSON.stringify(recoveryPlan.restoredPaths)}`);
  assert.equal(readFileSync(join(repoRoot, managedRel), 'utf8'), managedOrig, 'Managed file must be restored byte-exact to HEAD');
  assert.ok(recoveryPlan.preservedWipPaths.includes(wipRel), `Expected WIP preserved: ${JSON.stringify(recoveryPlan.preservedWipPaths)}`);
  assert.equal(readFileSync(join(repoRoot, wipRel), 'utf8'), wipContent, 'Human WIP file must remain byte-exact on disk');
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must remain completely untouched after crash recovery');
  // Verify the crash snapshot ref actually captured the crashed managed file content!
  const snapshotManagedContent = gitSync(repoRoot, ['show', `${recoveryPlan.crashRef}:${managedRel}`]);
  assert.ok(snapshotManagedContent.includes('partial-crashed-write-before-sigkill'), 'Crash snapshot ref must preserve crashed dirty state');
  const briefingBytes = Buffer.byteLength(JSON.stringify(recoveryPlan.briefing), 'utf8');
  assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `Recovery briefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);

  if (crashMs > machineBudget(1000)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/forensics.ts:131-189 recoverCrashNonDestructively() took ${crashMs.toFixed(1)}ms on 10,000 tracked files.`,
    );
  }

  // Clean up simulated untracked WIP directory after asserting preservation
  rmSync(join(repoRoot, 'notes'), { recursive: true, force: true });

  // Finish S-2 (3 units) -> close S-2 -> refine S-3 -> finish S-3 (3 units -> 9/9 total!)
  for (const id of SLICE_UNIT_IDS['S-2']) await executeUnit(id);
  await closeSliceAndRefineNext('S-2', 'S-3', 2);
  for (const id of SLICE_UNIT_IDS['S-3']) await executeUnit(id);

  // 3f. Final 100% assessment -> close -> IDLE / completed
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, host.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-erp-10k',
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

  const finalAssess = parseJson(await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  const closeRes = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: '10,000-file 25-package Global Enterprise ERP monorepo verified across 3 slices / 9 units with crash recovery.',
      },
      execCtx,
    ),
  );
  assert.equal(closeRes.ok, true, `close failed: ${JSON.stringify(closeRes)}`);
  assert.equal(closeRes.state, 'IDLE');
  assert.equal(closeRes.outcome, 'completed');
  assert.equal(host.renderBrowserDock(execCtx.sessionId), null, 'Browser dock must hide after IDLE closeout');

  const runEvents = store.listEvents(runId);
  const chainCheck = verifyEventHashChain(runEvents);
  assert.equal(chainCheck.ok, true, `Hash chain broken at index ${chainCheck.brokenAtIndex}`);
  assert.ok(runEvents.length >= 45, `Expected >= 45 unbroken hash-chain events, got ${runEvents.length}`);

  const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `T3 Multi-slice : 3 slices (S-1..S-3) | 9/9 task units done | 9/9 real node --test oracles proven | multi-line T3 guard=CAUGHT -> fixed | state=${closeRes.state}/${closeRes.outcome}`,
  );
  console.log(
    `Prewarmer 10k  : ${prewarmMs.toFixed(1)}ms | bytes=${prewarmPack.totalBytes}/${PREWARM_PACK_MAX_BYTES} | coChange=${prewarmPack.coChangeHints.length} | notes=${prewarmPack.relevantNotes.length} | pointers=${prewarmPack.curiaActivePointers.length} | catalog=${reuseCatalogSnapshots.map((s) => `${s.slice}=${s.bytes}B`).join('->')}`,
  );
  console.log(
    `Crash recovery : ${crashMs.toFixed(1)}ms | ref=${recoveryPlan.crashRef} | lockCleared=1 | restored=erp/mod-12/src/unit.mjs | wipPreserved=notes/erp-human-wip.txt | HEAD=UNTOUCHED | briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B`,
  );
  console.log(
    `Event chain    : run=${runId} | events=${runEvents.length} (>= 45) | hashChain=VALID | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested erp/mod-25/src/ Subdir
  // ==========================================================================
  stage(4, 'Compiled CLI From Deep Nested erp/mod-25/src/ Subdir + Curia Strict + Zero Pollution Audit');

  const deepSubdir = join(repoRoot, 'erp/mod-25/src');
  assert.ok(existsSync(deepSubdir), `Missing deep nested subdir: ${deepSubdir}`);
  const cliEnv = { ...process.env, DSH_HOME: dshHome };

  // 4a. Compiled CLI `berrycode check` from deep nested subdir with hook forbidding node:sqlite!
  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
  const tCliCheck = performance.now();
  const cliCheck = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', forbidSqliteHook, CLI_BUNDLE, 'check'],
    { cwd: deepSubdir, env: cliEnv, encoding: 'utf8', timeout: 45_000 },
  );
  const cliCheckMs = performance.now() - tCliCheck;
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));
  assert.ok(cliCheck.stdout.includes('arch-manifest'));

  // 4b. Compiled CLI `berrycode status` from deep nested subdir
  const cliStatus = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'status'], {
    cwd: deepSubdir,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

  // 4c. Copy real .agents/tools/check-docs.mjs & run `berrycode export --json --curia` from deep nested subdir
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'export', '--json', '--curia'], {
    cwd: deepSubdir,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(cliExport.status, 0, `CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
  assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath) && exportMeta.curiaReportPath.startsWith(join(repoRoot, '.agents')));
  assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath) && exportMeta.curiaNotePath.startsWith(join(repoRoot, '.agents')));
  assert.equal(existsSync(join(deepSubdir, '.agents')), false, 'Export must anchor .agents to repoRoot, not deep subdir');

  const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedRun.run.runId, runId);
  assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 9);
  assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 9);
  assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

  // 4d. Run real .agents/tools/check-docs.mjs --strict (0 warnings!)
  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // 4e. Zero repo pollution & untouched HEAD audit
  const sqliteInsideRepo = listSqliteFiles(repoRoot);
  assert.deepEqual(sqliteInsideRepo, [], `Zero SQLite files allowed inside repoRoot, found: ${sqliteInsideRepo.join(', ')}`);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must still match initial commit');

  console.log(`CLI check      : cwd=erp/mod-25/src | exit=0 | zero node:sqlite | ${cliCheckMs.toFixed(1)}ms | ${cliCheck.stdout.trim().split('\n')[0]}`);
  console.log(`CLI status     : cwd=erp/mod-25/src | exit=0 | ${cliStatus.stdout.trim()}`);
  console.log(
    `CLI export     : cwd=erp/mod-25/src | exit=0 | eventChainValid=true | events=${exportedRun.events.length} (>= 45) | 9/9 units & oracles | curia=repoRoot/.agents`,
  );
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(`Integrity audit: sqliteInRepo=0 | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=${exposedBugs.length}`);
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 25 pkgs/10000 files/250000 layer-pairs | O(dirty)=${medianDirtyMs.toFixed(1)}ms | 10k tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | archFull=${archFullMs.toFixed(1)}ms | crash=${crashMs.toFixed(1)}ms | 9 units/3 slices | zero repo pollution | proves=10k-file ERP monorepo keeps tsc and arch gates`,
  );
} finally {
  try {
    host?.disposeAsRemoval();
  } catch {
    /* ignore */
  }
  if (lastHostMod) {
    const map = globalThis[lastHostMod.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(lastHostMod.name);
    bucket?.state?.disposeAllStores();
    map?.delete(lastHostMod.name);
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
