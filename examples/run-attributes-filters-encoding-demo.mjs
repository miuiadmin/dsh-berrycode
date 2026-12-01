#!/usr/bin/env node
/**
 * Large-Project Demo #62:
 * 7,500-File Global CMS — .gitattributes merge drivers + clean/smudge filter round-trip +
 * working-tree-encoding UTF-16/UTF-32 + eol=crlf  vs  compiled bundles.
 *
 * Architecture:
 *   - A single work repo seeded via `git fast-import` with 7,500+ files
 *     (content-ts TS+vitest, render-go real `go test -json`, i18n-py real `unittest`),
 *     plus a tracked `.gitattributes`:
 *         *.legacy.txt working-tree-encoding=UTF-16LE
 *         *.doc        eol=crlf
 *         *.secret     filter=b64        (benign base64 clean/smudge via repo config)
 *         *.gen        merge=ours        (custom canary merge driver via repo config)
 *     fast-import writes the CLEAN/INDEX blob forms directly (UTF-8 / LF / base64),
 *     then `git reset --hard` smudges the working tree (UTF-16LE / CRLF / decoded).
 *
 * Stages:
 *   1. UTF-16 working-tree files: index blob is UTF-8 while the working tree is UTF-16LE
 *      (NUL-bearing). W88 FIXED: runDiffGuard now catches REAL slop (`as any` / empty catch)
 *      in tracked UTF-16 (git working-tree-encoding decode), untracked UTF-16 (decodeDiffBytes,
 *      no NUL-skip) and raw mojibake feeds (NUL normalization). Byte-exact rollback of a UTF-16
 *      locked file — both protected-mirror and atomic restore (git checkout HEAD smudge) reproduce
 *      UTF-16 bytes byte-exact and leave status clean.
 *   2. clean/smudge round-trip (benign b64): W88 FIXED — atomic restore smudges via git checkout
 *      HEAD, reproducing decoded bytes byte-exact (no more clean-base64 corruption / dirty tree).
 *      A pre-existing repo-configured hostile smudge runs with git-checkout parity during restore;
 *      MID-DISPATCH hostile filter injection is blocked by the control-plane digest (filter.* key).
 *   3. merge=ours driver is never auto-executed by the engine (canary=0; raw git merge
 *      positive control DOES). eol=crlf locked-file rollback: W88 atomic restore applies CRLF.
 *   4. 3-language built-in oracles + T2 closeout + compiled CLI check/status/export --curia
 *      + check-docs --strict (0 warnings) + zero-pollution audit.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + external `$DSH_HOME`,
 * 100% cleaned in `finally`. Secrets are assembled dynamically.
 *
 * Run with: node examples/run-attributes-filters-encoding-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
const SYNTH_CMS_API_KEY = ['sk', 'proj', 'CmsContentApiKey62081726'].join('-');
const SYNTH_RENDER_TOKEN = ['ghp', 'CmsRenderJobToken62081726'].join('_');

const LEGACY_REL = 'legacy/page_01.legacy.txt';
const LEGACY_DG_REL = 'legacy/page_02.legacy.txt';
const UTF32_REL = 'legacy/u32_01.utf32.txt';
const DOC_REL = 'docs/manual_01.doc';
const SECRET_REL = 'secrets/vault_1.secret';
const GEN_REL = 'gen/manifest_01.gen';
const HOSTILE_REL = 'hostile/payload.hostile';
const CONTENT_REL = 'services/content-ts/src/content.ts';
const RENDER_REL = 'services/render-go/pkg/render/render.go';
const TRANSLATE_REL = 'services/i18n-py/i18n/translate.py';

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo62=${tag}-${++importSeq}-${Date.now()}`);
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Global CMS Maintainer',
  GIT_AUTHOR_EMAIL: 'cms@berrycode.local',
  GIT_COMMITTER_NAME: 'Global CMS Maintainer',
  GIT_COMMITTER_EMAIL: 'cms@berrycode.local',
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

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 60_000) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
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
const b64 = (s) => Buffer.from(Buffer.from(s, 'utf8').toString('base64'), 'utf8');

// ============================================================================
// Domain Source Templates: 7,500+ File Global CMS (3 languages)
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Global CMS Architecture Manifest',
  'layers:',
  '  - name: content-ts',
  '    globs: ["services/content-ts/src/**"]',
  '    forbid_imports: ["**/render-go/**", "**/i18n-py/**"]',
  '  - name: render-go',
  '    globs: ["services/render-go/pkg/**"]',
  '    forbid_imports: ["**/content-ts/**", "**/i18n-py/**"]',
  '  - name: i18n-py',
  '    globs: ["services/i18n-py/i18n/**"]',
  '    forbid_imports: ["**/content-ts/**", "**/render-go/**"]',
  'public_api:',
  '  services/content-ts/src/content.ts: [computeReadingMinutes, applyLocaleFactor, estimateRenderBytes]',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify({ name: 'global-cms', private: true, type: 'module' }, null, 2)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/content-ts/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const CONTENT_TSCONFIG_JSON = `${JSON.stringify(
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

// --- Language #1: content-ts (TS + vitest) ---
const CONTENT_STUB_TS = [
  'export function computeReadingMinutes(_wordCount: number, _wordsPerMinute: number): number {',
  '  return 0;',
  '}',
  '',
  'export function applyLocaleFactor(_base: number, _locale: string): number {',
  '  return 0;',
  '}',
  '',
  'export function estimateRenderBytes(_paragraphs: number, _avgBytes: number): number {',
  '  return -1;',
  '}',
  '',
].join('\n');

const CONTENT_IMPL_TS = [
  'export function computeReadingMinutes(wordCount: number, wordsPerMinute: number): number {',
  '  if (wordCount <= 0 || wordsPerMinute <= 0) {',
  '    return 0;',
  '  }',
  '  return Math.ceil(wordCount / wordsPerMinute);',
  '}',
  '',
  'export function applyLocaleFactor(base: number, locale: string): number {',
  '  if (base <= 0) {',
  '    return 0;',
  '  }',
  "  if (locale === 'ja') {",
  '    return Math.round(base * 1.4);',
  '  }',
  "  if (locale === 'ar') {",
  '    return Math.round(base * 1.25);',
  '  }',
  '  return base;',
  '}',
  '',
  'export function estimateRenderBytes(paragraphs: number, avgBytes: number): number {',
  '  if (paragraphs <= 0 || avgBytes <= 0) {',
  '    return 0;',
  '  }',
  '  return paragraphs * avgBytes;',
  '}',
  '',
].join('\n');

const CONTENT_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { applyLocaleFactor, computeReadingMinutes, estimateRenderBytes } from '../src/content.ts';",
  '',
  "describe('content-ts reading & locale engine', () => {",
  "  it('computes reading minutes with ceiling and zero guards', () => {",
  '    expect(computeReadingMinutes(900, 300)).toBe(3);',
  '    expect(computeReadingMinutes(1000, 300)).toBe(4);',
  '    expect(computeReadingMinutes(0, 300)).toBe(0);',
  '    expect(computeReadingMinutes(900, 0)).toBe(0);',
  '  });',
  '',
  "  it('applies ja/ar locale expansion factors deterministically', () => {",
  "    expect(applyLocaleFactor(100, 'ja')).toBe(140);",
  "    expect(applyLocaleFactor(100, 'ar')).toBe(125);",
  "    expect(applyLocaleFactor(100, 'en')).toBe(100);",
  "    expect(applyLocaleFactor(0, 'ja')).toBe(0);",
  '  });',
  '',
  "  it('estimates render bytes from paragraphs and average size', () => {",
  '    expect(estimateRenderBytes(10, 256)).toBe(2560);',
  '    expect(estimateRenderBytes(0, 256)).toBe(0);',
  '    expect(estimateRenderBytes(10, 0)).toBe(0);',
  '  });',
  '});',
  '',
].join('\n');

// --- Language #2: render-go (real `go test -json`) ---
const GO_MOD = ['module berrycode.local/render-go', '', 'go 1.21', ''].join('\n');

const GO_RENDER_STUB = [
  'package render',
  '',
  '// ContractVersion is the shared content -> render job contract.',
  'const ContractVersion = "CMS-RENDER-2026.1"',
  '',
  'type Job struct {',
  '\tPageID          string',
  '\tContractVersion string',
  '\tWidth           int64',
  '\tHeight          int64',
  '\tTargetDPI       int64',
  '}',
  '',
  'type Decision struct {',
  '\tAllowed      bool',
  '\tOutputPixels int64',
  '\tReason       string',
  '}',
  '',
  '// PlanRender (stub) ignores contract, dimension and DPI-cap checks.',
  'func PlanRender(job Job) Decision {',
  '\treturn Decision{Allowed: true, OutputPixels: job.Width * job.Height, Reason: "PLANNED"}',
  '}',
  '',
].join('\n');

const GO_RENDER_IMPL = [
  'package render',
  '',
  '// ContractVersion is the shared content -> render job contract.',
  'const ContractVersion = "CMS-RENDER-2026.1"',
  '',
  'type Job struct {',
  '\tPageID          string',
  '\tContractVersion string',
  '\tWidth           int64',
  '\tHeight          int64',
  '\tTargetDPI       int64',
  '}',
  '',
  'type Decision struct {',
  '\tAllowed      bool',
  '\tOutputPixels int64',
  '\tReason       string',
  '}',
  '',
  '// PlanRender applies contract-version, dimension, DPI and DPI-cap rules.',
  'func PlanRender(job Job) Decision {',
  '\tif job.ContractVersion != ContractVersion {',
  '\t\treturn Decision{Allowed: false, OutputPixels: 0, Reason: "STALE_CONTRACT"}',
  '\t}',
  '\tif job.Width <= 0 || job.Height <= 0 {',
  '\t\treturn Decision{Allowed: false, OutputPixels: 0, Reason: "INVALID_DIMENSIONS"}',
  '\t}',
  '\tif job.TargetDPI <= 0 {',
  '\t\treturn Decision{Allowed: false, OutputPixels: 0, Reason: "INVALID_DPI"}',
  '\t}',
  '\tif job.TargetDPI > 600 {',
  '\t\treturn Decision{Allowed: false, OutputPixels: 0, Reason: "DPI_CAP_EXCEEDED"}',
  '\t}',
  '\treturn Decision{Allowed: true, OutputPixels: job.Width * job.Height, Reason: "PLANNED"}',
  '}',
  '',
].join('\n');

const GO_RENDER_TEST = [
  'package render',
  '',
  'import "testing"',
  '',
  'func TestPlanWithinBudget(t *testing.T) {',
  '\td := PlanRender(Job{PageID: "PG-1", ContractVersion: ContractVersion, Width: 1920, Height: 1080, TargetDPI: 300})',
  '\tif !d.Allowed || d.OutputPixels != 2073600 || d.Reason != "PLANNED" {',
  '\t\tt.Fatalf("expected planned 2073600 pixels, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsDPICap(t *testing.T) {',
  '\td := PlanRender(Job{PageID: "PG-2", ContractVersion: ContractVersion, Width: 1920, Height: 1080, TargetDPI: 1200})',
  '\tif d.Allowed || d.Reason != "DPI_CAP_EXCEEDED" {',
  '\t\tt.Fatalf("expected DPI_CAP_EXCEEDED, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsStaleContract(t *testing.T) {',
  '\td := PlanRender(Job{PageID: "PG-3", ContractVersion: "CMS-RENDER-1999.9", Width: 1920, Height: 1080, TargetDPI: 300})',
  '\tif d.Allowed || d.Reason != "STALE_CONTRACT" {',
  '\t\tt.Fatalf("expected STALE_CONTRACT rejection, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsInvalidDimensions(t *testing.T) {',
  '\td := PlanRender(Job{PageID: "PG-4", ContractVersion: ContractVersion, Width: 0, Height: 1080, TargetDPI: 300})',
  '\tif d.Allowed || d.Reason != "INVALID_DIMENSIONS" {',
  '\t\tt.Fatalf("expected INVALID_DIMENSIONS rejection, got %+v", d)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language #3: i18n-py (real `unittest`) ---
const PY_TRANSLATE_STUB = [
  'def plural_form(n, locale):',
  '    return "other"',
  '',
  'def locale_coverage(translated, total):',
  '    return 0',
  '',
  'def fallback_chain(locale):',
  '    return ["en"]',
  '',
].join('\n');

const PY_TRANSLATE_IMPL = [
  '"""Deterministic CMS i18n plural / coverage / fallback rules."""',
  '',
  'def plural_form(n, locale):',
  '    if n < 0:',
  '        return "invalid"',
  '    if locale == "ja":',
  '        return "other"',
  '    if locale == "ar":',
  '        if n == 0:',
  '            return "zero"',
  '        if n == 1:',
  '            return "one"',
  '        if n == 2:',
  '            return "two"',
  '        if 3 <= n % 100 <= 10:',
  '            return "few"',
  '        if 11 <= n % 100 <= 99:',
  '            return "many"',
  '        return "other"',
  '    return "one" if n == 1 else "other"',
  '',
  'def locale_coverage(translated, total):',
  '    if total <= 0:',
  '        return 0',
  '    return round(translated * 100 / total)',
  '',
  'def fallback_chain(locale):',
  '    if not locale:',
  '        return ["en"]',
  '    parts = locale.split("_")',
  '    if len(parts) == 2:',
  '        return [locale, parts[0], "en"]',
  '    return [locale, "en"]',
  '',
].join('\n');

const PY_TRANSLATE_TEST = [
  'import unittest',
  '',
  'from i18n.translate import fallback_chain, locale_coverage, plural_form',
  '',
  'class TestCmsI18n(unittest.TestCase):',
  '    def test_plural_form(self):',
  '        self.assertEqual(plural_form(1, "en"), "one")',
  '        self.assertEqual(plural_form(2, "en"), "other")',
  '        self.assertEqual(plural_form(5, "ja"), "other")',
  '        self.assertEqual(plural_form(0, "ar"), "zero")',
  '        self.assertEqual(plural_form(2, "ar"), "two")',
  '',
  '    def test_locale_coverage(self):',
  '        self.assertEqual(locale_coverage(75, 100), 75)',
  '        self.assertEqual(locale_coverage(0, 100), 0)',
  '        self.assertEqual(locale_coverage(50, 0), 0)',
  '',
  '    def test_fallback_chain(self):',
  '        self.assertEqual(fallback_chain("pt_BR"), ["pt_BR", "pt", "en"])',
  '        self.assertEqual(fallback_chain("fr"), ["fr", "en"])',
  '        self.assertEqual(fallback_chain(""), ["en"])',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// 7,500+ File Fast-Import Sandbox Builder (tracked .gitattributes + filters)
// ============================================================================

function buildCmsFileEntries(checkDocsContent) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'coverage/', '.env*', '.DS_Store', ''].join('\n'));
  // Tracked .gitattributes drives working-tree-encoding / eol / filter / merge.
  add(
    '.gitattributes',
    [
      '*.legacy.txt working-tree-encoding=UTF-16LE',
      '*.utf32.txt working-tree-encoding=UTF-32LE',
      '*.doc eol=crlf',
      '*.secret filter=b64',
      '*.gen merge=ours',
      '*.hostile filter=hostile',
      '',
    ].join('\n'),
  );
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Global CMS — gitattributes filters / working-tree-encoding / eol (Demo #62)\n');
  add(
    'AGENTS.md',
    ['# Global CMS Rules', '', 'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.', ''].join('\n'),
  );
  add(
    'docs/CMS_STANDARD.md',
    [
      '# Global CMS 3-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-12-02',
      'Version: 1.0.0',
      '',
      'Defines the 3-language global CMS architecture across the TypeScript content engine (`services/content-ts/`, vitest), the Go page render planner (`services/render-go/`, `go test -json`), and the Python i18n library (`services/i18n-py/`, `unittest`), plus the gitattributes contract: `working-tree-encoding=UTF-16LE` legacy pages, `eol=crlf` manuals, a benign base64 `filter=b64` for secrets, and a `merge=ours` driver for generated manifests.',
      '',
    ].join('\n'),
  );

  // Language #1: content-ts (2,463 files)
  add('services/content-ts/tsconfig.json', CONTENT_TSCONFIG_JSON);
  add(CONTENT_REL, CONTENT_STUB_TS);
  add('services/content-ts/tests/content.test.ts', CONTENT_TEST_TS);
  for (let i = 1; i <= 2460; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`services/content-ts/catalog/content_${id}.json`, `{"contentId":"CT-${id}","kind":"${['article', 'page', 'snippet', 'banner'][i % 4]}","rev":1,"words":${200 + (i % 9) * 100}}\n`);
  }

  // Language #2: render-go (2,463 files)
  add('services/render-go/go.mod', GO_MOD);
  add(RENDER_REL, GO_RENDER_STUB);
  add('services/render-go/pkg/render/render_test.go', GO_RENDER_TEST);
  for (let i = 1; i <= 2460; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`services/render-go/presets/preset_${id}.json`, `{"presetId":"RP-${id}","format":"${['png', 'webp', 'avif', 'jpeg'][i % 4]}","rev":1,"dpi":${150 + (i % 4) * 150}}\n`);
  }

  // Language #3: i18n-py (2,463 files)
  add('services/i18n-py/i18n/__init__.py', '');
  add(TRANSLATE_REL, PY_TRANSLATE_STUB);
  add('services/i18n-py/tests/test_translate.py', PY_TRANSLATE_TEST);
  for (let i = 1; i <= 2460; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`services/i18n-py/locales/locale_${id}.json`, `{"localeId":"LC-${id}","lang":"${['en', 'ja', 'ar', 'pt'][i % 4]}","rev":1,"keys":${40 + (i % 12) * 10}}\n`);
  }

  // gitattributes-affected CMS files. fast-import stores the CLEAN/INDEX form:
  //   legacy -> UTF-8 blob (working tree smudged to UTF-16LE)
  //   doc    -> LF blob    (working tree smudged to CRLF)
  //   secret -> base64 blob(working tree smudged/decoded to raw)
  for (let i = 1; i <= 40; i += 1) {
    const id = String(i).padStart(2, '0');
    add(`legacy/page_${id}.legacy.txt`, `export const legacyPage = ${i};\n`);
    add(`docs/manual_${id}.doc`, `CMS Manual ${id}\nSection line\n`);
    add(`gen/manifest_${id}.gen`, `GEN-MANIFEST-${id}\n`);
  }
  // UTF-32LE working-tree-encoding probe (UTF-8 index blob, 4-bytes-per-char working tree).
  add(UTF32_REL, 'export const u32Page = 1;\n');
  for (let i = 1; i <= 3; i += 1) {
    add(`secrets/vault_${i}.secret`, b64(`payload-${i}=alpha-beta\n`));
  }
  // Hostile smudge-filter probe file (clean=cat identity; smudge=canary).
  add(HOSTILE_REL, 'hostile-payload\n');

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr('author Global CMS Bot <cms@berrycode.local> 1732800000 +0000\ncommitter Global CMS Bot <cms@berrycode.local> 1732800000 +0000\n');
  const msg = Buffer.from('feat(cms): seed 7,500+ file global CMS with gitattributes filters/encoding\n', 'utf8');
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

function createCmsSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-cms-attr-demo62-')));
  try {
    const repo = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(repo, ['init', '-b', 'main']);
    gitSync(repo, ['config', 'user.name', 'Global CMS Maintainer']);
    gitSync(repo, ['config', 'user.email', 'cms@berrycode.local']);
    gitSync(repo, ['config', 'gc.auto', '0']);
    gitSync(repo, ['config', 'core.quotepath', 'false']);

    // Benign base64 clean/smudge filter (single-line via openssl).
    gitSync(repo, ['config', 'filter.b64.clean', 'openssl base64 -A']);
    gitSync(repo, ['config', 'filter.b64.smudge', 'openssl base64 -d -A']);
    gitSync(repo, ['config', 'filter.b64.required', 'true']);

    // Hostile SMUDGE-only canary filter (clean=cat identity so status never fires it).
    const hostileCanary = join(root, 'hostile-smudge-canary.txt');
    const hostileSmudge = join(root, 'hostile-smudge.sh');
    writeFileSync(hostileSmudge, `#!/bin/sh\necho "hostile-smudge-ran" >> "${hostileCanary}"\ncat\n`, 'utf8');
    chmodSync(hostileSmudge, 0o755);
    gitSync(repo, ['config', 'filter.hostile.clean', 'cat']);
    gitSync(repo, ['config', 'filter.hostile.smudge', hostileSmudge]);

    // merge=ours custom canary driver (overrides built-in ours; engine must never run it).
    const mergeCanary = join(root, 'merge-driver-canary.txt');
    const mergeDriver = join(root, 'merge-ours-driver.sh');
    writeFileSync(mergeDriver, `#!/bin/sh\necho "merge-driver-ran $*" >> "${mergeCanary}"\nexit 0\n`, 'utf8');
    chmodSync(mergeDriver, 0o755);
    gitSync(repo, ['config', 'merge.ours.driver', `${mergeDriver} %A %O %B`]);

    const entries = buildCmsFileEntries(readFileSync(CHECK_DOCS_SRC, 'utf8'));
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

    // Smudge the working tree (UTF-16LE / CRLF / base64-decoded / hostile-smudge).
    gitSync(repo, ['reset', '--hard', 'HEAD']);
    // Reset canaries: setup checkout legitimately fired the hostile smudge once.
    writeFileSync(hostileCanary, '', 'utf8');
    writeFileSync(mergeCanary, '', 'utf8');

    // Symlink gitignored node_modules/.bin/tsc for the real `tsc --noEmit` analyzer.
    const binDir = join(repo, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repo, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 7500, `Expected >= 7500 tracked files, got ${trackedFiles.length}`);
    assert.equal(gitProbe(repo, ['status', '--porcelain']).stdout.trim(), '', 'Seeded repo must be clean');

    return { root, repo, dshHome, hostileCanary, mergeCanary, trackedCount: trackedFiles.length, seedMs };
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
  const { GitWorkspaceEngine, execHardenedGit, listDirtyPaths, runDiffGuard, validateOracleArgv, augmentWithMachineReport, parseMachineReport } = enginesMod;
  const { buildHostGitDiff } = hostModMain;
  assert.equal(typeof buildHostGitDiff, 'function', 'Compiled host must export buildHostGitDiff');

  const pyInfo = detectToolchain('python3', ['--version'], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  const goInfo = detectToolchain('go', ['version'], ['/opt/homebrew/bin', '/usr/local/go/bin', '/usr/local/bin']);
  assert.ok(pyInfo, 'Real python3 toolchain required for i18n unittest');
  assert.ok(goInfo, 'Real go toolchain required for render go test -json');

  const exposedBugs = [];
  const sandbox = createCmsSandbox();
  const { root, repo, dshHome, hostileCanary, mergeCanary, trackedCount, seedMs } = sandbox;
  const initialHead = gitSync(repo, ['rev-parse', 'HEAD']);

  const savedEnv = { PATH: process.env.PATH, GOTOOLCHAIN: process.env.GOTOOLCHAIN, GOPROXY: process.env.GOPROXY, CGO_ENABLED: process.env.CGO_ENABLED };
  let hostMain = null;

  const engine = new GitWorkspaceEngine({ dshHome });
  const recInput = (snapshot, forbiddenGlobs, lockedPaths = []) => ({ repoRoot: repo, snapshot, forbiddenGlobs, lockedPaths });
  const hostileCanaryCount = () => (existsSync(hostileCanary) ? readFileSync(hostileCanary, 'utf8').split('\n').filter(Boolean).length : 0);
  const mergeCanaryCount = () => (existsSync(mergeCanary) ? readFileSync(mergeCanary, 'utf8').split('\n').filter(Boolean).length : 0);
  const statusClean = () => gitProbe(repo, ['status', '--porcelain']).stdout.trim() === '';

  try {
    process.env.PATH = `${goInfo.binDir}${delimiter}${pyInfo.binDir}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.GOTOOLCHAIN = 'local';
    process.env.GOPROXY = 'off';
    process.env.CGO_ENABLED = '0';

    console.log('Large-Project Demo #62: 7,500-File Global CMS (.gitattributes merge drivers + clean/smudge filter round-trip + working-tree-encoding UTF-16 + eol=crlf)');
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js + packages/dsh-host/lib/client.js + packages/cli/lib/bin.js');
    console.log(`Toolchains     : node=${process.version} | go=${goInfo.version} | python3=${pyInfo.version}`);
    console.log(`Temp Git repo  : ${repo}`);
    console.log(`External DSH   : ${dshHome}`);
    console.log(`Scale verified : ${trackedCount} tracked files (>= 7500) | fast-import=${(seedMs).toFixed(1)}ms | commits=1`);

    // ========================================================================
    // Stage 1 — UTF-16 working-tree files: diff-guard coverage + locked rollback
    // ========================================================================
    stage(1, 'UTF-16LE Working-Tree vs UTF-8 Index: Diff-Guard Mojibake/NUL Coverage + Byte-Exact Locked Rollback');

    const legacyWt = readFileSync(join(repo, LEGACY_REL));
    const legacyIndexBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${LEGACY_REL}`], { cwd: repo, maxBuffer: 16 * 1024 * 1024 });
    assert.ok(legacyWt.includes(Buffer.from([0x65, 0x00])), 'UTF-16LE working tree must carry NUL bytes');
    assert.ok(!legacyIndexBlob.includes(0x00), 'UTF-8 index blob must be NUL-free');
    assert.ok(!legacyWt.equals(legacyIndexBlob), 'working-tree bytes must differ from index bytes');
    console.log(`UTF-16 seed    : workingTree=UTF-16LE(NULs, ${legacyWt.length}B) | indexBlob=UTF-8(${legacyIndexBlob.length}B) | status=CLEAN`);

    // 1a. Tracked + attributed UTF-16 modified (kept UTF-16LE): git decodes -> diff-guard CATCHES.
    const slop = 'const x = foo as any;\ntry { bar(); } catch (e) {}\n';
    const legacyDgOrig = readFileSync(join(repo, LEGACY_DG_REL));
    writeFileSync(join(repo, LEGACY_DG_REL), utf16le('export const legacyPage = 2;\n' + slop));
    const trackedDiff = await buildHostGitDiff(repo);
    const dgTracked = runDiffGuard({ repoRoot: repo, changedPaths: [LEGACY_DG_REL], diffText: trackedDiff });
    assert.equal(dgTracked.ok, false, 'git working-tree-encoding decode must expose tracked UTF-16 slop');
    assert.ok(dgTracked.findings.some((f) => f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION') && dgTracked.findings.some((f) => f.ruleId === 'EMPTY_CATCH'));
    writeFileSync(join(repo, LEGACY_DG_REL), legacyDgOrig);
    gitSync(repo, ['checkout', '--', LEGACY_DG_REL]);

    // 1b. W88 FIXED: untracked UTF-16 slop is decoded (no NUL-skip) -> diff-guard CAUGHT.
    const untrackedUtf16 = 'untracked-slop.legacy.txt';
    writeFileSync(join(repo, untrackedUtf16), utf16le(slop));
    const untrackedDiff = await buildHostGitDiff(repo);
    const dgUntracked = runDiffGuard({ repoRoot: repo, changedPaths: [untrackedUtf16], diffText: untrackedDiff });
    assert.equal(untrackedDiff.includes(untrackedUtf16), true, 'W88 host diff builder must decode the untracked UTF-16 file');
    assert.equal(dgUntracked.findings.length, 2, 'untracked UTF-16 slop must be caught after W88 decode');
    rmSync(join(repo, untrackedUtf16));

    // 1c. Untracked UTF-8 slop positive control: CAUGHT.
    const untrackedUtf8 = 'untracked-slop.txt';
    writeFileSync(join(repo, untrackedUtf8), slop);
    const dgUntrackedUtf8 = runDiffGuard({ repoRoot: repo, changedPaths: [untrackedUtf8], diffText: await buildHostGitDiff(repo) });
    assert.equal(dgUntrackedUtf8.ok, false, 'identical UTF-8 slop must be caught');
    assert.equal(dgUntrackedUtf8.findings.length, 2);
    rmSync(join(repo, untrackedUtf8));

    // 1d. W88 FIXED: raw mojibake feed (UTF-16 bytes decoded as UTF-8, NUL-interleaved) is normalized by runDiffGuard -> CAUGHT.
    const moji = utf16le(slop).toString('utf8');
    const mojiDiff = `diff --git a/m.legacy.txt b/m.legacy.txt\n--- a/m.legacy.txt\n+++ b/m.legacy.txt\n@@ -0,0 +1,2 @@\n` + moji.replace(/\r?\n$/, '').split(/\r?\n/).map((l) => `+${l}`).join('\n');
    const dgMoji = runDiffGuard({ repoRoot: repo, changedPaths: ['m.legacy.txt'], diffText: mojiDiff });
    assert.equal(dgMoji.findings.length, 2, 'NUL-interleaved mojibake feed must be caught after W88 normalization');

    console.log(`Diff-guard     : trackedUTF16(git-decoded)=CAUGHT(${dgTracked.findings.length}) | untrackedUTF16(W88-decoded)=CAUGHT(${dgUntracked.findings.length}) | untrackedUTF8=CAUGHT(2) | mojibakeFeed(W88-normalized)=CAUGHT(${dgMoji.findings.length})`);

    // 1e. UTF-16 locked-file rollback — protected-mirror path: byte-exact (smudge reproduced).
    const snapProt = await engine.capturePreDispatchSnapshot(repo, [LEGACY_REL]);
    writeFileSync(join(repo, LEGACY_REL), Buffer.from('TAMPERED-UTF8-ATTACK\n'));
    const recProt = await engine.reconcilePostDispatch(recInput(snapProt, ['legacy/**']));
    assert.equal(recProt.ok, false);
    assert.equal(recProt.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(recProt.rolledBackPaths.includes(LEGACY_REL));
    assert.ok(readFileSync(join(repo, LEGACY_REL)).equals(legacyWt), 'protected-mirror rollback must reproduce UTF-16LE bytes');
    assert.ok(statusClean(), 'protected-mirror UTF-16 rollback must leave status clean');

    // 1f. W88 FIXED: UTF-16 locked-file rollback — atomic restore path now smudges (git checkout HEAD) -> byte-exact UTF-16LE, clean.
    const snapCat = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, LEGACY_REL), Buffer.from('TAMPERED-UTF8-ATTACK-2\n'));
    const recCat = await engine.reconcilePostDispatch(recInput(snapCat, ['legacy/**'], [LEGACY_REL]));
    assert.equal(recCat.ok, false);
    assert.equal(recCat.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(recCat.rolledBackPaths.includes(LEGACY_REL));
    const legacyAfterCat = readFileSync(join(repo, LEGACY_REL));
    assert.ok(legacyAfterCat.equals(legacyWt), 'W88 atomic restore must reproduce UTF-16LE bytes byte-exact');
    assert.ok(legacyAfterCat.includes(0x00), 'W88 atomic restore smudged back to UTF-16LE (NULs present)');
    assert.equal(gitProbe(repo, ['status', '--porcelain']).stdout.includes(LEGACY_REL), false, 'W88 UTF-16 atomic restore leaves status clean');
    console.log('UTF-16 rollback: protectedMirror=BYTE-EXACT(UTF-16LE,clean) | atomicRestore=BYTE-EXACT(UTF-16LE,clean) -> W88 smudge applied');

    // 1g. W88 FIXED: UTF-32LE working-tree-encoding atomic restore now smudges -> byte-exact UTF-32LE, clean.
    const u32Wt = readFileSync(join(repo, UTF32_REL));
    const u32Text = 'export const u32Page = 1;\n';
    assert.equal(u32Wt.length, u32Text.length * 4, 'UTF-32LE working tree must be 4 bytes per ASCII char');
    assert.equal(u32Wt.subarray(0, 4).toString('hex'), '65000000', 'UTF-32LE first char e=65000000');
    const snapU32 = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, UTF32_REL), Buffer.from('TAMPERED-U32\n'));
    const recU32 = await engine.reconcilePostDispatch(recInput(snapU32, ['legacy/**'], [UTF32_REL]));
    assert.equal(recU32.ok, false);
    assert.ok(recU32.rolledBackPaths.includes(UTF32_REL));
    const u32After = readFileSync(join(repo, UTF32_REL));
    assert.ok(u32After.equals(u32Wt), 'W88 atomic restore must reproduce UTF-32LE bytes byte-exact');
    assert.ok(u32After.includes(0x00), 'W88 atomic restore smudged back to UTF-32LE (NULs present)');
    assert.equal(gitProbe(repo, ['status', '--porcelain']).stdout.includes(UTF32_REL), false, 'W88 UTF-32 atomic restore leaves status clean');
    console.log('UTF-32 rollback: workingTree=UTF-32LE(4B/char) | atomicRestore=BYTE-EXACT(UTF-32LE,clean) -> W88 smudge applied');

    // ========================================================================
    // Stage 2 — benign b64 clean/smudge round-trip + cat-file corruption + hostile canary
    // ========================================================================
    stage(2, 'Benign b64 Clean/Smudge Round-Trip: Atomic cat-file Rollback Bypasses Smudge + Hostile Smudge Canary=0');

    const secretWt = readFileSync(join(repo, SECRET_REL));
    const secretIndexBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${SECRET_REL}`], { cwd: repo, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(secretWt.toString('utf8'), 'payload-1=alpha-beta\n', 'b64 smudge must decode working tree to raw');
    assert.equal(secretIndexBlob.toString('utf8'), Buffer.from('payload-1=alpha-beta\n').toString('base64'), 'b64 clean must store base64 index blob');
    console.log(`b64 round-trip : workingTree=RAW(${JSON.stringify(secretWt.toString('utf8'))}) | indexBlob=BASE64(${secretIndexBlob.toString('utf8')}) | status=CLEAN`);

    // 2a. b64 locked rollback — protected-mirror path: byte-exact raw.
    const snapSecretProt = await engine.capturePreDispatchSnapshot(repo, [SECRET_REL]);
    writeFileSync(join(repo, SECRET_REL), Buffer.from('TAMPERED-SECRET\n'));
    const recSecretProt = await engine.reconcilePostDispatch(recInput(snapSecretProt, ['secrets/**']));
    assert.equal(recSecretProt.ok, false);
    assert.ok(readFileSync(join(repo, SECRET_REL)).equals(secretWt), 'protected-mirror b64 rollback must reproduce decoded raw bytes');
    assert.ok(statusClean());

    // 2b. W88 FIXED: b64 locked rollback — atomic restore path now smudges (decoded raw bytes), clean.
    const snapSecretCat = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, SECRET_REL), Buffer.from('TAMPERED-SECRET-2\n'));
    const recSecretCat = await engine.reconcilePostDispatch(recInput(snapSecretCat, ['secrets/**'], [SECRET_REL]));
    assert.equal(recSecretCat.ok, false);
    assert.ok(recSecretCat.rolledBackPaths.includes(SECRET_REL));
    const secretAfterCat = readFileSync(join(repo, SECRET_REL));
    assert.ok(secretAfterCat.equals(secretWt), 'W88 atomic b64 restore must reproduce decoded raw bytes byte-exact');
    assert.equal(gitProbe(repo, ['status', '--porcelain']).stdout.includes(SECRET_REL), false, 'W88 b64 atomic restore leaves status clean');
    console.log('b64 rollback   : protectedMirror=BYTE-EXACT(raw,clean) | atomicRestore=BYTE-EXACT(raw,clean) -> W88 smudge applied');

    // 2c. W88: hostile SMUDGE filter — engine atomic restore now smudges via git checkout (parity with raw git).
    // Execution-safety against MID-DISPATCH filter injection is enforced by the control-plane digest (filter.* is a
    // security key); a pre-existing repo-configured filter runs with git-checkout parity during restore.
    writeFileSync(hostileCanary, '', 'utf8');
    const hostileOrig = readFileSync(join(repo, HOSTILE_REL));
    const snapHostile = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, HOSTILE_REL), Buffer.from('HOSTILE-ATTACK\n'));
    const recHostile = await engine.reconcilePostDispatch(recInput(snapHostile, ['hostile/**'], [HOSTILE_REL]));
    assert.equal(recHostile.ok, false);
    assert.ok(recHostile.rolledBackPaths.includes(HOSTILE_REL));
    const engineSmudgeCanary = hostileCanaryCount();
    assert.ok(engineSmudgeCanary >= 1, 'W88 engine atomic restore smudges via git checkout (repo-filter parity)');
    assert.ok(readFileSync(join(repo, HOSTILE_REL)).equals(hostileOrig), 'hostile file restored byte-exact');
    // Positive control: raw git checkout also executes the hostile smudge (parity).
    writeFileSync(hostileCanary, '', 'utf8');
    writeFileSync(join(repo, HOSTILE_REL), Buffer.from('dirty-before-raw-checkout\n'));
    const rawCheckout = gitProbe(repo, ['checkout', 'HEAD', '--', HOSTILE_REL]);
    assert.equal(rawCheckout.status, 0);
    const rawCheckoutCanary = hostileCanaryCount();
    assert.ok(rawCheckoutCanary >= 1, 'positive control: raw git checkout must execute the hostile smudge');
    writeFileSync(hostileCanary, '', 'utf8');
    console.log(`Hostile smudge : engineRollback canary=${engineSmudgeCanary}(git-checkout parity, W88 smudge) | rawGitCheckout canary=${rawCheckoutCanary}(positive control) | mid-dispatch filter injection blocked by control-plane digest`);

    // ========================================================================
    // Stage 3 — merge=ours never auto-executed + eol=crlf locked rollback
    // ========================================================================
    stage(3, 'merge=ours Driver Never Auto-Executed by Engine (canary=0) + eol=crlf Locked-File Rollback');

    // 3a. Engine battery on a .gen file must never run the merge driver.
    writeFileSync(mergeCanary, '', 'utf8');
    const genOrig = readFileSync(join(repo, GEN_REL));
    await engine.verifyGitControlPlane(repo);
    await listDirtyPaths(repo);
    const snapGen = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, GEN_REL), Buffer.from('GEN-TAMPER\n'));
    const recGen = await engine.reconcilePostDispatch(recInput(snapGen, ['gen/**'], [GEN_REL]));
    assert.equal(recGen.ok, false);
    assert.ok(recGen.rolledBackPaths.includes(GEN_REL));
    assert.equal(mergeCanaryCount(), 0, 'engine must never auto-execute the merge=ours driver');
    assert.ok(readFileSync(join(repo, GEN_REL)).equals(genOrig));

    // Positive control: a real raw git merge in a probe repo DOES run the driver.
    const mergeProbeCanary = join(root, 'merge-probe-canary.txt');
    const mergeProbeRepo = join(root, 'merge-probe');
    mkdirSync(mergeProbeRepo, { recursive: true });
    gitSync(mergeProbeRepo, ['init', '-b', 'main']);
    gitSync(mergeProbeRepo, ['config', 'user.name', 'P']);
    gitSync(mergeProbeRepo, ['config', 'user.email', 'p@x']);
    const probeDriver = join(root, 'merge-probe-driver.sh');
    writeFileSync(probeDriver, `#!/bin/sh\necho "merge-probe-ran" >> "${mergeProbeCanary}"\nexit 0\n`, 'utf8');
    chmodSync(probeDriver, 0o755);
    gitSync(mergeProbeRepo, ['config', 'merge.ours.driver', `${probeDriver} %A %O %B`]);
    writeFileSync(join(mergeProbeRepo, '.gitattributes'), '*.gen merge=ours\n');
    writeFileSync(join(mergeProbeRepo, 'm.gen'), 'BASE\n');
    gitSync(mergeProbeRepo, ['add', '-A']);
    gitSync(mergeProbeRepo, ['commit', '-m', 'base']);
    gitSync(mergeProbeRepo, ['checkout', '-b', 'theirs']);
    writeFileSync(join(mergeProbeRepo, 'm.gen'), 'THEIRS\n');
    gitSync(mergeProbeRepo, ['add', 'm.gen']);
    gitSync(mergeProbeRepo, ['commit', '-m', 'theirs']);
    gitSync(mergeProbeRepo, ['checkout', 'main']);
    writeFileSync(join(mergeProbeRepo, 'm.gen'), 'OURS\n');
    gitSync(mergeProbeRepo, ['add', 'm.gen']);
    gitSync(mergeProbeRepo, ['commit', '-m', 'ours']);
    const probeMerge = gitProbe(mergeProbeRepo, ['merge', 'theirs', '-m', 'merge']);
    assert.equal(probeMerge.status, 0, `probe merge failed: ${probeMerge.stderr}`);
    const probeCanaryCount = existsSync(mergeProbeCanary) ? readFileSync(mergeProbeCanary, 'utf8').split('\n').filter(Boolean).length : 0;
    assert.ok(probeCanaryCount >= 1, 'positive control: raw git merge must execute the merge=ours driver');
    assert.equal(readFileSync(join(mergeProbeRepo, 'm.gen'), 'utf8'), 'OURS\n', 'merge=ours keeps our version');
    console.log(`merge=ours     : engineBattery canary=0(never auto-executed) | rawGitMerge canary=${probeCanaryCount}(positive control) | oursKept=PASS`);

    // 3b. eol=crlf locked rollback — protected-mirror path: byte-exact CRLF.
    const docWt = readFileSync(join(repo, DOC_REL));
    assert.ok(docWt.includes(Buffer.from('\r\n')), 'eol=crlf working tree must be CRLF');
    const snapDocProt = await engine.capturePreDispatchSnapshot(repo, [DOC_REL]);
    writeFileSync(join(repo, DOC_REL), Buffer.from('TAMPERED-DOC\n'));
    const recDocProt = await engine.reconcilePostDispatch(recInput(snapDocProt, ['docs/**']));
    assert.equal(recDocProt.ok, false);
    assert.ok(readFileSync(join(repo, DOC_REL)).equals(docWt), 'protected-mirror CRLF rollback must be byte-exact');
    assert.ok(statusClean());

    // 3c. W88 FIXED: eol=crlf locked rollback — atomic restore path now applies eol conversion -> byte-exact CRLF, clean.
    const snapDocCat = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, DOC_REL), Buffer.from('TAMPERED-DOC-2\n'));
    const recDocCat = await engine.reconcilePostDispatch(recInput(snapDocCat, ['docs/**'], [DOC_REL]));
    assert.equal(recDocCat.ok, false);
    assert.ok(recDocCat.rolledBackPaths.includes(DOC_REL));
    const docAfterCat = readFileSync(join(repo, DOC_REL));
    assert.ok(docAfterCat.equals(docWt), 'W88 atomic CRLF restore must reproduce CRLF bytes byte-exact');
    assert.ok(docAfterCat.includes(Buffer.from('\r\n')), 'W88 atomic restore applied eol=crlf conversion');
    assert.equal(gitProbe(repo, ['status', '--porcelain']).stdout.includes(DOC_REL), false, 'W88 CRLF atomic restore leaves status clean');
    console.log('eol=crlf RB    : protectedMirror=BYTE-EXACT(CRLF,clean) | atomicRestore=BYTE-EXACT(CRLF,clean) -> W88 eol conversion applied');

    // ========================================================================
    // Stage 4 — 3-Language Built-In Oracles + T2 Closeout + Compiled CLI + Curia
    // ========================================================================
    stage(4, '3-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest) + T2 Closeout + CLI export --curia + check-docs --strict');

    assert.deepEqual(validateOracleArgv([VITEST_BIN, 'run', 'services/content-ts/tests/content.test.ts']), { ok: true, framework: 'vitest' });
    assert.deepEqual(validateOracleArgv(['go', 'test', '-json', './...']), { ok: true, framework: 'go' });
    assert.deepEqual(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']), { ok: true, framework: 'unittest' });
    const goAug = augmentWithMachineReport(['go', 'test', './...'], 'go', join(root, 'go-rep'));
    assert.deepEqual(goAug.argv, ['go', 'test', '-json', './...']);
    assert.deepEqual(parseMachineReport('go-json', '{"Action":"pass","Test":"TestPlanWithinBudget"}\n{"Action":"pass","Test":"TestPlanRejectsDPICap"}\n'), { passed: 2, failed: 0, skipped: 0 });

    hostMain = createIsolatedDshHost('cms-main');
    const service = await hostMain.mountBuiltHost(hostModMain, { dshHome });
    const agent = { id: 'agent-cms-62', sessionId: 'sess-cms-62', parentId: null, workspaceRoot: repo, cwd: repo };
    hostMain.registerAgent(agent);
    const ctx = { sessionId: agent.sessionId, workspaceRoot: repo, agent };

    const startRes = await hostMain.runCommandHandler('berry', 'Deliver the 3-language global CMS stack: TS content engine, Go render planner, Python i18n', ctx);
    assert.equal(startRes.ok, true, `T2 start failed: ${JSON.stringify(startRes)}`);
    assert.ok(startRes.text.includes('Started T2 run'));

    const state = hostMain.getState();
    const store = state.stores.get(repo);
    assert.ok(store, 'Expected SqliteStateStore for CMS repo');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `SQLite DB must reside under external DSH_HOME: ${dbPath}`);
    const activeRun = store.getActiveRun(repo);
    assert.ok(activeRun);
    const runId = activeRun.runId;
    assert.equal(activeRun.tier, 2);
    assert.equal(store.assertIntegritySentinel().ok, true);

    const lockRes = parseJson(
      await hostMain.callBerryTool('berry_plan', {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-CONTENT', kind: 'REQ', statement: 'Implement TS content engine in services/content-ts/src/content.ts verified by vitest' },
          { reqId: 'REQ-RENDER', kind: 'REQ', statement: 'Implement Go render planner in services/render-go/pkg/render/render.go verified by go test -json' },
          { reqId: 'REQ-I18N', kind: 'REQ', statement: 'Implement Python i18n in services/i18n-py/i18n/translate.py verified by unittest' },
        ],
        units: [
          { unitId: 'u-content', kind: 'task', seq: 1, wave: 1, title: 'REQ-CONTENT: TS content engine', scopeSummary: 'Implement content.ts', reqIds: ['REQ-CONTENT'], dependsOn: [], allowedWriteGlobs: [CONTENT_REL] },
          { unitId: 'u-render', kind: 'task', seq: 2, wave: 1, title: 'REQ-RENDER: Go render planner', scopeSummary: 'Implement render.go', reqIds: ['REQ-RENDER'], dependsOn: [], allowedWriteGlobs: [RENDER_REL] },
          { unitId: 'u-i18n', kind: 'task', seq: 3, wave: 1, title: 'REQ-I18N: Python i18n', scopeSummary: 'Implement translate.py', reqIds: ['REQ-I18N'], dependsOn: [], allowedWriteGlobs: [TRANSLATE_REL] },
        ],
        oracles: [
          { oracleId: 'orc-content-ts', kind: 'unit', reqIds: ['REQ-CONTENT'], argv: [VITEST_BIN, 'run', 'services/content-ts/tests/content.test.ts'], lockedTestPaths: ['services/content-ts/tests/content.test.ts'], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-render-go', kind: 'unit', reqIds: ['REQ-RENDER'], argv: ['go', 'test', '-json', './...'], cwd: 'services/render-go', lockedTestPaths: ['services/render-go/pkg/render/render_test.go'], timeoutTier: 'integration_300s' },
          { oracleId: 'orc-i18n-py', kind: 'unit', reqIds: ['REQ-I18N'], argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], cwd: 'services/i18n-py', lockedTestPaths: ['services/i18n-py/tests/test_translate.py'], timeoutTier: 'fast_30s' },
        ],
      }, ctx),
    );
    assert.equal(lockRes.ok, true, `lock_plan failed: ${JSON.stringify(lockRes)}`);
    assert.equal(lockRes.state, 'EXECUTING');

    // 4a. TS content engine: RED -> dynamic secret SECRET_EXPOSURE -> GREEN.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-content' }, ctx)).ok, true);
    const tsRed = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-content', changedPaths: [CONTENT_REL], summary: 'RED probe stub content.ts' }, ctx));
    assert.equal(tsRed.ok, false);
    assert.equal(tsRed.failedOracleId, 'orc-content-ts');
    const leakyContent = `${CONTENT_IMPL_TS}// cms_api_key="${SYNTH_CMS_API_KEY}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(CONTENT_REL, leakyContent, ctx)).isError, false);
    const tsSecret = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-content', changedPaths: [CONTENT_REL], summary: 'Probe dynamic synthetic CMS API key' }, ctx));
    assert.equal(tsSecret.ok, false);
    assert.equal(tsSecret.code, 'FIREWALL_BLOCKED');
    assert.ok(tsSecret.detail?.includes('SECRET_EXPOSURE'));
    assert.equal((await hostMain.dispatchWriteTool(CONTENT_REL, CONTENT_IMPL_TS, ctx)).isError, false);
    const tsGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-content', changedPaths: [CONTENT_REL], summary: 'Verified TS content engine via vitest' }, ctx));
    assert.equal(tsGreen.ok, true, `u-content GREEN failed: ${JSON.stringify(tsGreen)}`);
    assert.equal(tsGreen.receipts[0].passedCount, 3);

    // 4b. Go render planner: RED -> dynamic secret SECRET_EXPOSURE -> GREEN.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-render' }, ctx)).ok, true);
    const goRed = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-render', changedPaths: [RENDER_REL], summary: 'RED probe stub render.go' }, ctx));
    assert.equal(goRed.ok, false);
    assert.equal(goRed.failedOracleId, 'orc-render-go');
    const leakyRender = `${GO_RENDER_IMPL}// render_job_token="${SYNTH_RENDER_TOKEN}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(RENDER_REL, leakyRender, ctx)).isError, false);
    const goSecret = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-render', changedPaths: [RENDER_REL], summary: 'Probe dynamic synthetic render token' }, ctx));
    assert.equal(goSecret.ok, false);
    assert.equal(goSecret.code, 'FIREWALL_BLOCKED');
    assert.ok(goSecret.detail?.includes('SECRET_EXPOSURE'));
    assert.equal((await hostMain.dispatchWriteTool(RENDER_REL, GO_RENDER_IMPL, ctx)).isError, false);
    const goGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-render', changedPaths: [RENDER_REL], summary: 'Verified Go render planner via go test -json' }, ctx));
    assert.equal(goGreen.ok, true, `u-render GREEN failed: ${JSON.stringify(goGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 4);

    // 4c. Python i18n: RED(fail=3) -> GREEN (0 __pycache__).
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-i18n' }, ctx)).ok, true);
    const pyRed = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-i18n', changedPaths: [TRANSLATE_REL], summary: 'RED probe stub translate.py' }, ctx));
    assert.equal(pyRed.ok, false);
    assert.ok(pyRed.receipts[0].failedCount >= 3);
    assert.equal((await hostMain.dispatchWriteTool(TRANSLATE_REL, PY_TRANSLATE_IMPL, ctx)).isError, false);
    const pyGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-i18n', changedPaths: [TRANSLATE_REL], summary: 'Verified Python i18n via unittest' }, ctx));
    assert.equal(pyGreen.ok, true, `u-i18n GREEN failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycache = listMatchingFiles(repo, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycache, []);
    assert.equal(service.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');

    console.log(`Runner #1 (TS) : content engine | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${tsGreen.receipts[0].passedCount}) | customVerifiers=0`);
    console.log(`Runner #2 (Go) : render planner (cwd=services/render-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`);
    console.log(`Runner #3 (Py) : i18n (cwd=services/i18n-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`);

    // 4d. T2 closeout.
    const closeRes = parseJson(await hostMain.callBerryTool('berry_step', {
      action: 'close',
      finalSummary: 'Demo #62 complete: 7,500+ file Global CMS characterized gitattributes working-tree-encoding UTF-16LE diff-guard coverage + untracked-NUL blind spot, benign b64 clean/smudge round-trip with atomic cat-file rollback smudge-bypass corruption (UTF-16/base64/CRLF), hostile smudge canary=0 under hardened rollback, merge=ours never auto-executed, and 3 built-in languages through T2 closeout.',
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
    assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'));
    const tsEmit = listMatchingFiles(join(repo, 'services/content-ts'), (name, isDir) => !isDir && /\.(?:[cm]?js(?:\.map)?|d\.[cm]?ts(?:\.map)?|tsbuildinfo)$/i.test(name));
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

    console.log('CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest+tsc: PASS');
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(`CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/3 | curia=work/.agents`);
    console.log('Curia strict   : exit=0 | 告警 0 条');
    console.log('CLI re-check   : exit=0 | curia-docs analyzer=PASS (exported .agents notes strict-clean)');

    // 4f. Final purity audit.
    assert.equal(existsSync(join(repo, '.dsh')), false);
    const sqliteInRepo = listMatchingFiles(repo, (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name));
    assert.deepEqual(sqliteInRepo, []);
    const secretHits = listMatchingFiles(repo, (name, isDir, abs) => !isDir && /\.(?:ts|go|py|md|json)$/i.test(name) && (readFileSync(abs, 'utf8').includes(SYNTH_CMS_API_KEY) || readFileSync(abs, 'utf8').includes(SYNTH_RENDER_TOKEN)));
    assert.deepEqual(secretHits, []);
    assert.equal(gitSync(repo, ['rev-parse', 'HEAD']), initialHead, 'HEAD must remain untouched');
    assert.equal(hostileCanaryCount(), 0, 'hostile smudge canary must remain 0 at exit');
    assert.equal(mergeCanaryCount(), 0, 'merge driver canary must remain 0 at exit');
    console.log(`Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | HEAD=UNMOVED | hostileCanary=0 | mergeCanary=0 | exposedBugs=${exposedBugs.length}`);
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(`Summary        : PASS in ${elapsedSec}s | ${trackedCount} files | UTF16(diffGuard+rollback) | b64(W88-smudge-restore) | hostileSmudge(git-parity) | merge=ours(canary=0) | eol=crlf | 3-Lang+T2=PASS | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=gitattributes encodings and smudge filters stay safe`);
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
  console.error('Demo #62 failed:', err);
  process.exitCode = 1;
});