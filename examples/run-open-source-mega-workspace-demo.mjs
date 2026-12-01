#!/usr/bin/env node
/**
 * Large-Project Demo #24: 5,000-File 20-Package Mega Open-Source Monorepo
 * (20 Separate `tsconfig.json`s + 2 Real `160000` Git Submodules + 60 Commits +
 * Parallel `tsc` Across 8 Dirty Packages + `tscRepoDigest` 5,000-File Scale Benchmark +
 * 20-Unit 4-Slice UltraCode + Deep Subdir Compiled CLI).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with isolated temp Git repo + 2 local submodule repos +
 * external `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-open-source-mega-workspace-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

const PACKAGE_COUNT = 20;
const FILES_PER_PACKAGE = 250; // 20 x 250 = 5,000 tracked package files
const TARGET_COMMIT_COUNT = 60; // 58 fast-import commits + 2 submodule add commits
const REUSE_CATALOG_MAX_BYTES = 1200;
const PREWARM_PACK_MAX_BYTES = 2200;

const tStart = performance.now();
const hr = () => console.log('─'.repeat(78));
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
  if (!existsSync(HOST_BUNDLE) || !existsSync(CLIENT_BUNDLE)) {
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
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace TypeScript compiler: ${TSC_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo24=${tag}-${++importSeq}-${Date.now()}`);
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
    timeout: 30_000,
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
// 20-Package Mega Open-Source Monorepo Architecture & 20-Unit / 4-Slice Specs
// ============================================================================

const WORKSPACE_PACKAGES = Array.from({ length: PACKAGE_COUNT }, (_, idx) => `pkg-${String(idx + 1).padStart(2, '0')}`);
const DIRTY_TSC_PACKAGES = ['pkg-01', 'pkg-04', 'pkg-08', 'pkg-11', 'pkg-15', 'pkg-17', 'pkg-19', 'pkg-20'];

function buildArchManifestYaml() {
  const lines = ['# 20-Package Mega Open-Source Monorepo Architecture Manifest', 'layers:'];
  for (let i = 0; i < WORKSPACE_PACKAGES.length; i += 1) {
    const pkg = WORKSPACE_PACKAGES[i];
    const forbidden = WORKSPACE_PACKAGES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${pkg}`);
    lines.push(`    globs: ["packages/${pkg}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeWorkspaceDigest: packages/pkg-20/src/unit.mjs');
  lines.push('public_api:');
  lines.push('  packages/pkg-20/src/unit.mjs: [computeWorkspaceDigest]');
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

function makePkgIndexTs(pkgNum, pkgName, extraComment = '') {
  const id = String(pkgNum).padStart(2, '0');
  return [
    extraComment ? `// ${extraComment}` : `// Entry point for @mega-oss/${pkgName}`,
    `export interface Pkg${id}Config {`,
    '  readonly layer: number;',
    '  readonly packageName: string;',
    '  readonly weight: number;',
    '}',
    '',
    `export const PKG_${id}_LAYER = ${pkgNum};`,
    '',
    `export function createPkg${id}Config(weight: number): Pkg${id}Config {`,
    `  return { layer: ${pkgNum}, packageName: '${pkgName}', weight };`,
    '}',
    '',
    `export function scorePkg${id}(config: Pkg${id}Config, factor: number): number {`,
    '  return config.layer * factor + config.weight;',
    '}',
    '',
  ].join('\n');
}

function makePkg20BrokenIndexTs() {
  return [
    '// Deliberate TS2322 type regression in packages/pkg-20/src/index.ts (#20 alphabetically)',
    'export interface Pkg20Config {',
    '  readonly layer: number;',
    '  readonly packageName: string;',
    '  readonly weight: number;',
    '}',
    '',
    'export const PKG_20_LAYER = 20;',
    '',
    'export function createPkg20Config(weight: number): Pkg20Config {',
    "  const invalidLayer: number = 'layer-twenty-mismatch';",
    "  return { layer: invalidLayer, packageName: 'pkg-20', weight };",
    '}',
    '',
    'export function scorePkg20(config: Pkg20Config, factor: number): number {',
    '  return config.layer * factor + config.weight;',
    '}',
    '',
  ].join('\n');
}

function buildUnitSpecs() {
  const specs = {};
  const sliceUnitIds = { 'S-1': [], 'S-2': [], 'S-3': [], 'S-4': [] };

  for (let i = 0; i < WORKSPACE_PACKAGES.length; i += 1) {
    const pkgNum = i + 1;
    const idStr = String(pkgNum).padStart(2, '0');
    const pkg = WORKSPACE_PACKAGES[i];
    const sliceNum = Math.floor(i / 5) + 1;
    const seqInSlice = (i % 5) + 1;
    const sliceId = `S-${sliceNum}`;
    const unitId = `u-s${sliceNum}-0${seqInSlice}`;
    const reqId = `REQ-S${sliceNum}-0${seqInSlice}`;
    const oracleId = `orc-s${sliceNum}-0${seqInSlice}`;
    const srcPath = `packages/${pkg}/src/unit.mjs`;
    const testPath = `packages/${pkg}/tests/unit.test.mjs`;
    const fnName = pkgNum === 20 ? 'computeWorkspaceDigest' : `transformPkg${idStr}`;

    sliceUnitIds[sliceId].push(unitId);

    if (pkgNum === 1) {
      specs[unitId] = {
        unitId,
        sliceId,
        seq: seqInSlice,
        reqId,
        oracleId,
        pkg,
        pkgNum,
        srcPath,
        testPath,
        fnName,
        title: `Implement normalized token pipeline in ${pkg}`,
        statement: `${fnName} must normalize workspace tokens in ${srcPath}`,
        stub: `export function ${fnName}() { return ''; }\n`,
        impl: [
          `export function ${fnName}(input) {`,
          "  const cleaned = String(input ?? '').trim().toLowerCase().replace(/[\\s_]+/g, '-');",
          "  if (!cleaned) throw new RangeError('token cannot be empty');",
          '  return `pkg-01:${cleaned}`;',
          '}',
          '',
        ].join('\n'),
        test: [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          `import { ${fnName} } from '../src/unit.mjs';`,
          '',
          `test('${pkg} ${fnName} normalizes workspace tokens', () => {`,
          `  assert.equal(${fnName}('  Mega_Core 01 '), 'pkg-01:mega-core-01');`,
          `  assert.throws(() => ${fnName}('   '), RangeError);`,
          '});',
          '',
        ].join('\n'),
      };
    } else if (pkgNum === 20) {
      specs[unitId] = {
        unitId,
        sliceId,
        seq: seqInSlice,
        reqId,
        oracleId,
        pkg,
        pkgNum,
        srcPath,
        testPath,
        fnName,
        title: `Implement canonical workspace digest in ${pkg}`,
        statement: `computeWorkspaceDigest must hash normalized pkg-01 tokens in ${srcPath}`,
        stub: 'export function computeWorkspaceDigest() { return ""; }\n',
        impl: [
          "import { createHash } from 'node:crypto';",
          "import { transformPkg01 } from '../../pkg-01/src/unit.mjs';",
          '',
          'export function computeWorkspaceDigest(label, pkgCount) {',
          '  const normalized = transformPkg01(label);',
          '  if (!Number.isInteger(pkgCount) || pkgCount <= 0) {',
          "    throw new RangeError('pkgCount must be positive integer');",
          '  }',
          "  return createHash('sha256').update(`${normalized}:${pkgCount}`).digest('hex');",
          '}',
          '',
        ].join('\n'),
        test: [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { computeWorkspaceDigest } from '../src/unit.mjs';",
          '',
          "test('pkg-20 computeWorkspaceDigest produces deterministic SHA-256 over pkg-01 token', () => {",
          "  const d1 = computeWorkspaceDigest('Mega Workspace', 20);",
          "  const d2 = computeWorkspaceDigest('  mega_workspace ', 20);",
          '  assert.equal(d1, d2);',
          '  assert.match(d1, /^[0-9a-f]{64}$/);',
          "  assert.throws(() => computeWorkspaceDigest('ok', 0), RangeError);",
          '});',
          '',
        ].join('\n'),
      };
    } else {
      const usesPkg01 = pkgNum % 5 === 1; // pkg-06, pkg-11, pkg-16 import lawfully downward from pkg-01
      const implLines = usesPkg01
        ? [
            "import { transformPkg01 } from '../../pkg-01/src/unit.mjs';",
            '',
            `export function ${fnName}(label, value) {`,
            `  const base = transformPkg01(label);`,
            `  return { pkg: '${pkg}', token: base, score: Number(value) + ${pkgNum} };`,
            '}',
            '',
          ]
        : [
            `export function ${fnName}(label, value) {`,
            `  const tag = String(label ?? '').trim();`,
            `  if (!tag) throw new RangeError('label required');`,
            `  return { pkg: '${pkg}', tag, score: Number(value) * 2 + ${pkgNum} };`,
            '}',
            '',
          ];
      const testLines = usesPkg01
        ? [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            `import { ${fnName} } from '../src/unit.mjs';`,
            '',
            `test('${pkg} ${fnName} composes lawfully with pkg-01', () => {`,
            `  const res = ${fnName}('Slice ${sliceNum}', 100);`,
            `  assert.equal(res.pkg, '${pkg}');`,
            `  assert.equal(res.token, 'pkg-01:slice-${sliceNum}');`,
            `  assert.equal(res.score, ${100 + pkgNum});`,
            '});',
            '',
          ]
        : [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            `import { ${fnName} } from '../src/unit.mjs';`,
            '',
            `test('${pkg} ${fnName} computes deterministic layer score', () => {`,
            `  const res = ${fnName}('unit-${idStr}', 25);`,
            `  assert.equal(res.pkg, '${pkg}');`,
            `  assert.equal(res.tag, 'unit-${idStr}');`,
            `  assert.equal(res.score, ${50 + pkgNum});`,
            `  assert.throws(() => ${fnName}('  ', 1), RangeError);`,
            '});',
            '',
          ];
      specs[unitId] = {
        unitId,
        sliceId,
        seq: seqInSlice,
        reqId,
        oracleId,
        pkg,
        pkgNum,
        srcPath,
        testPath,
        fnName,
        title: `Implement layer ${idStr} transform in ${pkg}`,
        statement: `${fnName} must return deterministic layer ${idStr} output in ${srcPath}`,
        stub: `export function ${fnName}() { return null; }\n`,
        impl: implLines.join('\n'),
        test: testLines.join('\n'),
      };
    }
  }

  return { specs, sliceUnitIds };
}

const { specs: UNIT_SPECS, sliceUnitIds: SLICE_UNIT_IDS } = buildUnitSpecs();

// ============================================================================
// Sandbox Builder (5,000 Tracked Package Files + 2 Submodules + 60 Commits)
// ============================================================================

function createFastImportStream(initialFiles, historyCommitCount) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_720_000_000;
  const initMsg = Buffer.from('chore: seed 5,000-file 20-package mega open-source monorepo baseline\n', 'utf8');

  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Mega OSS Release <release@mega-oss.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Mega OSS Release <release@mega-oss.local> ${baseEpoch} +0000\n`);
  pushStr(`data ${initMsg.length}\n`);
  chunks.push(initMsg);

  for (const [relPath, content] of initialFiles) {
    const buf = Buffer.from(content, 'utf8');
    pushStr(`M 100644 inline ${relPath}\ndata ${buf.length}\n`);
    chunks.push(buf);
    pushStr('\n');
  }
  pushStr('\n');

  // Generate 57 additional real commits (marks :2..:58) including repeated co-changes
  // across pkg-01, pkg-02, and pkg-20 so ContextPrewarmerEngine gets rich coChangeHints!
  for (let c = 2; c <= historyCommitCount; c += 1) {
    const epoch = baseEpoch + c * 600;
    const pkgIdx = (c % PACKAGE_COUNT) + 1;
    const pkgName = `pkg-${String(pkgIdx).padStart(2, '0')}`;
    const msg = Buffer.from(`chore(${pkgName}): workspace history commit #${c}\n`, 'utf8');
    pushStr(`commit refs/heads/main\nmark :${c}\n`);
    pushStr(`author Mega OSS Bot <bot@mega-oss.local> ${epoch} +0000\n`);
    pushStr(`committer Mega OSS Bot <bot@mega-oss.local> ${epoch} +0000\n`);
    pushStr(`data ${msg.length}\n`);
    chunks.push(msg);
    pushStr(`from :${c - 1}\n`);

    const modContent = Buffer.from(makePkgIndexTs(pkgIdx, pkgName, `history rev #${c}`), 'utf8');
    pushStr(`M 100644 inline packages/${pkgName}/src/index.ts\ndata ${modContent.length}\n`);
    chunks.push(modContent);
    pushStr('\n');

    // Co-change pkg-01, pkg-02, and pkg-20 together on every 5th commit for realistic co-change signals
    if (c % 5 === 0) {
      for (const coNum of [1, 2, 20]) {
        const coPkg = `pkg-${String(coNum).padStart(2, '0')}`;
        const coBody = Buffer.from(makePkgIndexTs(coNum, coPkg, `co-change sync #${c}`), 'utf8');
        pushStr(`M 100644 inline packages/${coPkg}/src/index.ts\ndata ${coBody.length}\n`);
        chunks.push(coBody);
        pushStr('\n');
      }
    }
    pushStr('\n');
  }

  pushStr('done\n');
  return Buffer.concat(chunks);
}

function createSubmoduleOrigin(dir, name, version) {
  mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', `${name} Maintainer`]);
  gitSync(dir, ['config', 'user.email', `${name}@mega-oss.local`]);
  const specContent = [
    `export const SPEC_NAME = '${name}';`,
    `export const SPEC_VERSION = '${version}';`,
    `export const SPEC_DIGEST = '${createHash('sha256').update(`${name}@${version}`).digest('hex').slice(0, 16)}';`,
    '',
  ].join('\n');
  writeFileSync(join(dir, 'spec.mjs'), specContent, 'utf8');
  writeFileSync(join(dir, 'README.md'), `# ${name} (${version})\n\nImmutable 160000 Git submodule fixture.\n`, 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', `chore: release ${name} v${version}`]);
  const commitSha = gitSync(dir, ['rev-parse', 'HEAD']);
  return { commitSha, specContent };
}

function createMegaWorkspaceSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-mega-workspace-demo-')));
  try {
    const specAOrigin = join(root, 'spec-a-origin');
    const specBOrigin = join(root, 'spec-b-origin');
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    // 1. Build TWO real local upstream Git repos for 160000 submodules
    const specA = createSubmoduleOrigin(specAOrigin, 'vendor-spec-a', '3.1.0');
    const specB = createSubmoduleOrigin(specBOrigin, 'vendor-spec-b', '4.2.0');

    // 2. Assemble root files + EXACTLY 20 packages x 250 tracked files = 5,000 package files
    const seededFiles = [];
    seededFiles.push([
      '.gitignore',
      ['node_modules/', 'dist/', 'packages/*/dist/', '.env.local', ''].join('\n'),
    ]);
    seededFiles.push([
      'package.json',
      `${JSON.stringify(
        {
          name: 'mega-open-source-monorepo',
          private: true,
          type: 'module',
          workspaces: ['packages/*'],
        },
        null,
        2,
      )}\n`,
    ]);
    seededFiles.push([
      'README.md',
      '# Mega Open-Source Monorepo\n\n20 workspace packages x 250 files = 5,000 tracked package files, 20 separate `tsconfig.json`s (no root `tsconfig.json`), and 2 real `160000` Git submodules (`vendor/spec-a`, `vendor/spec-b`).\n',
    ]);
    seededFiles.push([
      'docs/WORKSPACE_ARCH.md',
      [
        '# Mega Open-Source Monorepo Architecture',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-11-30',
        'Version: 1.0.0',
        '',
        'Twenty-package unidirectional workspace (`pkg-01` through `pkg-20`) with per-package TypeScript project configs and two immutable `160000` vendor specification submodules.',
        '',
      ].join('\n'),
    ]);
    seededFiles.push(['.berrycode/arch-manifest.yaml', buildArchManifestYaml()]);
    seededFiles.push([
      '.berrycode/specs/mega-workspace-contract.md',
      [
        '# Mega Workspace Cross-Package Contract',
        '',
        '- Lower layers (`pkg-01..pkg-19`) must never import from higher layers.',
        '- `computeWorkspaceDigest` is canonically owned by `packages/pkg-20/src/unit.mjs`.',
        '- Vendor submodules (`vendor/spec-a`, `vendor/spec-b`) are immutable `160000` gitlinks.',
        '',
      ].join('\n'),
    ]);

    const unitByPkg = new Map(Object.values(UNIT_SPECS).map((u) => [u.pkg, u]));
    const sharedTsconfig = makePackageTsconfig();

    for (let p = 0; p < WORKSPACE_PACKAGES.length; p += 1) {
      const pkgNum = p + 1;
      const idStr = String(pkgNum).padStart(2, '0');
      const pkg = WORKSPACE_PACKAGES[p];
      const unitSpec = unitByPkg.get(pkg);
      assert.ok(unitSpec, `Missing unit spec for ${pkg}`);

      const pkgEntries = [
        [
          `packages/${pkg}/package.json`,
          `${JSON.stringify({ name: `@mega-oss/${pkg}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
        ],
        [`packages/${pkg}/tsconfig.json`, sharedTsconfig],
        [`packages/${pkg}/src/index.ts`, makePkgIndexTs(pkgNum, pkg)],
        [unitSpec.srcPath, unitSpec.stub],
        [unitSpec.testPath, unitSpec.test],
      ];

      const neededMods = FILES_PER_PACKAGE - pkgEntries.length; // 245 real .ts files per package
      assert.equal(neededMods, 245);
      for (let m = 1; m <= neededMods; m += 1) {
        const modStr = String(m).padStart(3, '0');
        pkgEntries.push([
          `packages/${pkg}/src/modules/mod-${modStr}.ts`,
          [
            `export const PKG_${idStr}_MOD_${modStr}_LAYER = ${pkgNum};`,
            `export function evalPkg${idStr}Mod${modStr}(value: number): number {`,
            `  return value + ${pkgNum * 1000 + m};`,
            '}',
            '',
          ].join('\n'),
        ]);
      }

      assert.equal(pkgEntries.length, FILES_PER_PACKAGE, `Expected ${FILES_PER_PACKAGE} files in ${pkg}`);
      for (const entry of pkgEntries) seededFiles.push(entry);
    }

    // 3. Seed 5,000+ files + 58 commits via git fast-import in a single stream
    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Mega OSS Release']);
    gitSync(repoRoot, ['config', 'user.email', 'release@mega-oss.local']);
    const stream = createFastImportStream(seededFiles, TARGET_COMMIT_COUNT - 2);
    const fi = spawnSync('git', ['fast-import', '--quiet'], {
      cwd: repoRoot,
      input: stream,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(fi.status, 0, `git fast-import failed: ${fi.stderr}`);
    gitSync(repoRoot, ['reset', '--hard', 'HEAD']);

    // 4. Add BOTH real 160000 Git submodules (commits #59 and #60)
    gitSync(repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', specAOrigin, 'vendor/spec-a']);
    gitSync(repoRoot, ['commit', '-m', 'chore: add 160000 git submodule vendor/spec-a']);
    gitSync(repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', specBOrigin, 'vendor/spec-b']);
    gitSync(repoRoot, ['commit', '-m', 'chore: add 160000 git submodule vendor/spec-b']);

    // 5. Wire ignored node_modules/.bin/tsc symlink to workspace TypeScript compiler
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      repoRoot,
      specAOrigin,
      specBOrigin,
      dshHome,
      specA,
      specB,
      seedMs,
    };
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

ensureBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  ContextPrewarmerEngine,
  GitWorkspaceEngine,
  detectNativeAnalyzers,
  resolveSafePath,
  runArchFitnessCheck,
  runNativeAnalyzers,
  verifyGitControlPlane,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

let sandbox = null;
let host = null;
let lastHostMod = null;
const exposedBugs = [];

try {
  sandbox = createMegaWorkspaceSandbox();
  const { repoRoot, specAOrigin, specBOrigin, dshHome, specA, specB, seedMs } = sandbox;

  console.log('Large-Project Demo #24: 5,000-File 20-Package Mega Open-Source Monorepo');
  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`Submodule A    : ${specAOrigin}`);
  console.log(`Submodule B    : ${specBOrigin}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 5,000-File + 2-Submodule Scale Benchmark
  // ==========================================================================
  stage(1, '5,000-File + 2-Submodule Scale Benchmark & Wave 75 W74-3/W74-4 Submodule Rollback');

  const trackedPkgFiles = gitSync(repoRoot, ['ls-files', 'packages']).split('\n').filter(Boolean);
  assert.equal(trackedPkgFiles.length, 5000, `Expected 5,000 tracked package files, got ${trackedPkgFiles.length}`);
  const trackedTotal = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean).length;
  const commitCount = Number(gitSync(repoRoot, ['rev-list', '--count', 'HEAD']));
  assert.equal(commitCount, TARGET_COMMIT_COUNT, `Expected ${TARGET_COMMIT_COUNT} commits, got ${commitCount}`);
  assert.equal(existsSync(join(repoRoot, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
  const pkgTsconfigs = WORKSPACE_PACKAGES.filter((p) => existsSync(join(repoRoot, `packages/${p}/tsconfig.json`)));
  assert.equal(pkgTsconfigs.length, 20, `Expected 20 separate package tsconfig.json files, got ${pkgTsconfigs.length}`);

  const lsTreeSubA = gitSync(repoRoot, ['ls-tree', 'HEAD', 'vendor/spec-a']);
  const lsTreeSubB = gitSync(repoRoot, ['ls-tree', 'HEAD', 'vendor/spec-b']);
  assert.equal(lsTreeSubA, `160000 commit ${specA.commitSha}\tvendor/spec-a`);
  assert.equal(lsTreeSubB, `160000 commit ${specB.commitSha}\tvendor/spec-b`);
  assert.equal(readFileSync(join(repoRoot, 'vendor/spec-a/spec.mjs'), 'utf8'), specA.specContent);
  assert.equal(readFileSync(join(repoRoot, 'vendor/spec-b/spec.mjs'), 'utf8'), specB.specContent);

  // 1a. verifyGitControlPlane + resolveSafePath on BOTH 160000 submodules
  const tCp = performance.now();
  const cpCheck = await verifyGitControlPlane(repoRoot);
  const cpMs = performance.now() - tCp;
  assert.equal(cpCheck.ok, true, `verifyGitControlPlane failed: ${cpCheck.detail}`);
  assert.match(cpCheck.digest, /^[0-9a-f]{64}$/);

  const safeA = resolveSafePath(repoRoot, 'vendor/spec-a/spec.mjs');
  const safeB = resolveSafePath(repoRoot, 'vendor/spec-b/spec.mjs');
  const safePkg20 = resolveSafePath(repoRoot, 'packages/pkg-20/src/index.ts');
  assert.equal(safeA.insideRepo && safeA.nestedSubmodule, true, 'vendor/spec-a must resolve as nestedSubmodule');
  assert.equal(safeB.insideRepo && safeB.nestedSubmodule, true, 'vendor/spec-b must resolve as nestedSubmodule');
  assert.equal(safePkg20.insideRepo && !safePkg20.nestedSubmodule, true, 'packages/pkg-20/src/index.ts must be normal repo file');

  // 1b. O(dirty) capture + reconcile benchmark across 5,000 tracked files + 2 submodules (< 600ms)
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'packages/pkg-01/src/modules/mod-001.ts';
  const benchOrig = readFileSync(join(repoRoot, benchRel), 'utf8');
  const runDirtyCycle = async (tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['packages/pkg-01/tests/unit.test.mjs']);
    writeFileSync(join(repoRoot, benchRel), `${benchOrig}// bench:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['packages/pkg-01/src/**'],
      lockedPaths: ['packages/pkg-01/tests/unit.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected benchmark cycle ok, got: ${rec.detail}`);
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
  assert.ok(medianDirtyMs < perfBudget(600), `Expected O(dirty) median < 600ms on 5,000 files, got ${medianDirtyMs.toFixed(1)}ms`);

  // 1c. Wave 75 W74-3/W74-4 submodule deletion rollback on vendor/spec-b!
  const tRbB = performance.now();
  const snapDelB = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
  rmSync(join(repoRoot, 'vendor/spec-b'), { recursive: true, force: true });
  assert.equal(existsSync(join(repoRoot, 'vendor/spec-b')), false, 'Expected vendor/spec-b to be deleted before reconcile');
  const recDelB = await gitEngine.reconcilePostDispatch({
    repoRoot,
    snapshot: snapDelB,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['packages/**'],
    lockedPaths: [],
  });
  const rbBMs = performance.now() - tRbB;
  assert.equal(recDelB.ok, false, 'Deleting vendor/spec-b must be blocked by reconcilePostDispatch');
  assert.equal(recDelB.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recDelB.rolledBackPaths.includes('vendor/spec-b'), `Expected vendor/spec-b in rolledBackPaths: ${JSON.stringify(recDelB.rolledBackPaths)}`);
  assert.ok(existsSync(join(repoRoot, 'vendor/spec-b/.git')), 'vendor/spec-b/.git must be restored in-place');
  assert.equal(lstatSync(join(repoRoot, 'vendor/spec-b/.git')).isFile(), true, 'vendor/spec-b/.git must be gitdir pointer file');
  assert.equal(readFileSync(join(repoRoot, 'vendor/spec-b/spec.mjs'), 'utf8'), specB.specContent, 'vendor/spec-b/spec.mjs must be byte-exact');
  assert.equal(gitSync(join(repoRoot, 'vendor/spec-b'), ['status', '--porcelain']), '', 'vendor/spec-b must be clean after rollback');

  // Also test out-of-band tamper on vendor/spec-a (modify tracked file + drop untracked file)
  const snapTamperA = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
  writeFileSync(join(repoRoot, 'vendor/spec-a/spec.mjs'), 'export const SPEC_VERSION = "tampered";\n', 'utf8');
  writeFileSync(join(repoRoot, 'vendor/spec-a/injected.mjs'), 'export const evil = 1;\n', 'utf8');
  const recTamperA = await gitEngine.reconcilePostDispatch({
    repoRoot,
    snapshot: snapTamperA,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['packages/**', 'vendor/**'],
    lockedPaths: [],
  });
  assert.equal(recTamperA.ok, false);
  assert.ok(String(recTamperA.detail).includes('R2_NESTED_SUBMODULE'));
  assert.ok(recTamperA.rolledBackPaths.includes('vendor/spec-a'));
  assert.equal(readFileSync(join(repoRoot, 'vendor/spec-a/spec.mjs'), 'utf8'), specA.specContent);
  assert.equal(existsSync(join(repoRoot, 'vendor/spec-a/injected.mjs')), false);

  console.log(
    `Scale verified : 20 packages x 250 = ${trackedPkgFiles.length} package files (${trackedTotal} tracked) | tsconfigs=${pkgTsconfigs.length} (no root) | commits=${commitCount} | seed=${(seedMs).toFixed(1)}ms`,
  );
  console.log(
    `Submodules x2  : vendor/spec-a (${specA.commitSha.slice(0, 12)}) & vendor/spec-b (${specB.commitSha.slice(0, 12)}) | verifyGitControlPlane=PASS (${cpMs.toFixed(1)}ms)`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 600ms across 5 cycles on 5,000 files)`,
  );
  console.log(
    `W74-3/W74-4 RB : rm -rf vendor/spec-b -> ROLLED_BACK in-place (${rbBMs.toFixed(1)}ms) | .git+spec.mjs=RESTORED | vendor/spec-a tamper=ROLLED_BACK`,
  );

  // ==========================================================================
  // Stage 2 — Uncapped Per-Package `tsc` Across 8 Dirty Packages + `tscRepoDigest` 5,000-File Benchmark
  // ==========================================================================
  stage(2, 'Uncapped Per-Package tsc Across 8 Dirty Packages (incl. pkg-15 & pkg-20) + tscRepoDigest 5,000-File Benchmark');

  const dirtyTsPaths = DIRTY_TSC_PACKAGES.map((pkg) => `packages/${pkg}/src/index.ts`);
  const origIndexContents = new Map();
  for (const rel of dirtyTsPaths) {
    origIndexContents.set(rel, readFileSync(join(repoRoot, rel), 'utf8'));
  }

  // 2a. Verify detectNativeAnalyzers returns ALL 8 uncapped per-package tsc specs
  const detectedSpecs = detectNativeAnalyzers(repoRoot, dirtyTsPaths);
  const detectedTscSpecs = detectedSpecs.filter((s) => s.name === 'tsc');
  assert.equal(detectedTscSpecs.length, 8, `Expected 8 uncapped tsc specs, got ${detectedTscSpecs.length}`);
  const detectedCfgs = detectedTscSpecs.map((s) => s.args[1]);
  assert.ok(detectedCfgs.includes('packages/pkg-15/tsconfig.json'), 'Expected pkg-15 tsconfig in uncapped specs');
  assert.ok(detectedCfgs.includes('packages/pkg-20/tsconfig.json'), 'Expected pkg-20 tsconfig in uncapped specs');

  // 2b. Dirty all 8 packages with a real TS2322 error in packages/pkg-20/src/index.ts (#20 alphabetically!)
  for (const pkg of DIRTY_TSC_PACKAGES) {
    const rel = `packages/${pkg}/src/index.ts`;
    if (pkg === 'pkg-20') {
      writeFileSync(join(repoRoot, rel), makePkg20BrokenIndexTs(), 'utf8');
    } else {
      writeFileSync(join(repoRoot, rel), `${origIndexContents.get(rel)}// dirty-stage2:${pkg}\n`, 'utf8');
    }
  }

  const tFail = performance.now();
  const failReport = await runNativeAnalyzers(repoRoot, dirtyTsPaths);
  const failMs = performance.now() - tFail;
  assert.equal(failReport.ok, false, 'Expected runNativeAnalyzers to fail on TS2322 in pkg-20');
  assert.ok(failReport.analyzersRun.includes('tsc'), `Expected tsc in analyzersRun: ${JSON.stringify(failReport.analyzersRun)}`);
  const ts2322Finding = failReport.findings.find(
    (f) => f.analyzer === 'tsc' && f.path === 'packages/pkg-20/src/index.ts' && f.message.includes('TS2322'),
  );
  assert.ok(
    ts2322Finding,
    `Expected TS2322 finding in packages/pkg-20/src/index.ts, got: ${JSON.stringify(failReport.findings)}`,
  );

  // 2c. Fix packages/pkg-20/src/index.ts -> verify clean parallel pass across all 8 dirty packages
  writeFileSync(join(repoRoot, 'packages/pkg-20/src/index.ts'), `${origIndexContents.get('packages/pkg-20/src/index.ts')}// fixed-stage2:pkg-20\n`, 'utf8');

  const tCold = performance.now();
  const coldReport = await runNativeAnalyzers(repoRoot, dirtyTsPaths);
  const coldMs = performance.now() - tCold;
  assert.equal(coldReport.ok, true, `Expected clean pass after fixing pkg-20, got: ${JSON.stringify(coldReport.findings)}`);
  assert.equal(coldReport.findings.length, 0);

  // 2d. Cached re-run on identical 5,000-file state -> measures tscRepoDigest(5,000 files) + cache speedup!
  const tCached = performance.now();
  const cachedReport = await runNativeAnalyzers(repoRoot, dirtyTsPaths);
  const cachedMs = performance.now() - tCached;
  assert.equal(cachedReport.ok, true, `Expected cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
  assert.equal(cachedReport.findings.length, 0);
  const speedup = coldMs / Math.max(cachedMs, 0.1);
  assert.ok(cachedMs < coldMs, `Expected cached re-run (${cachedMs.toFixed(1)}ms) faster than cold (${coldMs.toFixed(1)}ms)`);

  // 2e. Benchmark arch-fitness at 5,000 files (incremental 8-file vs full-repo 5,000-file scan)
  //     and probe clean-repo allMode detectNativeAnalyzers(repoRoot, []) with 20 package tsconfigs & no root tsconfig.json
  const tArchInc = performance.now();
  const archIncFindings = runArchFitnessCheck(repoRoot, dirtyTsPaths);
  const archIncMs = performance.now() - tArchInc;
  assert.equal(archIncFindings.length, 0, `Unexpected incremental arch findings: ${JSON.stringify(archIncFindings)}`);

  const tArchFull = performance.now();
  const archFullFindings = runArchFitnessCheck(repoRoot, []);
  const archFullMs = performance.now() - tArchFull;
  assert.equal(archFullFindings.length, 0, `Unexpected full-repo arch findings: ${JSON.stringify(archFullFindings)}`);

  const allModeTscSpecs = detectNativeAnalyzers(repoRoot, []).filter((s) => s.name === 'tsc');

  if (cachedMs > machineBudget(250)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/native-analyzers.ts:84-95 tscRepoDigest(realRoot) synchronously walks and readFileSync()+SHA-256 hashes all 5,000+ JS/TS/JSON files on every runNativeAnalyzers() call: cached re-run (0 tsc processes) took ${cachedMs.toFixed(1)}ms vs cold ${coldMs.toFixed(1)}ms (${speedup.toFixed(2)}x speedup), blocking the event loop on every verification turn.`,
    );
  }
  if (archFullMs > machineBudget(250)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/arch-fitness.ts:126-158 runArchFitnessCheck(repoRoot, []) full-repo scan on 5,000 files x 20 layers took ${archFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental on 8 files) due to per-file realpathSync()+stripComments()+unmemoized globMatches() across 100,000 layer checks.`,
    );
  }
  if (allModeTscSpecs.length === 0) {
    exposedBugs.push(
      '[BUG] packages/engines/src/native-analyzers.ts:114 detectNativeAnalyzers(repoRoot, []) returns 0 tsc specs in allMode (empty changedPaths) on a 20-package monorepo with 20 separate packages/*/tsconfig.json files and no root tsconfig.json, because findNearestTsconfigs(repoRoot, []) only inspects changedPaths.',
    );
  }

  // Restore clean Stage 2 files before Stage 3
  for (const [rel, orig] of origIndexContents.entries()) {
    writeFileSync(join(repoRoot, rel), orig, 'utf8');
  }

  console.log(
    `Uncapped tsc   : detected=${detectedTscSpecs.length}/8 dirty pkgs [${DIRTY_TSC_PACKAGES.join(', ')}] | caught TS2322 in packages/pkg-20/src/index.ts (${failMs.toFixed(1)}ms) | allModeTsc=${allModeTscSpecs.length}`,
  );
  console.log(
    `5k tscRepoDigest: cold=${coldMs.toFixed(1)}ms (8x tsc 4-way parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, 5,000-file digest) | speedup=${speedup.toFixed(2)}x`,
  );
  console.log(
    `Arch-fitness 5k: incremental(8 files)=${archIncMs.toFixed(1)}ms | full-repo(5,000 files x 20 layers)=${archFullMs.toFixed(1)}ms | findings=0`,
  );

  // ==========================================================================
  // Stage 3 — 20-Unit / 4-Slice UltraCode Marathon + 20-Package `arch-manifest.yaml` Guard
  // ==========================================================================
  stage(3, '20-Unit / 4-Slice UltraCode Marathon + 20-Package arch-manifest.yaml Guard + L1 Catalog & 4-Way Prewarm');

  const hostMod = await importBuiltHost('v1');
  lastHostMod = hostMod;
  const clientMod = loadBuiltClient();
  host = createCordisHostHarness();
  await host.mountBuiltHost(hostMod, { dshHome });
  host.mountBuiltClient(clientMod);

  const agent = { id: 'agent-mega-oss', sessionId: 'sess-mega-oss', parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
  host.registerAgent(agent);
  const execCtx = { sessionId: agent.sessionId, workspaceRoot: repoRoot, agent };

  // 3a. Start T3 UltraCode run
  const startRes = await host.runCommandHandler(
    'ultracode',
    'Deliver 20-package 5,000-file mega open-source monorepo across 4 slices --budget 2.00 --hours 4',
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

  // 3b. Preflight + Clarification + Lock 4-Slice Plan (S-1 concrete + S-2..S-4 sketches)
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, host.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-audit-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-audit-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-audit-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-mega-24',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '5,000-file 20-package mega open-source monorepo with 20 separate tsconfig.json files and 2 160000 submodules',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm unidirectional 20-package layering and canonical digest owner?' }],
        autoResolvedDecisions: [
          {
            topic: 'Unidirectional 20-package layers',
            decision: 'pkg-01 -> pkg-20 strict DAG enforced by .berrycode/arch-manifest.yaml',
            evidence: '.berrycode/arch-manifest.yaml:1',
          },
        ],
      }),
    };
  });
  const preflight = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx));
  assert.equal(preflight.ok, true, `preflight failed: ${JSON.stringify(preflight)}`);
  assert.equal(preflight.blockingQuestions.length, 1);

  host.emit('session/event', {
    type: 'ask_user/resolved',
    sessionId: execCtx.sessionId,
    payload: {
      answers: [
        {
          id: 'Q1',
          answer: 'Enforce strict pkg-01..pkg-20 DAG and keep computeWorkspaceDigest canonically in packages/pkg-20/src/unit.mjs',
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
            statement: 'Enforce strict pkg-01..pkg-20 DAG via .berrycode/arch-manifest.yaml and canonical digest in pkg-20',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(clarify.ok, true, `record_clarification failed: ${JSON.stringify(clarify)}`);
  assert.equal(clarify.ultracodeClarified, true);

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
            title: 'Slice 1: Core Foundation Packages (pkg-01..pkg-05)',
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
            allowedWriteGlobs: [`packages/${UNIT_SPECS[id].pkg}/src/**`],
          })),
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2 (Sketch): Protocol & Runtime Packages (pkg-06..pkg-10)',
            reqIds: SLICE_UNIT_IDS['S-2'].map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 3,
            isSketch: true,
            title: 'Slice 3 (Sketch): Tooling & Compiler Packages (pkg-11..pkg-15)',
            reqIds: SLICE_UNIT_IDS['S-3'].map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-4',
            kind: 'slice',
            seq: 4,
            isSketch: true,
            title: 'Slice 4 (Sketch): Distribution & Digest Packages (pkg-16..pkg-20)',
            reqIds: SLICE_UNIT_IDS['S-4'].map((id) => UNIT_SPECS[id].reqId),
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
        { action: 'submit_unit', unitId, summary: `Verified ${spec.pkg} (${spec.fnName})` },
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
          title: `Layer contract unit ${spec.pkg}`,
          summary: `Verified unit ${spec.fnName} in ${spec.srcPath} on 5,000-file mega workspace.`,
        },
        execCtx,
      ),
    );
    assert.equal(ruling.ok, true, `record_ruling ${unitId} failed: ${JSON.stringify(ruling)}`);
    reqEvidenceRef.set(spec.reqId, `${spec.srcPath}:1`);
    provenReqIds.push(spec.reqId);
    return submit;
  };

  // 3c. Catch illegal upward import from pkg-01 -> pkg-20 via 20-package arch-manifest.yaml guard!
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-01' }, execCtx)).ok, true);
  const illegalUpwardSrc = [
    "import { computeWorkspaceDigest } from '../../pkg-20/src/unit.mjs';",
    'export function transformPkg01(input) {',
    "  return `${computeWorkspaceDigest(String(input), 20)}`;",
    '}',
    '',
  ].join('\n');
  assert.equal((await host.dispatchWriteTool(UNIT_SPECS['u-s1-01'].srcPath, illegalUpwardSrc, execCtx)).isError, false);
  const badArchSubmit = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-01', summary: 'Attempt illegal upward import pkg-01 -> pkg-20' },
      execCtx,
    ),
  );
  assert.equal(badArchSubmit.ok, false, 'Expected 20-package arch-manifest to block illegal pkg-01 -> pkg-20 import');
  assert.equal(badArchSubmit.code, 'ORACLE_FAILED');
  assert.ok(
    String(badArchSubmit.detail).includes('Layer layer-pkg-01 forbids import'),
    `Unexpected arch-manifest detail: ${badArchSubmit.detail}`,
  );
  await executeUnit('u-s1-01', true);
  console.log(
    'Arch guard     : CAUGHT illegal upward import pkg-01 -> pkg-20 (Layer layer-pkg-01 forbids import) -> fixed -> PASS',
  );

  const closeSliceAndRefineNext = async (doneSliceId, nextSliceId, wfSeq) => {
    let observedReuseCatalog = '';
    host.setWorkflowHandler(async (opts) => {
      observedReuseCatalog = String(opts?.args?.reuseCatalog ?? '');
      host.emit('session/event', {
        type: 'tool/executed',
        agentId: `aud-slice-${wfSeq}-a`,
        toolName: 'read',
        payload: { callId: `slice-read-${wfSeq}-a` },
      });
      host.emit('session/event', {
        type: 'tool/executed',
        agentId: `aud-slice-${wfSeq}-b`,
        toolName: 'grep',
        payload: { callId: `slice-grep-${wfSeq}-b` },
      });
      return {
        id: `wf-slice-${doneSliceId}-${wfSeq}`,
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
            allowedWriteGlobs: [`packages/${UNIT_SPECS[id].pkg}/src/**`],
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
    assert.equal(refine.tasksUpserted, 5);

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
    assert.ok(catalogBytes > 0, `Expected non-empty L1 Reuse Catalog at ${nextSliceId}`);
    assert.ok(
      catalogBytes <= REUSE_CATALOG_MAX_BYTES,
      `L1 Reuse Catalog exceeded ${REUSE_CATALOG_MAX_BYTES} B at ${nextSliceId}: ${catalogBytes} B`,
    );
    reuseCatalogSnapshots.push({ slice: nextSliceId, bytes: catalogBytes });
    return { catalogBytes, observedReuseCatalog };
  };

  // Finish S-1 remaining 4 units -> close S-1 -> refine S-2
  for (const id of SLICE_UNIT_IDS['S-1'].slice(1)) await executeUnit(id);
  const s1ToS2 = await closeSliceAndRefineNext('S-1', 'S-2', 1);

  // 3d-early. Verify 4-way ContextPrewarmerEngine on 5,000 files + 60 commits (<= 2,200 B) with active coChangeHints!
  const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
  const tPrewarm = performance.now();
  const prewarmPack = await prewarmer.buildSubagentPack({
    runId,
    unitId: 'u-s2-01',
    repoRoot,
    targetPaths: ['packages/pkg-01/src/index.ts', 'packages/pkg-01/src/unit.mjs'],
  });
  const prewarmMs = performance.now() - tPrewarm;
  assert.ok(prewarmPack.totalBytes <= PREWARM_PACK_MAX_BYTES, `Prewarm pack exceeded ${PREWARM_PACK_MAX_BYTES} B: ${prewarmPack.totalBytes} B`);
  assert.ok(prewarmPack.reuseCatalog.length > 0, 'Expected non-empty reuseCatalog in 4-way prewarm pack');
  assert.ok(prewarmPack.neighborExports.length > 0, 'Expected non-empty neighborExports in 4-way prewarm pack');
  assert.ok(prewarmPack.coChangeHints.length >= 1, `Expected >= 1 coChangeHints from 60-commit history, got ${JSON.stringify(prewarmPack.coChangeHints)}`);
  assert.ok(prewarmPack.relevantNotes.length >= 1, 'Expected >= 1 relevantNotes from ledger rulings');
  assert.ok(
    prewarmPack.curiaActivePointers.some((p) => p.includes('docs/WORKSPACE_ARCH.md')),
    `Expected docs/WORKSPACE_ARCH.md in curiaActivePointers: ${JSON.stringify(prewarmPack.curiaActivePointers)}`,
  );
  assert.ok(
    prewarmPack.curiaActivePointers.some((p) => p.includes('.berrycode/specs/mega-workspace-contract.md')),
    `Expected opt-in spec in curiaActivePointers: ${JSON.stringify(prewarmPack.curiaActivePointers)}`,
  );

  // Execute S-2 (5 units) -> close S-2 -> refine S-3
  for (const id of SLICE_UNIT_IDS['S-2']) await executeUnit(id);
  const s2ToS3 = await closeSliceAndRefineNext('S-2', 'S-3', 2);
  assert.ok(s2ToS3.observedReuseCatalog.length > 0, 'Expected cached reuseCatalog forwarded into S-2 slice_closeout');

  // Execute S-3 (5 units) -> close S-3 -> refine S-4
  for (const id of SLICE_UNIT_IDS['S-3']) await executeUnit(id);
  const s3ToS4 = await closeSliceAndRefineNext('S-3', 'S-4', 3);

  // Execute S-4 (5 units -> 20/20 total!)
  for (const id of SLICE_UNIT_IDS['S-4']) await executeUnit(id);

  // 3d-final. Verify final L1 Reuse Catalog (<= 1,200 B) and saturated 4-way prewarm pack stays <= 2,200 B!
  const finalCatalog = prewarmer.compileSliceReuseCatalog(runId);
  const finalCatalogBytes = Buffer.byteLength(finalCatalog, 'utf8');
  assert.ok(finalCatalogBytes > 0 && finalCatalogBytes <= REUSE_CATALOG_MAX_BYTES, `Final L1 Reuse Catalog out of bounds: ${finalCatalogBytes} B`);
  reuseCatalogSnapshots.push({ slice: 'FINAL', bytes: finalCatalogBytes });

  const finalPrewarmPack = await prewarmer.buildSubagentPack({
    runId,
    unitId: 'u-s4-05',
    repoRoot,
    targetPaths: ['packages/pkg-01/src/index.ts', 'packages/pkg-20/src/unit.mjs'],
  });
  assert.ok(
    finalPrewarmPack.totalBytes <= PREWARM_PACK_MAX_BYTES,
    `Final saturated prewarm pack exceeded ${PREWARM_PACK_MAX_BYTES} B: ${finalPrewarmPack.totalBytes} B`,
  );
  if (prewarmPack.coChangeHints.length > 0 && finalPrewarmPack.coChangeHints.length === 0) {
    exposedBugs.push(
      `[UX/BUDGET] packages/engines/src/context-prewarmer.ts:175-182 buildSubagentPack() evicts coChangeHints first all the way to 0 when a 20-package workspace saturates reuseCatalog (${finalCatalogBytes}B/${REUSE_CATALOG_MAX_BYTES}B) + neighborExports + relevantNotes over ${PREWARM_PACK_MAX_BYTES}B, dropping all 60-commit co-change hints.`,
    );
  }

  // 3e. A4 final_100pct assessment -> READY_FOR_100PCT_CLOSEOUT -> P1-P4 close -> IDLE / completed
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, host.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-mega-24',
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
        finalSummary: '5,000-file 20-package mega workspace verified 100% across 4 slices / 20 units with 2 intact 160000 submodules.',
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
  assert.ok(runEvents.length >= 90, `Expected >= 90 unbroken hash-chain events, got ${runEvents.length}`);

  const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `20-unit 4-slice: 4 slices (S-1..S-4) | 20/20 task units done | 20/20 real node --test oracles proven | state=${closeRes.state}/${closeRes.outcome}`,
  );
  console.log(
    `L1 Reuse cap   : ${reuseCatalogSnapshots.map((s) => `${s.slice}=${s.bytes}B`).join(' -> ')} (all <= ${REUSE_CATALOG_MAX_BYTES}B)`,
  );
  console.log(
    `Prewarmer 4-way: ${prewarmMs.toFixed(1)}ms | bytes=${prewarmPack.totalBytes}/${PREWARM_PACK_MAX_BYTES} | coChange=${prewarmPack.coChangeHints.length} | notes=${prewarmPack.relevantNotes.length} | pointers=${prewarmPack.curiaActivePointers.length}`,
  );
  console.log(
    `Event chain    : run=${runId} | events=${runEvents.length} (>= 90) | hashChain=VALID | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested `packages/pkg-20/src/` Subdir
  // ==========================================================================
  stage(4, 'Compiled CLI From Deep Nested packages/pkg-20/src/ Subdir + Curia Strict + Submodule Audit');

  const deepSubdir = join(repoRoot, 'packages/pkg-20/src');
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
    { cwd: deepSubdir, env: cliEnv, encoding: 'utf8', timeout: 30_000 },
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

  // 4c. Copy real .agents/tools/check-docs.mjs & run `berrycode export --json --curia` from deep nested subdir!
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'export', '--json', '--curia'], {
    cwd: deepSubdir,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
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
  assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 20);
  assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 20);
  assert.ok(exportedRun.events.length >= 90, `Expected >= 90 exported events, got ${exportedRun.events.length}`);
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

  // 4e. Zero Pollution & Dual 160000 Submodule Integrity Audit
  const sqliteInsideRepo = listSqliteFiles(repoRoot);
  assert.deepEqual(sqliteInsideRepo, [], `Zero SQLite files allowed inside repoRoot, found: ${sqliteInsideRepo.join(', ')}`);
  assert.equal(gitSync(repoRoot, ['ls-tree', 'HEAD', 'vendor/spec-a']), `160000 commit ${specA.commitSha}\tvendor/spec-a`);
  assert.equal(gitSync(repoRoot, ['ls-tree', 'HEAD', 'vendor/spec-b']), `160000 commit ${specB.commitSha}\tvendor/spec-b`);
  assert.equal(readFileSync(join(repoRoot, 'vendor/spec-a/spec.mjs'), 'utf8'), specA.specContent);
  assert.equal(readFileSync(join(repoRoot, 'vendor/spec-b/spec.mjs'), 'utf8'), specB.specContent);
  assert.equal(readFileSync(join(specAOrigin, 'spec.mjs'), 'utf8'), specA.specContent);
  assert.equal(readFileSync(join(specBOrigin, 'spec.mjs'), 'utf8'), specB.specContent);
  assert.equal(gitSync(join(repoRoot, 'vendor/spec-a'), ['status', '--porcelain']), '', 'vendor/spec-a must be clean');
  assert.equal(gitSync(join(repoRoot, 'vendor/spec-b'), ['status', '--porcelain']), '', 'vendor/spec-b must be clean');

  console.log(`CLI check      : cwd=packages/pkg-20/src | exit=0 | zero node:sqlite | ${cliCheckMs.toFixed(1)}ms | ${cliCheck.stdout.trim().split('\n')[0]}`);
  console.log(`CLI status     : cwd=packages/pkg-20/src | exit=0 | ${cliStatus.stdout.trim()}`);
  console.log(
    `CLI export     : cwd=packages/pkg-20/src | exit=0 | eventChainValid=true | events=${exportedRun.events.length} (>= 90) | 20/20 units & oracles | curia=repoRoot/.agents`,
  );
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(
    `Integrity audit: sqliteInRepo=0 | vendor/spec-a=CLEAN | vendor/spec-b=CLEAN | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 20 pkgs/5000 files+2x160000 submodules+60 commits | O(dirty)=${medianDirtyMs.toFixed(1)}ms | 8x tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | 20 units/4 slices | events=${exportedRun.events.length} | zero repo pollution | proves=5k-file mega-workspace scales tsc and slices`,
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
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
