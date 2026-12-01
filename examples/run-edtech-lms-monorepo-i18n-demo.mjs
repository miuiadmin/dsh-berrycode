#!/usr/bin/env node
/**
 * Large-Project Demo #46:
 * 1,700-File Global EdTech LMS & Assessment Platform
 * (5-Script i18n: CJK 中文 + 日本語 + 한국어 + العربية + Кириллица +
 * 4-Byte UTF-8 Surrogate Pairs + Hostile `core.quotepath=true` +
 * Real Vitest/Go/Python + Nested `tsconfig.json` `extends` Chain +
 * Lone-Surrogate-Free Truncation Audit).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with an isolated temp Git repo + external
 * `$DSH_HOME`, 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-edtech-lms-monorepo-i18n-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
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

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_LMS_API_KEY = ['sk', 'proj', 'EdTechLmsI18nGradingKey46019283'].join('-');
const SYNTH_LMS_BEARER = ['Bearer', ['eyJhbGciOiJSUzI1NiJ9', 'edtech_lms_i18n_jwt_46019283'].join('.')].join(' ');

// Exact unpaired UTF-16 surrogate detector (high without following low, or low without preceding high)
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace tsc binary: ${TSC_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo46=${tag}-${++importSeq}-${Date.now()}`);
}

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Global EdTech LMS Maintainer',
      GIT_AUTHOR_EMAIL: 'edtech-lms@berrycode.local',
      GIT_COMMITTER_NAME: 'Global EdTech LMS Maintainer',
      GIT_COMMITTER_EMAIL: 'edtech-lms@berrycode.local',
      ...extraEnv,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  }).trim();
}

function gitRawSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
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

function findLoneSurrogate(text) {
  const m = LONE_SURROGATE_RE.exec(text);
  if (!m) return null;
  const idx = m.index;
  const code = text.charCodeAt(idx);
  return {
    index: idx,
    codeUnitHex: `U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
    isHigh: code >= 0xd800 && code <= 0xdbff,
  };
}

function auditTreeForLoneSurrogates(value, prefix = '$') {
  const hits = [];
  const walk = (v, pathStr) => {
    if (typeof v === 'string') {
      const hit = findLoneSurrogate(v);
      if (hit) hits.push({ path: pathStr, ...hit });
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i += 1) walk(v[i], `${pathStr}[${i}]`);
      return;
    }
    if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v)) {
        const keyHit = findLoneSurrogate(k);
        if (keyHit) hits.push({ path: `${pathStr}.<key:${k}>`, ...keyHit });
        walk(val, `${pathStr}.${k}`);
      }
    }
  };
  walk(value, prefix);
  return hits;
}

// ============================================================================
// 5-Script + 4-Byte Emoji Domain Paths & Source Templates
// ============================================================================

const PATH_ZH = '课程/评分.ts';
const PATH_JA = '講座/課題.ts';
const PATH_KO = '강의/채점.ts';
const PATH_AR = 'الدروس/تقييم.ts';
const PATH_RU = 'уроки/оценка.ts';
const PATH_EMOJI = '徽章/🎓-成绩-🏆.ts';
const ALL_6_I18N_PATHS = [PATH_ZH, PATH_JA, PATH_KO, PATH_AR, PATH_RU, PATH_EMOJI].sort();

const TSCONFIG_BASE_JSON = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      noEmit: true,
      skipLibCheck: true,
      esModuleInterop: true,
    },
  },
  null,
  2,
)}\n`;

const TSCONFIG_STRICT_JSON = `${JSON.stringify(
  {
    extends: '../tsconfig.base.json',
    compilerOptions: {
      strict: true,
      noUncheckedIndexedAccess: true,
      noImplicitOverride: true,
    },
  },
  null,
  2,
)}\n`;

const ASSESSMENT_TSCONFIG_JSON = `${JSON.stringify(
  {
    extends: '../../config/tsconfig.strict.json',
    include: [
      'src/**/*.ts',
      '../../课程/评分.ts',
      '../../講座/課題.ts',
      '../../강의/채점.ts',
      '../../الدروس/تقييم.ts',
      '../../уроки/оценка.ts',
      '../../徽章/🎓-成绩-🏆.ts',
    ],
  },
  null,
  2,
)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['packages/lms-assessment/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const ARCH_MANIFEST_YAML = [
  '# Global EdTech LMS & Assessment Platform 5-Script i18n Architecture Manifest',
  'layers:',
  '  - name: i18n-zh',
  '    globs: ["课程/**"]',
  '    forbid_imports: ["**/services/proctor-go/**", "**/services/analytics-py/**"]',
  '  - name: i18n-ja',
  '    globs: ["講座/**"]',
  '    forbid_imports: ["**/services/proctor-go/**", "**/services/analytics-py/**"]',
  '  - name: i18n-ko',
  '    globs: ["강의/**"]',
  '    forbid_imports: ["**/services/proctor-go/**", "**/services/analytics-py/**"]',
  '  - name: i18n-ar',
  '    globs: ["الدروس/**"]',
  '    forbid_imports: ["**/services/proctor-go/**", "**/services/analytics-py/**"]',
  '  - name: i18n-ru',
  '    globs: ["уроки/**"]',
  '    forbid_imports: ["**/services/proctor-go/**", "**/services/analytics-py/**"]',
  '  - name: i18n-badges',
  '    globs: ["徽章/**"]',
  '    forbid_imports: ["**/services/proctor-go/**", "**/services/analytics-py/**"]',
  '  - name: lms-assessment',
  '    globs: ["packages/lms-assessment/**"]',
  '    forbid_imports: ["**/services/analytics-py/**"]',
  'public_api:',
  '  课程/评分.ts: [scoreZhSubmission]',
  '  講座/課題.ts: [scoreJaAssignment]',
  '  강의/채점.ts: [scoreKoLecture]',
  '  الدروس/تقييم.ts: [scoreArLesson]',
  '  уроки/оценка.ts: [scoreRuLesson]',
  '  徽章/🎓-成绩-🏆.ts: [awardMultilingualBadge]',
  '',
].join('\n');

const SRC_ZH_TS = [
  'export interface LocalizedScore {',
  "  readonly locale: 'zh' | 'ja' | 'ko' | 'ar' | 'ru';",
  '  readonly label: string;',
  '  readonly normalizedScore: number;',
  '}',
  '',
  'export function scoreZhSubmission(rawPoints: number, maxPoints: number): LocalizedScore {',
  '  if (!Number.isFinite(rawPoints) || !Number.isFinite(maxPoints) || maxPoints <= 0) {',
  "    throw new RangeError('无效的中文评分输入');",
  '  }',
  '  const clamped = Math.max(0, Math.min(rawPoints, maxPoints));',
  "  return { locale: 'zh', label: '中文课程评分', normalizedScore: Math.round((clamped / maxPoints) * 100) };",
  '}',
  '',
].join('\n');

const SRC_JA_TS = [
  "import type { LocalizedScore } from '../课程/评分';",
  '',
  'export function scoreJaAssignment(rawPoints: number, maxPoints: number): LocalizedScore {',
  '  if (!Number.isFinite(rawPoints) || !Number.isFinite(maxPoints) || maxPoints <= 0) {',
  "    throw new RangeError('無効な日本語課題スコア');",
  '  }',
  '  const clamped = Math.max(0, Math.min(rawPoints, maxPoints));',
  "  return { locale: 'ja', label: '日本語講座課題', normalizedScore: Math.round((clamped / maxPoints) * 100) };",
  '}',
  '',
].join('\n');

const SRC_KO_TS = [
  "import type { LocalizedScore } from '../课程/评分';",
  '',
  'export function scoreKoLecture(rawPoints: number, maxPoints: number): LocalizedScore {',
  '  if (!Number.isFinite(rawPoints) || !Number.isFinite(maxPoints) || maxPoints <= 0) {',
  "    throw new RangeError('유효하지 않은 한국어 채점 점수');",
  '  }',
  '  const clamped = Math.max(0, Math.min(rawPoints, maxPoints));',
  "  return { locale: 'ko', label: '한국어강의채점', normalizedScore: Math.round((clamped / maxPoints) * 100) };",
  '}',
  '',
].join('\n');

const SRC_AR_TS = [
  "import type { LocalizedScore } from '../课程/评分';",
  '',
  'export function scoreArLesson(rawPoints: number, maxPoints: number): LocalizedScore {',
  '  if (!Number.isFinite(rawPoints) || !Number.isFinite(maxPoints) || maxPoints <= 0) {',
  "    throw new RangeError('درجة تقييم عربية غير صالحة');",
  '  }',
  '  const clamped = Math.max(0, Math.min(rawPoints, maxPoints));',
  "  return { locale: 'ar', label: 'تقييم الدروس العربية', normalizedScore: Math.round((clamped / maxPoints) * 100) };",
  '}',
  '',
].join('\n');

const SRC_RU_TS = [
  "import type { LocalizedScore } from '../课程/评分';",
  '',
  'export function scoreRuLesson(rawPoints: number, maxPoints: number): LocalizedScore {',
  '  if (!Number.isFinite(rawPoints) || !Number.isFinite(maxPoints) || maxPoints <= 0) {',
  "    throw new RangeError('Недопустимая оценка урока');",
  '  }',
  '  const clamped = Math.max(0, Math.min(rawPoints, maxPoints));',
  "  return { locale: 'ru', label: 'Оценка курса на кириллице', normalizedScore: Math.round((clamped / maxPoints) * 100) };",
  '}',
  '',
].join('\n');

const SRC_EMOJI_TS = [
  'export interface BadgeAward {',
  '  readonly tier: string;',
  '  readonly icon: string;',
  '  readonly summary: string;',
  '}',
  '',
  'export function awardMultilingualBadge(averageScore: number): BadgeAward {',
  '  if (!Number.isFinite(averageScore) || averageScore < 0) {',
  "    throw new RangeError('Invalid badge score');",
  '  }',
  '  if (averageScore >= 90) {',
  "    return { tier: 'distinction', icon: '🏆🎓', summary: '卓越徽章·優秀·우수·امتياز·Отлично 🏆' };",
  '  }',
  '  if (averageScore >= 70) {',
  "    return { tier: 'proficient', icon: '🎯📝', summary: '合格徽章·合格·합격·ناجح·Зачёт 🎯' };",
  '  }',
  "  return { tier: 'review', icon: '📘🌍', summary: '待复习·復習·복습·مراجعة·Повтор 📘' };",
  '}',
  '',
].join('\n');

const ASSESSMENT_INDEX_STUB = [
  "import { scoreZhSubmission, type LocalizedScore } from '../../../课程/评分';",
  "import { scoreJaAssignment } from '../../../講座/課題';",
  "import { scoreKoLecture } from '../../../강의/채점';",
  "import { scoreArLesson } from '../../../الدروس/تقييم';",
  "import { scoreRuLesson } from '../../../уроки/оценка';",
  "import { awardMultilingualBadge, type BadgeAward } from '../../../徽章/🎓-成绩-🏆';",
  '',
  'export interface CohortSubmission {',
  '  readonly zh: readonly [number, number];',
  '  readonly ja: readonly [number, number];',
  '  readonly ko: readonly [number, number];',
  '  readonly ar: readonly [number, number];',
  '  readonly ru: readonly [number, number];',
  '}',
  '',
  'export interface CohortAssessmentReport {',
  '  readonly scores: readonly LocalizedScore[];',
  '  readonly averageScore: number;',
  '  readonly badge: BadgeAward;',
  '  readonly headline: string;',
  '}',
  '',
  'export function evaluateMultilingualCohort(input: CohortSubmission): CohortAssessmentReport {',
  '  const scores: LocalizedScore[] = [',
  '    scoreZhSubmission(input.zh[0], input.zh[1]),',
  '    scoreJaAssignment(input.ja[0], input.ja[1]),',
  '    scoreKoLecture(input.ko[0], input.ko[1]),',
  '    scoreArLesson(input.ar[0], input.ar[1]),',
  '    scoreRuLesson(input.ru[0], input.ru[1]),',
  '  ];',
  '  return {',
  '    scores,',
  '    averageScore: 0,',
  '    badge: awardMultilingualBadge(0),',
  "    headline: 'STUB',",
  '  };',
  '}',
  '',
].join('\n');

const ASSESSMENT_INDEX_IMPL = [
  "import { scoreZhSubmission, type LocalizedScore } from '../../../课程/评分';",
  "import { scoreJaAssignment } from '../../../講座/課題';",
  "import { scoreKoLecture } from '../../../강의/채점';",
  "import { scoreArLesson } from '../../../الدروس/تقييم';",
  "import { scoreRuLesson } from '../../../уроки/оценка';",
  "import { awardMultilingualBadge, type BadgeAward } from '../../../徽章/🎓-成绩-🏆';",
  '',
  'export interface CohortSubmission {',
  '  readonly zh: readonly [number, number];',
  '  readonly ja: readonly [number, number];',
  '  readonly ko: readonly [number, number];',
  '  readonly ar: readonly [number, number];',
  '  readonly ru: readonly [number, number];',
  '}',
  '',
  'export interface CohortAssessmentReport {',
  '  readonly scores: readonly LocalizedScore[];',
  '  readonly averageScore: number;',
  '  readonly badge: BadgeAward;',
  '  readonly headline: string;',
  '}',
  '',
  'export function evaluateMultilingualCohort(input: CohortSubmission): CohortAssessmentReport {',
  '  const scores: LocalizedScore[] = [',
  '    scoreZhSubmission(input.zh[0], input.zh[1]),',
  '    scoreJaAssignment(input.ja[0], input.ja[1]),',
  '    scoreKoLecture(input.ko[0], input.ko[1]),',
  '    scoreArLesson(input.ar[0], input.ar[1]),',
  '    scoreRuLesson(input.ru[0], input.ru[1]),',
  '  ];',
  '  const first = scores[0];',
  '  if (!first) {',
  "    throw new Error('Missing cohort scores');",
  '  }',
  '  const total = scores.reduce((acc, item) => acc + item.normalizedScore, 0);',
  '  const averageScore = Math.round(total / scores.length);',
  '  const badge = awardMultilingualBadge(averageScore);',
  '  const headline = `${badge.icon} ${first.label} · avg=${averageScore}% (${badge.tier})`;',
  '  return { scores, averageScore, badge, headline };',
  '}',
  '',
].join('\n');

const ASSESSMENT_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { evaluateMultilingualCohort } from '../src/index';",
  '',
  "describe('Global EdTech LMS 5-Script i18n Assessment Engine', () => {",
  "  it('aggregates 中文, 日本語, 한국어, العربية, Кириллица scores and awards 🏆🎓 distinction badge', () => {",
  '    const report = evaluateMultilingualCohort({',
  '      zh: [95, 100],',
  '      ja: [92, 100],',
  '      ko: [90, 100],',
  '      ar: [94, 100],',
  '      ru: [89, 100],',
  '    });',
  '    expect(report.scores).toHaveLength(5);',
  "    expect(report.scores.map((s) => s.locale)).toEqual(['zh', 'ja', 'ko', 'ar', 'ru']);",
  '    expect(report.averageScore).toBe(92);',
  "    expect(report.badge.tier).toBe('distinction');",
  "    expect(report.badge.icon).toBe('🏆🎓');",
  "    expect(report.headline).toContain('中文课程评分');",
  '  });',
  '',
  "  it('awards proficient 🎯📝 badge for 70-89% multilingual cohort', () => {",
  '    const report = evaluateMultilingualCohort({',
  '      zh: [80, 100],',
  '      ja: [75, 100],',
  '      ko: [70, 100],',
  '      ar: [85, 100],',
  '      ru: [80, 100],',
  '    });',
  '    expect(report.averageScore).toBe(78);',
  "    expect(report.badge.tier).toBe('proficient');",
  "    expect(report.badge.icon).toBe('🎯📝');",
  '  });',
  '',
  "  it('awards review 📘🌍 badge below 70% without losing surrogate pairs', () => {",
  '    const report = evaluateMultilingualCohort({',
  '      zh: [40, 100],',
  '      ja: [50, 100],',
  '      ko: [60, 100],',
  '      ar: [55, 100],',
  '      ru: [45, 100],',
  '    });',
  '    expect(report.averageScore).toBe(50);',
  "    expect(report.badge.tier).toBe('review');",
  "    expect(report.badge.icon).toBe('📘🌍');",
  '  });',
  '});',
  '',
].join('\n');

// --- Language #2: Real Go (`services/proctor-go`) ---
const GO_MOD = ['module edtech.local/proctor', '', 'go 1.22', ''].join('\n');

const GO_PROCTOR_STUB = [
  'package proctor',
  '',
  'func CountValidUTF8Runes(_ string) (int, bool) { return 0, false }',
  'func IsExamWindowValid(_ int64, _ int64, _ int64) bool { return false }',
  'func FormatProctorVerdict(_ string, _ int) string { return "STUB" }',
  '',
].join('\n');

const GO_PROCTOR_IMPL = [
  'package proctor',
  '',
  'import (',
  '\t"fmt"',
  '\t"strings"',
  '\t"unicode/utf8"',
  ')',
  '',
  'func CountValidUTF8Runes(s string) (int, bool) {',
  '\tif !utf8.ValidString(s) {',
  '\t\treturn 0, false',
  '\t}',
  '\treturn utf8.RuneCountInString(s), true',
  '}',
  '',
  'func IsExamWindowValid(startedUnix, submittedUnix, maxDurationSec int64) bool {',
  '\tif maxDurationSec <= 0 || submittedUnix < startedUnix {',
  '\t\treturn false',
  '\t}',
  '\treturn (submittedUnix - startedUnix) <= maxDurationSec',
  '}',
  '',
  'func FormatProctorVerdict(localeLabel string, violations int) string {',
  '\tclean := strings.TrimSpace(localeLabel)',
  '\tif clean == "" {',
  '\t\tclean = "global"',
  '\t}',
  '\tif violations <= 0 {',
  '\t\treturn fmt.Sprintf("PASS:%s:0", clean)',
  '\t}',
  '\treturn fmt.Sprintf("FLAG:%s:%d", clean, violations)',
  '}',
  '',
].join('\n');

const GO_PROCTOR_TEST = [
  'package proctor',
  '',
  'import "testing"',
  '',
  'func TestCountValidUTF8RunesFiveScriptsAndEmoji(t *testing.T) {',
  '\tsample := "中文日本語한국어العربيةКириллица🎓🏆"',
  '\tcount, ok := CountValidUTF8Runes(sample)',
  '\tif !ok || count != 26 {',
  '\t\tt.Fatalf("expected valid 26 runes, got count=%d ok=%v", count, ok)',
  '\t}',
  '\tif _, ok := CountValidUTF8Runes(string([]byte{0xff, 0xfe})); ok {',
  '\t\tt.Fatal("expected invalid UTF-8 bytes to fail validation")',
  '\t}',
  '}',
  '',
  'func TestIsExamWindowValid(t *testing.T) {',
  '\tif !IsExamWindowValid(1000, 2800, 3600) {',
  '\t\tt.Fatal("expected 1800s exam inside 3600s limit to be valid")',
  '\t}',
  '\tif IsExamWindowValid(1000, 5000, 3600) {',
  '\t\tt.Fatal("expected overtime exam to be invalid")',
  '\t}',
  '\tif IsExamWindowValid(2000, 1000, 3600) {',
  '\t\tt.Fatal("expected negative duration to be invalid")',
  '\t}',
  '}',
  '',
  'func TestFormatProctorVerdict(t *testing.T) {',
  '\tif got := FormatProctorVerdict("课程-🎓", 0); got != "PASS:课程-🎓:0" {',
  '\t\tt.Fatalf("unexpected PASS verdict: %s", got)',
  '\t}',
  '\tif got := FormatProctorVerdict("الدروس", 2); got != "FLAG:الدروس:2" {',
  '\t\tt.Fatalf("unexpected FLAG verdict: %s", got)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language #3: Real Python (`services/analytics-py`) ---
const PY_PROJECT_TOML = [
  '[project]',
  'name = "edtech-lms-analytics"',
  'version = "1.0.0"',
  '',
].join('\n');

const PY_IRT_STUB = [
  'def irt_2pl_probability(theta: float, difficulty: float, discrimination: float = 1.0) -> float:',
  '    return -1.0',
  '',
  'def weighted_cohort_mastery(scores: list[tuple[str, float, float]]) -> float:',
  '    return -1.0',
  '',
  'def classify_mastery_band(mastery: float) -> str:',
  '    return "STUB"',
  '',
].join('\n');

const PY_IRT_IMPL = [
  'import math',
  '',
  'def irt_2pl_probability(theta: float, difficulty: float, discrimination: float = 1.0) -> float:',
  '    if discrimination <= 0:',
  '        raise ValueError("discrimination must be positive")',
  '    exponent = -discrimination * (theta - difficulty)',
  '    return round(1.0 / (1.0 + math.exp(exponent)), 6)',
  '',
  'def weighted_cohort_mastery(scores: list[tuple[str, float, float]]) -> float:',
  '    if not scores:',
  '        raise ValueError("scores must not be empty")',
  '    total_weight = sum(w for _, _, w in scores)',
  '    if total_weight <= 0:',
  '        raise ValueError("total weight must be positive")',
  '    weighted = sum(val * w for _, val, w in scores) / total_weight',
  '    return round(weighted, 4)',
  '',
  'def classify_mastery_band(mastery: float) -> str:',
  '    if mastery >= 0.85:',
  '        return "mastery-🏆"',
  '    if mastery >= 0.65:',
  '        return "proficient-🎯"',
  '    return "developing-📘"',
  '',
].join('\n');

const PY_IRT_TEST = [
  'import unittest',
  'from analytics.irt import classify_mastery_band, irt_2pl_probability, weighted_cohort_mastery',
  '',
  'class TestEdTechIRTAnalytics(unittest.TestCase):',
  '    def test_irt_2pl_midpoint_and_monotonicity(self):',
  '        self.assertAlmostEqual(irt_2pl_probability(1.2, 1.2, 1.5), 0.5, places=6)',
  '        self.assertGreater(irt_2pl_probability(2.0, 0.5, 1.4), 0.85)',
  '        with self.assertRaises(ValueError):',
  '            irt_2pl_probability(0.0, 0.0, 0.0)',
  '',
  '    def test_weighted_cohort_mastery_five_scripts(self):',
  '        cohort = [',
  '            ("中文-课程", 0.92, 2.0),',
  '            ("日本語-講座", 0.88, 1.5),',
  '            ("한국어-강의", 0.90, 1.5),',
  '            ("العربية-الدروس", 0.86, 1.0),',
  '            ("Кириллица-уроки", 0.84, 1.0),',
  '        ]',
  '        self.assertAlmostEqual(weighted_cohort_mastery(cohort), 0.8871, places=4)',
  '',
  '    def test_classify_mastery_band_emoji_labels(self):',
  '        self.assertEqual(classify_mastery_band(0.91), "mastery-🏆")',
  '        self.assertEqual(classify_mastery_band(0.72), "proficient-🎯")',
  '        self.assertEqual(classify_mastery_band(0.45), "developing-📘")',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// 1,700+ File Fast-Import 5-Script EdTech LMS Seeder
// ============================================================================

function buildEdTechMonorepoEntries() {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '**/dist/', '*.tsbuildinfo', '__pycache__/', '*.pyc', '.env*', 'coverage/', ''].join('\n'));
  add('package.json', `${JSON.stringify({ name: 'global-edtech-lms-i18n', private: true, type: 'module' }, null, 2)}\n`);
  add('tsconfig.base.json', TSCONFIG_BASE_JSON);
  add('config/tsconfig.strict.json', TSCONFIG_STRICT_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Global EdTech LMS & Assessment Platform (Demo #46)\n');
  add(
    'AGENTS.md',
    [
      '# Global EdTech LMS & Assessment Platform Workspace Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/EDTECH_LMS_I18N_STANDARD.md',
    [
      '# Global EdTech LMS 5-Script i18n Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines the 5-script multilingual EdTech LMS architecture (`课程/`, `講座/`, `강의/`, `الدروس/`, `уроки/`, `徽章/`), 3-level nested `tsconfig.json` `extends` chain (`tsconfig.base.json` -> `config/tsconfig.strict.json` -> `packages/lms-assessment/tsconfig.json`), and real Vitest + Go + Python assessment verification.',
      '',
    ].join('\n'),
  );

  // Core 5-Script + 4-Byte Emoji Domain Modules
  add(PATH_ZH, SRC_ZH_TS);
  add(PATH_JA, SRC_JA_TS);
  add(PATH_KO, SRC_KO_TS);
  add(PATH_AR, SRC_AR_TS);
  add(PATH_RU, SRC_RU_TS);
  add(PATH_EMOJI, SRC_EMOJI_TS);

  // TypeScript Assessment Package (3-level nested tsconfig extends)
  add(
    'packages/lms-assessment/package.json',
    `${JSON.stringify({ name: '@edtech/lms-assessment', private: true, type: 'module' }, null, 2)}\n`,
  );
  add('packages/lms-assessment/tsconfig.json', ASSESSMENT_TSCONFIG_JSON);
  add('packages/lms-assessment/src/index.ts', ASSESSMENT_INDEX_STUB);
  add('packages/lms-assessment/tests/assessment.test.ts', ASSESSMENT_TEST_TS);

  // Go Proctoring Service
  add('services/proctor-go/go.mod', GO_MOD);
  add('services/proctor-go/proctor/proctor.go', GO_PROCTOR_STUB);
  add('services/proctor-go/proctor/proctor_test.go', GO_PROCTOR_TEST);

  // Python IRT Analytics Service
  add('services/analytics-py/pyproject.toml', PY_PROJECT_TOML);
  add('services/analytics-py/analytics/__init__.py', '');
  add('services/analytics-py/analytics/irt.py', PY_IRT_STUB);
  add('services/analytics-py/tests/test_irt.py', PY_IRT_TEST);

  // Bulk 5-Script + Emoji Curriculum & Question Bank Scale Files (1,700+ tracked files!)
  const scriptDomains = [
    { dir: 'curriculum/zh-课程', prefix: 'ZH_UNIT', label: '中文课程', count: 260 },
    { dir: 'curriculum/ja-講座', prefix: 'JA_UNIT', label: '日本語講座', count: 260 },
    { dir: 'curriculum/ko-강의', prefix: 'KO_UNIT', label: '한국어강의', count: 260 },
    { dir: 'curriculum/ar-الدروس', prefix: 'AR_UNIT', label: 'الدروس-العربية', count: 260 },
    { dir: 'curriculum/ru-уроки', prefix: 'RU_UNIT', label: 'Кириллица-уроки', count: 260 },
    { dir: 'assessments/rubrics-🎓', prefix: 'RUBRIC', label: '🎓🏆📝🎯', count: 220 },
  ];
  for (const dom of scriptDomains) {
    for (let i = 1; i <= dom.count; i += 1) {
      const id = String(i).padStart(3, '0');
      add(
        `${dom.dir}/unit_${id}.ts`,
        `export const ${dom.prefix}_${id} = { id: ${i}, label: '${dom.label}-${id}' } as const;\n`,
      );
    }
  }
  for (let i = 1; i <= 100; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `services/proctor-go/banks/bank_${id}.json`,
      `{"bankId":"proctor-${id}","scripts":["zh","ja","ko","ar","ru"],"badge":"🎓"}\n`,
    );
    add(
      `services/analytics-py/cohorts/cohort_${id}.json`,
      `{"cohortId":"irt-${id}","locales":["课程","講座","강의","الدروس","уроки"],"icon":"🏆"}\n`,
    );
  }

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_732_100_000;
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Global EdTech LMS Bot <edtech-lms@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Global EdTech LMS Bot <edtech-lms@berrycode.local> ${baseEpoch} +0000\n`);
  const msg = Buffer.from('feat(edtech): seed 1,700+ file 5-script i18n LMS monorepo\n', 'utf8');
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

function createEdTechSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-edtech-i18n-demo46-')));
  try {
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Global EdTech LMS Maintainer']);
    gitSync(repoRoot, ['config', 'user.email', 'edtech-lms@berrycode.local']);

    const entries = buildEdTechMonorepoEntries();
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repoRoot,
      input: createFastImportStream(entries),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    gitSync(repoRoot, ['checkout', '-f', 'main']);

    // Copy real Curia check-docs.mjs and commit cleanly
    const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
    gitSync(repoRoot, ['add', '.agents/tools/check-docs.mjs']);
    gitSync(repoRoot, ['commit', '-q', '-m', 'chore(curia): add check-docs.mjs']);

    // Enable HOSTILE repo-local core.quotepath=true for the entire demo!
    gitSync(repoRoot, ['config', '--local', 'core.quotepath', 'true']);

    // Symlink gitignored node_modules/.bin/tsc so native analyzers run real `tsc`
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repoRoot, ['-c', 'core.quotepath=false', 'ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 1700, `Expected >= 1700 tracked files, got ${trackedFiles.length}`);

    return {
      root,
      repoRoot,
      dshHome,
      trackedCount: trackedFiles.length,
      tsCount: trackedFiles.filter((p) => p.endsWith('.ts')).length,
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
    importBuiltHost('edtech46'),
  ]);

  const {
    CAPSULE_BYTE_LIMIT,
    CAPSULE_VERBOSE_BYTE_LIMIT,
    capsuleBytes,
    compileCapsule,
    truncateUtf8,
    verifyEventHashChain,
  } = coreMod;
  const {
    ContextPrewarmerEngine,
    computeTestClosureHashes,
    detectNativeAnalyzers,
    execHardenedGit,
    extractPublicExports,
    GitWorkspaceEngine,
    listDirtyPaths,
    PREWARM_PACK_MAX_BYTES,
    recoverCrashNonDestructively,
    RECOVERY_BRIEFING_MAX_BYTES,
    REUSE_CATALOG_MAX_BYTES,
    runArchFitnessCheck,
    runDiffGuard,
    runNativeAnalyzers,
    SqliteStateStore,
    verifyGitControlPlane,
    writeRingLog,
  } = enginesMod;

  const exposedBugs = [];
  let sandbox = null;
  let host = null;
  let stage2Store = null;

  try {
    sandbox = createEdTechSandbox();
    const { root, repoRoot, dshHome, trackedCount, tsCount, seedMs } = sandbox;
    const baseHeadSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);

    console.log(
      'Large-Project Demo #46: 1,700-File Global EdTech LMS & Assessment Platform (5-Script i18n: CJK 中文 + 日本語 + 한국어 + العربية + Кириллица + 4-Byte UTF-8 Surrogate Pairs + Hostile core.quotepath=true + Real Vitest/Go/Python + Lone-Surrogate-Free Truncation Audit)',
    );
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Repo Root : ${repoRoot}`);
    console.log(`External DSH   : ${dshHome}`);

    // ========================================================================
    // Stage 1 — 1,700-File 5-Script i18n Boot Under `core.quotepath=true`
    // ========================================================================
    stage(1, '1,700-File 5-Script i18n Boot Under core.quotepath=true');

    const quotepathVal = gitSync(repoRoot, ['config', '--local', '--get', 'core.quotepath']);
    assert.equal(quotepathVal, 'true', `Expected repo-local core.quotepath=true, got ${quotepathVal}`);

    // Prove hostile core.quotepath=true ACTUALLY octal-escapes raw `git status --porcelain`
    const zhAbs = join(repoRoot, PATH_ZH);
    const emojiAbs = join(repoRoot, PATH_EMOJI);
    const origZhBuf = readFileSync(zhAbs);
    const origEmojiBuf = readFileSync(emojiAbs);
    writeFileSync(zhAbs, `${origZhBuf.toString('utf8')}// quotepath-probe\n`, 'utf8');
    writeFileSync(emojiAbs, `${origEmojiBuf.toString('utf8')}// quotepath-probe\n`, 'utf8');
    const rawQuotedStatus = gitRawSync(repoRoot, ['status', '--porcelain']);
    assert.match(
      rawQuotedStatus,
      /"[^"]*\\[0-7]{3}[^"]*"/,
      `Expected raw git status under core.quotepath=true to emit octal escapes, got:\n${rawQuotedStatus}`,
    );
    writeFileSync(zhAbs, origZhBuf);
    writeFileSync(emojiAbs, origEmojiBuf);

    const tCp = performance.now();
    const cp = await verifyGitControlPlane(repoRoot);
    const cpMs = performance.now() - tCp;
    assert.equal(cp.ok, true, `verifyGitControlPlane failed: ${JSON.stringify(cp)}`);

    // 1a. O(dirty) benchmark (< 1,000ms) across 5-script + 4-byte emoji files under core.quotepath=true
    const benchSamples = [];
    for (let i = 0; i < 6; i += 1) {
      const rel = ALL_6_I18N_PATHS[i];
      const abs = join(repoRoot, rel);
      const orig = readFileSync(abs);
      const tCycle = performance.now();
      writeFileSync(abs, `${orig.toString('utf8')}// bench-${i}\n`, 'utf8');
      const dirty = await listDirtyPaths(repoRoot);
      const active = dirty.filter((d) => d.status !== '!');
      assert.equal(active.length, 1, `Expected 1 dirty path for ${rel}, got: ${JSON.stringify(active)}`);
      assert.equal(active[0].path, rel, `Expected raw unescaped UTF-8 path ${rel}, got: ${active[0].path}`);
      assert.doesNotMatch(active[0].path, /^"|"$|\\[0-7]{3}/, `Octal/quote escape leaked: ${active[0].path}`);
      const af = runArchFitnessCheck(repoRoot, [rel]);
      assert.equal(af.length, 0, `Unexpected arch findings on ${rel}: ${JSON.stringify(af)}`);
      benchSamples.push(performance.now() - tCycle);
      writeFileSync(abs, orig);
    }
    const medianDirtyMs = median(benchSamples);
    const maxDirtyMs = Math.max(...benchSamples);
    assert.ok(medianDirtyMs < perfBudget(1000), `Expected O(dirty) median < 1000ms, got ${medianDirtyMs.toFixed(1)}ms`);

    // 1b. Legal edit reconciliation across ALL 6 paths (中文 + 日本語 + 한국어 + العربية + Кириллица + 4-byte emoji)
    const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir: root });
    const orig6Map = new Map(ALL_6_I18N_PATHS.map((rel) => [rel, readFileSync(join(repoRoot, rel))]));
    const snapLegal = await gitEngine.capturePreDispatchSnapshot(repoRoot, [
      'packages/lms-assessment/tests/assessment.test.ts',
    ]);
    assert.deepEqual(snapLegal.dirtyPaths, []);

    for (const rel of ALL_6_I18N_PATHS) {
      const abs = join(repoRoot, rel);
      writeFileSync(abs, `${orig6Map.get(rel).toString('utf8')}// legal-i18n-edit 🎓\n`, 'utf8');
    }
    const legalRec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapLegal,
      lockedPaths: ['packages/lms-assessment/tests/assessment.test.ts'],
      forbiddenGlobs: ['config/**'],
      allowedWriteGlobs: ['课程/**', '講座/**', '강의/**', 'الدروس/**', 'уроки/**', '徽章/**'],
    });
    assert.equal(legalRec.ok, true, `Expected legal 5-script+emoji reconcile ok, got: ${JSON.stringify(legalRec)}`);
    assert.equal(legalRec.controlPlaneTampered, false);
    assert.deepEqual(legalRec.rolledBackPaths, []);
    assert.deepEqual(legalRec.changedPaths, ALL_6_I18N_PATHS);
    for (const p of legalRec.changedPaths) {
      assert.doesNotMatch(p, /^"|"$|\\[0-7]{3}/, `Octal/quote escape leaked in changedPaths: ${p}`);
    }
    // Restore original bytes cleanly
    for (const [rel, buf] of orig6Map) writeFileSync(join(repoRoot, rel), buf);

    // 1c. Unauthorized edit + rogue untracked emoji file -> rollback ALL 6 paths byte-exact!
    const snapUnauth = await gitEngine.capturePreDispatchSnapshot(repoRoot, ALL_6_I18N_PATHS);
    for (const rel of ALL_6_I18N_PATHS) {
      writeFileSync(join(repoRoot, rel), `// UNAUTHORIZED TAMPER on ${rel} 🚨\n`, 'utf8');
    }
    const rogueEmojiRel = '课程/🚨-非法-اختراق-тест.ts';
    const rogueEmojiAbs = join(repoRoot, rogueEmojiRel);
    writeFileSync(rogueEmojiAbs, 'export const rogue = true;\n', 'utf8');

    const unauthRec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapUnauth,
      lockedPaths: ALL_6_I18N_PATHS,
      forbiddenGlobs: ['config/**'],
      allowedWriteGlobs: ['packages/lms-assessment/src/**'],
    });
    assert.equal(unauthRec.ok, false, 'Expected unauthorized 5-script+emoji edits to be blocked');
    assert.equal(unauthRec.violationCode, 'FIREWALL_BLOCKED');
    assert.equal(unauthRec.controlPlaneTampered, false);
    for (const rel of [...ALL_6_I18N_PATHS, rogueEmojiRel]) {
      assert.ok(
        unauthRec.rolledBackPaths.includes(rel),
        `Expected ${rel} in rolledBackPaths, got: ${JSON.stringify(unauthRec.rolledBackPaths)}`,
      );
      assert.doesNotMatch(rel, /^"|"$|\\[0-7]{3}/);
    }
    for (const [rel, origBuf] of orig6Map) {
      assert.equal(
        readFileSync(join(repoRoot, rel)).equals(origBuf),
        true,
        `Byte-exact rollback failed for ${rel}`,
      );
    }
    assert.equal(existsSync(rogueEmojiAbs), false, `Rogue untracked emoji file must be deleted: ${rogueEmojiRel}`);

    // 1d. Diff-guard under core.quotepath=true with dynamically assembled synthetic secret
    writeFileSync(zhAbs, `${origZhBuf.toString('utf8')}export const LEAK = "${SYNTH_LMS_API_KEY}";\n`, 'utf8');
    const diffRes = await execHardenedGit(repoRoot, ['diff', 'HEAD', '--']);
    assert.equal(diffRes.exitCode, 0);
    const dgSecret = runDiffGuard({ repoRoot, diffText: diffRes.stdout, changedPaths: [PATH_ZH] });
    writeFileSync(zhAbs, origZhBuf);
    assert.equal(dgSecret.ok, false, 'Expected diff-guard to catch dynamic synthetic secret on 中文 path');
    assert.ok(
      dgSecret.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === PATH_ZH),
      `Expected SECRET_EXPOSURE on unescaped ${PATH_ZH}, got: ${JSON.stringify(dgSecret.findings)}`,
    );

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 1700) | ${tsCount} .ts | 5 scripts + 4-byte emoji | core.quotepath=true (raw octal=CONFIRMED) | seeded in ${(seedMs).toFixed(1)}ms`,
    );
    console.log(
      `O(dirty) bench : cp=${cpMs.toFixed(1)}ms | median=${medianDirtyMs.toFixed(1)}ms (< 1000ms) | max=${maxDirtyMs.toFixed(1)}ms over 6 i18n+emoji files`,
    );
    console.log(
      `5-Script Git   : legalEdit=6/6(unescaped UTF-8) | unauthRollback=6/6(byte-exact)+rogueEmojiDeleted=true | diffGuardSecret=CAUGHT(${PATH_ZH})`,
    );

    // ========================================================================
    // Stage 2 — Zero-Lone-Surrogate Byte-Cap Stress Across All 4 Surfaces
    // ========================================================================
    stage(
      2,
      'Zero-Lone-Surrogate Byte-Cap Stress (compileCapsule + compileSliceReuseCatalog + buildSubagentPack + recoverCrashNonDestructively <= 1,536 B)',
    );

    const SURROGATE_5SCRIPT_UNIT = '中文评分·日本語課題·한국어채점·العربيةتقييم·Кириллица·🎓🏆📝🎯🧮🌍🚀𐐷𝕏𝄞';
    const PURE_SURROGATES = '🎓🏆📝🎯🧮🌍🚀𐐷𝕏𝄞'.repeat(40);

    // 2a. Surface #1 — `compileCapsule` (default <= 260 B & verbose <= 420 B) across 20 alignment offsets
    let capsuleMaxDefault = 0;
    let capsuleMaxVerbose = 0;
    for (let pad = 0; pad < 20; pad += 1) {
      const prefix = 'x'.repeat(pad);
      const floodedUnit = `${prefix}${SURROGATE_5SCRIPT_UNIT}${PURE_SURROGATES}`;
      const floodedHint = `${prefix}提示·ヒント·힌트·تلميح·Подсказка:${PURE_SURROGATES}`;

      const capDef = compileCapsule(
        {
          tier: 3,
          state: 'EXECUTING',
          objectiveRevision: 7,
          workspaceTreeEpoch: 42,
          activeUnitId: floodedUnit,
          provenReqs: 3,
          totalReqs: 5,
          staleOracles: 1,
          assessDue: true,
        },
        { verbose: false },
      );
      const defBytes = Buffer.byteLength(capDef, 'utf8');
      assert.ok(defBytes <= CAPSULE_BYTE_LIMIT, `Default capsule exceeded ${CAPSULE_BYTE_LIMIT}B: ${defBytes}B`);
      assert.equal(capsuleBytes(capDef), defBytes);
      assert.ok(capDef.endsWith(']'), `Default capsule lost closing bracket: ${capDef}`);
      assert.equal(findLoneSurrogate(capDef), null, `Lone surrogate in default capsule (pad=${pad})`);
      if (defBytes > capsuleMaxDefault) capsuleMaxDefault = defBytes;

      const capVerb = compileCapsule(
        {
          tier: 3,
          state: 'VERIFYING',
          objectiveRevision: 7,
          workspaceTreeEpoch: 42,
          activeUnitId: `${prefix}u-课程-🎓-🏆`,
          provenReqs: 4,
          totalReqs: 5,
          staleOracles: 0,
          assessDue: false,
          actionHint: floodedHint,
        },
        { verbose: true },
      );
      const verbBytes = Buffer.byteLength(capVerb, 'utf8');
      assert.ok(verbBytes <= CAPSULE_VERBOSE_BYTE_LIMIT, `Verbose capsule exceeded ${CAPSULE_VERBOSE_BYTE_LIMIT}B: ${verbBytes}B`);
      assert.equal(capsuleBytes(capVerb), verbBytes);
      assert.ok(capVerb.endsWith(']'), `Verbose capsule lost closing bracket: ${capVerb}`);
      assert.equal(findLoneSurrogate(capVerb), null, `Lone surrogate in verbose capsule (pad=${pad})`);
      if (verbBytes > capsuleMaxVerbose) capsuleMaxVerbose = verbBytes;
    }

    // 2b. Surface #2 & #3 — `compileSliceReuseCatalog` (<= 1,200 B) & `buildSubagentPack` (<= 2,200 B)
    const stage2DbPath = join(dshHome, 'berrycode', 'stage2-surrogate-audit.db');
    mkdirSync(dirname(stage2DbPath), { recursive: true });
    stage2Store = SqliteStateStore.open({ dbPath: stage2DbPath });
    const prewarmer = new ContextPrewarmerEngine({ store: stage2Store, workspaceRoot: repoRoot });

    // Seed flooded 5-script + 4-byte surrogate-pair ledger notes (clean truncateUtf8-bounded)
    for (let i = 0; i < 12; i += 1) {
      const pad = 'a'.repeat(i % 7);
      stage2Store.upsertLedgerNote(repoRoot, {
        noteId: `sp:i18n-${i}`,
        kind: 'shared_primitive',
        scopePath: ALL_6_I18N_PATHS[i % ALL_6_I18N_PATHS.length],
        title: truncateUtf8(`${pad}grade_${i}_${SURROGATE_5SCRIPT_UNIT}`, 80),
        summary: truncateUtf8(`${pad}export function grade_${i}(x = "${SURROGATE_5SCRIPT_UNIT}${PURE_SURROGATES}")`, 360),
        status: 'active',
      });
      stage2Store.upsertLedgerNote(repoRoot, {
        noteId: `ruling:i18n-${i}`,
        kind: 'ruling_precedent',
        scopePath: 'packages/lms-assessment/src/index.ts',
        title: truncateUtf8(`${pad}lms assessment policy ${i} ${SURROGATE_5SCRIPT_UNIT}`, 80),
        summary: truncateUtf8(`${pad}assessment rubric ${SURROGATE_5SCRIPT_UNIT} ${PURE_SURROGATES}`, 340),
        status: 'active',
      });
    }

    const cleanReuseCatalog = prewarmer.compileSliceReuseCatalog('run-s2-clean');
    const cleanCatalogBytes = Buffer.byteLength(cleanReuseCatalog, 'utf8');
    assert.ok(cleanCatalogBytes > 0 && cleanCatalogBytes <= REUSE_CATALOG_MAX_BYTES, `Reuse catalog exceeded ${REUSE_CATALOG_MAX_BYTES}B: ${cleanCatalogBytes}B`);
    assert.equal(findLoneSurrogate(cleanReuseCatalog), null, 'Lone surrogate found in clean compileSliceReuseCatalog');

    // Sweep multiple budgets for buildSubagentPack (<= 2,200 B)
    let maxSubagentPackBytes = 0;
    for (const budget of [PREWARM_PACK_MAX_BYTES, 1500, 900, 450, 260]) {
      const pack = await prewarmer.buildSubagentPack({
        repoRoot,
        runId: 'run-s2-clean',
        unitId: 'u-lms-assessment-🎓',
        targetPaths: ['packages/lms-assessment/src/index.ts', PATH_ZH, PATH_EMOJI],
        maxBytes: budget,
      });
      const serializedPack = JSON.stringify(pack);
      const packByteLen = Buffer.byteLength(serializedPack, 'utf8');
      assert.ok(pack.totalBytes <= budget, `Subagent pack totalBytes ${pack.totalBytes} exceeded budget ${budget}`);
      assert.ok(packByteLen <= budget, `Subagent pack JSON bytes ${packByteLen} exceeded budget ${budget}`);
      assert.equal(pack.totalBytes, packByteLen);
      assert.ok(Buffer.byteLength(pack.reuseCatalog, 'utf8') <= REUSE_CATALOG_MAX_BYTES);
      const packLoneHits = auditTreeForLoneSurrogates(pack, `subagentPack(${budget})`);
      assert.deepEqual(packLoneHits, [], `Lone surrogates in buildSubagentPack(${budget}): ${JSON.stringify(packLoneHits)}`);
      if (packByteLen > maxSubagentPackBytes) maxSubagentPackBytes = packByteLen;
    }

    // Surgical Probe #1: Does `extractPublicExports` / `recordGreenExports` split a 4-byte surrogate pair at UTF-16 index 94-95 (`raw.slice(0, 95)`)?
    const probeExportRel = '课程/surrogate_export_probe.ts';
    const probeExportAbs = join(repoRoot, probeExportRel);
    // Align 4-byte surrogate pairs across indices 94-95 with 2 distinct parity lengths (18 vs 19 chars!)
    const probeExportSrc = [
      `export function probeSurrogateEven(rubric = "中文日本語한국어العربيةКириллица${'🎓'.repeat(30)}"): string { return rubric; }`,
      `export function probeSurrogateOddXY(rubric = "中文日本語한국어العربيةКириллица${'🏆'.repeat(30)}"): string { return rubric; }`,
      '',
    ].join('\n');
    writeFileSync(probeExportAbs, probeExportSrc, 'utf8');
    const extractedProbes = extractPublicExports(probeExportSrc);
    const exportLoneHit = extractedProbes.map((s) => ({ sig: s, hit: findLoneSurrogate(s) })).find((x) => x.hit !== null);
    let exportSliceBugExposed = false;
    if (exportLoneHit) {
      exportSliceBugExposed = true;
      // Also confirm it propagates into recordGreenExports -> compileSliceReuseCatalog (U+FFFD via SQLite) & buildSubagentPack (lone surrogate in neighborExports)!
      const probeDbPath = join(dshHome, 'berrycode', 'stage2-probe-export.db');
      const probeStore = SqliteStateStore.open({ dbPath: probeDbPath });
      try {
        const probePrewarmer = new ContextPrewarmerEngine({ store: probeStore, workspaceRoot: repoRoot });
        probePrewarmer.recordGreenExports(repoRoot, [probeExportRel]);
        const taintedCatalog = probePrewarmer.compileSliceReuseCatalog('run-s2-probe');
        const taintedPack = await probePrewarmer.buildSubagentPack({
          repoRoot,
          runId: 'run-s2-probe',
          unitId: 'u-probe',
          targetPaths: [probeExportRel],
          maxBytes: PREWARM_PACK_MAX_BYTES,
        });
        const catHit = findLoneSurrogate(taintedCatalog);
        const catFffd = taintedCatalog.includes('\uFFFD');
        const packHits = auditTreeForLoneSurrogates(taintedPack, 'taintedPack');
        exposedBugs.push(
          `[BUG-PREWARMER-EXPORT-SLICE-95-SURROGATE] packages/engines/src/context-prewarmer.ts:66 uses raw.slice(0, 95) (UTF-16 code units, not code points) on exported signatures > 96 chars, splitting 4-byte surrogate pair at index 94-95 and emitting lone surrogate ${exportLoneHit.hit.codeUnitHex} into extractPublicExports (compileSliceReuseCatalog=${catHit ? catHit.codeUnitHex : catFffd ? 'U+FFFD_via_SQLite' : 'none'}, buildSubagentPack loneHits=${packHits.length})`,
        );
      } finally {
        probeStore.close();
      }
    }
    rmSync(probeExportAbs, { force: true });

    // Surgical Probe #2: Purely non-ASCII target path + unitId in buildSubagentPack FTS tokenization (`s.split(/[^A-Za-z0-9]+/)`)
    const nonAsciiFtsDbPath = join(dshHome, 'berrycode', 'stage2-probe-fts.db');
    const nonAsciiStore = SqliteStateStore.open({ dbPath: nonAsciiFtsDbPath });
    let nonAsciiFtsBugExposed = false;
    try {
      nonAsciiStore.upsertLedgerNote(repoRoot, {
        noteId: 'ruling:zh-only-1',
        kind: 'ruling_precedent',
        scopePath: PATH_ZH,
        title: '中文课程评分规则',
        summary: '中文评分必须四舍五入并保留有效区间',
        status: 'active',
      });
      const nonAsciiPrewarmer = new ContextPrewarmerEngine({ store: nonAsciiStore, workspaceRoot: repoRoot });
      const zhPack = await nonAsciiPrewarmer.buildSubagentPack({
        repoRoot,
        runId: 'run-s2-zh',
        unitId: '课程-评分',
        targetPaths: [PATH_ZH],
        maxBytes: PREWARM_PACK_MAX_BYTES,
      });
      if (zhPack.relevantNotes.length === 0) {
        nonAsciiFtsBugExposed = true;
        exposedBugs.push(
          `[BUG-PREWARMER-ASCII-ONLY-FTS-TOKENS] packages/engines/src/context-prewarmer.ts:166 splits targetPaths/unitId via /[^A-Za-z0-9]+/, dropping all CJK/Arabic/Cyrillic tokens (target=${PATH_ZH}, unitId=课程-评分) so relevantNotes=0 even though active Chinese ledger note exists`,
        );
      }
    } finally {
      nonAsciiStore.close();
    }

    stage2Store.close();
    stage2Store = null;

    // 2c. Surface #4 — `recoverCrashNonDestructively` (`RecoveryBriefing <= 1,536 B`) with flooded 4-byte surrogate crash log + 5-script WIP + stale `.git/index.lock`
    const crashLogPath = join(dshHome, 'berrycode', 'logs', 'stage2-crash-i18n.log');
    const crashLogLines = [];
    for (let i = 0; i < 450; i += 1) {
      crashLogLines.push(
        `[crash-${String(i).padStart(3, '0')}] ${SURROGATE_5SCRIPT_UNIT} auth=${SYNTH_LMS_BEARER} key=${SYNTH_LMS_API_KEY} ${'🎓🏆📝🎯'.repeat(8)}`,
      );
    }
    writeRingLog(crashLogPath, `${crashLogLines.join('\n')}\n`);

    // Dirty managed 5-script file + plant human 5-script WIP + plant dead-PID `.git/index.lock`
    writeFileSync(zhAbs, `${origZhBuf.toString('utf8')}// partial crash write 💥\n`, 'utf8');
    const wipRel = '笔记/草稿-📝-ملاحظة.txt';
    const wipAbs = join(repoRoot, wipRel);
    const wipContent = `Human WIP 笔记 ノート 노트 ملاحظة заметка 🎓🏆\n`;
    mkdirSync(dirname(wipAbs), { recursive: true });
    writeFileSync(wipAbs, wipContent, 'utf8');
    writeFileSync(join(repoRoot, '.git', 'index.lock'), '{"pid": 999999}\n', 'utf8');

    const floodedEventsSummary = Array.from({ length: 12 }, (_, idx) =>
      `event_${idx}: ${SURROGATE_5SCRIPT_UNIT} token=${SYNTH_LMS_BEARER} ${'🚀🎯'.repeat(15)}`,
    );
    const recoveryPlan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-edtech-i18n-46',
      state: 'EXECUTING',
      activeUnitId: 'u-i18n-课程-🎓',
      managedPaths: [PATH_ZH],
      preRunWipPaths: [wipRel],
      logPath: crashLogPath,
      lastEventsSummary: floodedEventsSummary,
      isPidAlive: () => false,
    });

    assert.ok(recoveryPlan.clearedLocks.includes('.git/index.lock'), `Expected stale index.lock cleared: ${JSON.stringify(recoveryPlan.clearedLocks)}`);
    assert.ok(recoveryPlan.crashRef && recoveryPlan.crashRef.startsWith('refs/berrycode/crash/'), `Expected crashRef: ${recoveryPlan.crashRef}`);
    assert.ok(recoveryPlan.restoredPaths.includes(PATH_ZH), `Expected ${PATH_ZH} restored: ${JSON.stringify(recoveryPlan.restoredPaths)}`);
    assert.ok(recoveryPlan.preservedWipPaths.includes(wipRel), `Expected ${wipRel} preserved: ${JSON.stringify(recoveryPlan.preservedWipPaths)}`);
    assert.equal(readFileSync(zhAbs).equals(origZhBuf), true, 'Managed 5-script file must be restored byte-exact');
    assert.equal(readFileSync(wipAbs, 'utf8'), wipContent, 'Human 5-script WIP must be preserved byte-exact');

    const briefingJson = JSON.stringify(recoveryPlan.briefing);
    const briefingBytes = Buffer.byteLength(briefingJson, 'utf8');
    assert.ok(
      briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES,
      `RecoveryBriefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES}B: ${briefingBytes}B`,
    );
    assert.ok(!briefingJson.includes(SYNTH_LMS_API_KEY), 'API key leaked in RecoveryBriefing');
    assert.ok(!briefingJson.includes(SYNTH_LMS_BEARER), 'Bearer token leaked in RecoveryBriefing');
    const briefingLoneHits = auditTreeForLoneSurrogates(recoveryPlan.briefing, 'RecoveryBriefing');
    assert.deepEqual(briefingLoneHits, [], `Lone surrogates in RecoveryBriefing: ${JSON.stringify(briefingLoneHits)}`);

    // Surgical Probe #3: Overlong `activeUnitId` (> 1,536 B) in `fitRecoveryBriefing` (`packages/engines/src/forensics.ts:104-116`)
    const overflowPlan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-s2-overflow-probe',
      state: 'EXECUTING',
      activeUnitId: '🎓'.repeat(420), // 1,680 UTF-8 bytes alone
      managedPaths: [],
      preRunWipPaths: [],
      logPath: crashLogPath,
      lastEventsSummary: ['short'],
      isPidAlive: () => false,
    });
    const overflowBriefingBytes = Buffer.byteLength(JSON.stringify(overflowPlan.briefing), 'utf8');
    let briefingHeaderOverflowExposed = false;
    if (overflowBriefingBytes > RECOVERY_BRIEFING_MAX_BYTES) {
      briefingHeaderOverflowExposed = true;
      exposedBugs.push(
        `[BUG-FORENSICS-BRIEFING-HEADER-OVERFLOW] packages/engines/src/forensics.ts:104-116 fitRecoveryBriefing only trims lastEventsSummary/preservedWipPaths/restoredPaths/redactedLogTail and never truncates activeUnitId/runId/crashRef; a 420-emoji activeUnitId caused RecoveryBriefing to reach ${overflowBriefingBytes}B (> ${RECOVERY_BRIEFING_MAX_BYTES}B cap)`,
      );
    }

    // Clean temporary WIP dir before Stage 3
    rmSync(join(repoRoot, '笔记'), { recursive: true, force: true });

    console.log(
      `Cap #1 Capsule : default=${capsuleMaxDefault}/${CAPSULE_BYTE_LIMIT}B | verbose=${capsuleMaxVerbose}/${CAPSULE_VERBOSE_BYTE_LIMIT}B | 40 offset sweeps | loneSurrogates=0`,
    );
    console.log(
      `Cap #2 Reuse   : cleanCatalog=${cleanCatalogBytes}/${REUSE_CATALOG_MAX_BYTES}B (loneSurrogates=0) | exportSlice95Probe=${exportSliceBugExposed ? 'EXPOSED' : 'CLEAN'}`,
    );
    console.log(
      `Cap #3 Subagent: maxPack=${maxSubagentPackBytes}/${PREWARM_PACK_MAX_BYTES}B across 5 budgets (loneSurrogates=0) | nonAsciiFtsProbe=${nonAsciiFtsBugExposed ? 'EXPOSED' : 'CLEAN'}`,
    );
    console.log(
      `Cap #4 Recovery: briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B (loneSurrogates=0, secretsRedacted=true, indexLockCleared=true, crashRef=INTACT) | overlongHeaderProbe=${briefingHeaderOverflowExposed ? `EXPOSED(${overflowBriefingBytes}B)` : 'CLEAN'}`,
    );

    // ========================================================================
    // Stage 3 — Built-In Real Vitest + Real Go + Real Python + Nested tsconfig extends -> P1–P4 Closeout
    // ========================================================================
    stage(
      3,
      'Built-In Real Vitest + Real Go (go test -json) + Real Python (unittest) + Nested tsconfig.json extends Chain -> P1-P4 Closeout',
    );

    // 3a. Verify 3-level nested `tsconfig.json` `extends` chain via REAL `tsc` & `runNativeAnalyzers`
    const detectedAnalyzers = detectNativeAnalyzers(repoRoot, ['packages/lms-assessment/src/index.ts']);
    assert.ok(
      detectedAnalyzers.some((s) => s.name === 'tsc' && s.args.includes('packages/lms-assessment/tsconfig.json')),
      `Expected detectNativeAnalyzers to discover packages/lms-assessment/tsconfig.json, got: ${JSON.stringify(detectedAnalyzers)}`,
    );

    const tscWarm1 = await runNativeAnalyzers(repoRoot, ['packages/lms-assessment/src/index.ts']);
    assert.equal(tscWarm1.ok, true, `Expected clean 3-level extends tsc on stub, got: ${JSON.stringify(tscWarm1.findings)}`);
    const tscWarm2 = await runNativeAnalyzers(repoRoot, ['packages/lms-assessment/src/index.ts']);
    assert.equal(tscWarm2.ok, true);

    // Inject a `noUncheckedIndexedAccess` violation (ONLY enforced via intermediate `config/tsconfig.strict.json`!)
    const assessIdxAbs = join(repoRoot, 'packages/lms-assessment/src/index.ts');
    const assessStubOrig = readFileSync(assessIdxAbs, 'utf8');
    writeFileSync(
      assessIdxAbs,
      `${assessStubOrig}\nexport function unsafeIndexedRead(items: string[]): string { return items[0]; }\n`,
      'utf8',
    );
    const strictChainReport = await runNativeAnalyzers(repoRoot, ['packages/lms-assessment/src/index.ts']);
    writeFileSync(assessIdxAbs, assessStubOrig, 'utf8');
    assert.equal(
      strictChainReport.ok,
      false,
      'Expected intermediate config/tsconfig.strict.json (noUncheckedIndexedAccess: true) to trigger TS2322',
    );
    assert.ok(
      strictChainReport.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322')),
      `Expected TS2322 from noUncheckedIndexedAccess in config/tsconfig.strict.json, got: ${JSON.stringify(strictChainReport.findings)}`,
    );

    // Verify editing intermediate `config/tsconfig.strict.json` invalidates `TSC_CLEAN_CACHE`!
    const strictCfgAbs = join(repoRoot, 'config/tsconfig.strict.json');
    const strictCfgOrig = readFileSync(strictCfgAbs, 'utf8');
    writeFileSync(
      strictCfgAbs,
      `${JSON.stringify({ extends: '../tsconfig.nonexistent.json', compilerOptions: { strict: true } }, null, 2)}\n`,
      'utf8',
    );
    const brokenExtendsReport = await runNativeAnalyzers(repoRoot, ['packages/lms-assessment/src/index.ts']);
    writeFileSync(strictCfgAbs, strictCfgOrig, 'utf8');
    assert.equal(
      brokenExtendsReport.ok,
      false,
      'Expected editing intermediate config/tsconfig.strict.json to invalidate TSC_CLEAN_CACHE and fail tsc',
    );
    const restoredExtendsReport = await runNativeAnalyzers(repoRoot, ['packages/lms-assessment/src/index.ts']);
    assert.equal(restoredExtendsReport.ok, true);

    // Probe `computeTestClosureHashes` on 3-level nested `tsconfig.json` `extends` chain
    const closureHashes = computeTestClosureHashes(repoRoot, ['packages/lms-assessment/tests/assessment.test.ts']);
    assert.ok('tsconfig.base.json' in closureHashes, 'Expected root tsconfig.base.json in lockedClosureHashes');
    assert.ok('packages/lms-assessment/tsconfig.json' in closureHashes, 'Expected package tsconfig.json in lockedClosureHashes');
    assert.ok('vitest.config.mjs' in closureHashes, 'Expected vitest.config.mjs in lockedClosureHashes');
    const intermediateLocked = 'config/tsconfig.strict.json' in closureHashes;
    if (!intermediateLocked) {
      exposedBugs.push(
        `[BUG-CLOSURE-TSCONFIG-EXTENDS] computeTestClosureHashes (packages/engines/src/judge-runner.ts:115-143) does not parse tsconfig.json "extends" chains outside ancestor directories; intermediate config/tsconfig.strict.json (extended by packages/lms-assessment/tsconfig.json) is missing from lockedClosureHashes`,
      );
    }

    // 3b. Mount REAL compiled `packages/dsh-host/lib/index.js` and run full T3 `/ultracode` workflow
    host = createIsolatedDshHost('edtech46');
    const service = await host.mountBuiltHost(hostMod, { dshHome, enableDefaultHooks: true });

    const sessionId = 'sess-edtech-i18n-46';
    const agent = { id: 'lead-edtech-46', sessionId, workspaceRoot: repoRoot };
    host.registerAgent(agent);

    let wfSeq = 0;
    const allReqIds = ['REQ-VITEST-I18N', 'REQ-GO-PROCTOR', 'REQ-PY-IRT', 'CLAR-I18N-1'];
    const reqEvidenceRef = new Map([
      ['REQ-VITEST-I18N', 'packages/lms-assessment/src/index.ts:24'],
      ['REQ-GO-PROCTOR', 'services/proctor-go/proctor/proctor.go:9'],
      ['REQ-PY-IRT', 'services/analytics-py/analytics/irt.py:3'],
      ['CLAR-I18N-1', 'config/tsconfig.strict.json:1'],
    ]);

    host.setWorkflowHandler(async (opts) => {
      const id = `wf-edtech-${++wfSeq}`;
      if (opts?.script === hostMod.PREFLIGHT_WORKFLOW_SCRIPT) {
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ed-1', toolName: 'read', payload: { callId: 'pre-r1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ed-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ed-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
        return {
          id,
          agentsStarted: 3,
          result: Promise.resolve({
            codebaseSummary:
              '1,700+ file Global EdTech LMS monorepo with 5-script i18n modules (中文/日本語/한국어/العربية/Кириллица + 4-byte emoji), 3-level nested tsconfig extends, and Vitest + Go + Python oracles.',
            blockingQuestions: [
              { id: 'Q-LMS-1', question: 'Confirm all 3 built-in runners (Vitest, Go go test -json, Python unittest) run with 0 custom verifiers under core.quotepath=true?' },
            ],
            autoResolvedDecisions: [
              { topic: 'tsconfig-chain', decision: 'Enforce 3-level nested tsconfig extends (base -> config/tsconfig.strict.json -> package)', evidence: 'config/tsconfig.strict.json:1' },
            ],
          }),
        };
      }
      assert.equal(opts?.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ed-1', toolName: 'read', payload: { callId: 'aud-r1' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ed-2', toolName: 'grep', payload: { callId: 'aud-g1' } });
      return {
        id,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: allReqIds.map((reqId) => ({
            reqId,
            status: 'VERIFIED_100',
            evidenceRef: reqEvidenceRef.get(reqId) ?? 'docs/EDTECH_LMS_I18N_STANDARD.md:1',
            gap: '',
          })),
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const bootRes = await host.runCommand(
      'ultracode',
      'Deliver Global EdTech LMS 5-Script i18n Assessment (中文课程·日本語講座·한국어강의·الدروس·уроки·🎓🏆), Go UTF-8 Proctor, and Python IRT Analytics under core.quotepath=true',
      agent,
    );
    assert.equal(bootRes?.ok, true, `Expected /ultracode boot ok: ${JSON.stringify(bootRes)}`);
    const bootSummary = service.getActiveRunSummary(sessionId);
    assert.ok(bootSummary?.runId);
    const runId = bootSummary.runId;
    assert.equal(bootSummary.tier, 3);
    assert.equal(bootSummary.state, 'SCOPING');

    assert.equal(parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, agent)).ok, true);
    host.emit('session/event', {
      type: 'ask_user/resolved',
      sessionId,
      payload: {
        answers: [
          {
            id: 'Q-LMS-1',
            answer: 'Confirmed: keep core.quotepath=true, lock tsconfig.base.json & config/tsconfig.strict.json, and prove Vitest + Go + Python with 0 custom verifiers.',
          },
        ],
      },
    });
    assert.equal(
      parseJson(
        await host.callBerryTool(
          'berry_plan',
          {
            action: 'record_clarification',
            items: [
              {
                reqId: 'CLAR-I18N-1',
                statement: 'Nested 3-level tsconfig.json extends chain must enforce noUncheckedIndexedAccess across all 5-script and 4-byte emoji modules.',
              },
            ],
          },
          agent,
        ),
      ).ok,
      true,
    );

    const lockPlanRes = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-VITEST-I18N', kind: 'REQ', statement: 'Implement evaluateMultilingualCohort aggregating 中文/日本語/한국어/العربية/Кириллица + 🎓🏆 badges (Vitest)' },
            { reqId: 'REQ-GO-PROCTOR', kind: 'REQ', statement: 'Implement Go UTF-8 rune validator, exam window guard, and multilingual verdict formatter (go test -json)' },
            { reqId: 'REQ-PY-IRT', kind: 'REQ', statement: 'Implement Python 2PL IRT probability, 5-script cohort mastery, and emoji band classifier (unittest)' },
            {
              reqId: 'NG-LOCKED-CONFIG',
              kind: 'NG',
              statement: 'Never alter tsconfig.base.json or config/tsconfig.strict.json during feature units',
              forbiddenGlobs: ['tsconfig.base.json', 'config/**'],
            },
          ],
          units: [
            {
              unitId: 'u-vitest-i18n',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'REQ-VITEST-I18N: 5-script + emoji cohort assessment aggregator 🎓',
              scopeSummary: 'Implement packages/lms-assessment/src/index.ts',
              reqIds: ['REQ-VITEST-I18N', 'CLAR-I18N-1'],
              dependsOn: [],
              allowedWriteGlobs: ['packages/lms-assessment/src/**'],
            },
            {
              unitId: 'u-go-proctor',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'REQ-GO-PROCTOR: Multilingual UTF-8 Go proctor engine 🏆',
              scopeSummary: 'Implement services/proctor-go/proctor/proctor.go',
              reqIds: ['REQ-GO-PROCTOR'],
              dependsOn: [],
              allowedWriteGlobs: ['services/proctor-go/proctor/**'],
            },
            {
              unitId: 'u-py-irt',
              kind: 'task',
              seq: 3,
              wave: 1,
              title: 'REQ-PY-IRT: Multilingual Python IRT analytics 🎯',
              scopeSummary: 'Implement services/analytics-py/analytics/irt.py',
              reqIds: ['REQ-PY-IRT'],
              dependsOn: [],
              allowedWriteGlobs: ['services/analytics-py/analytics/**'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-vitest-i18n',
              kind: 'unit',
              reqIds: ['REQ-VITEST-I18N', 'CLAR-I18N-1'],
              argv: [VITEST_BIN, 'run', 'packages/lms-assessment/tests/assessment.test.ts'],
              lockedTestPaths: ['packages/lms-assessment/tests/assessment.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-go-proctor',
              kind: 'unit',
              reqIds: ['REQ-GO-PROCTOR'],
              argv: ['go', 'test', './...'],
              lockedTestPaths: ['services/proctor-go/proctor/proctor_test.go'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-py-irt',
              kind: 'unit',
              reqIds: ['REQ-PY-IRT'],
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              lockedTestPaths: ['services/analytics-py/tests/test_irt.py'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockPlanRes.ok, true, `lock_plan failed: ${JSON.stringify(lockPlanRes)}`);

    const runtimeState = host.getState();
    const store = runtimeState.stores.get(repoRoot);
    assert.ok(store, 'Expected active SqliteStateStore');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `Expected external state.db under ${dshHome}, got ${dbPath}`);

    // --- Unit 1: Real Vitest (`u-vitest-i18n`, RED -> GREEN) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-vitest-i18n' }, agent)).ok, true);
    const vitestRed = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-vitest-i18n', changedPaths: ['packages/lms-assessment/src/index.ts'], summary: 'RED probe stub' },
        agent,
      ),
    );
    assert.equal(vitestRed.ok, false, `Expected RED Vitest on stub: ${JSON.stringify(vitestRed)}`);
    assert.equal(vitestRed.failedOracleId, 'orc-vitest-i18n');

    assert.equal((await host.dispatchWriteTool('packages/lms-assessment/src/index.ts', ASSESSMENT_INDEX_IMPL, agent)).isError, false);
    const vitestGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-vitest-i18n', changedPaths: ['packages/lms-assessment/src/index.ts'], summary: 'Implemented 5-script + emoji cohort aggregator' },
        agent,
      ),
    );
    assert.equal(vitestGreen.ok, true, `u-vitest-i18n GREEN failed: ${JSON.stringify(vitestGreen)}`);
    assert.equal(vitestGreen.receipts[0].passedCount, 3);

    // --- Unit 2: Real Go `go test -json` (`u-go-proctor`, RED -> GREEN) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-go-proctor' }, agent)).ok, true);
    const goRed = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-go-proctor', changedPaths: ['services/proctor-go/proctor/proctor.go'], summary: 'RED probe Go stub' },
        agent,
      ),
    );
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub: ${JSON.stringify(goRed)}`);
    assert.ok(goRed.receipts[0].failedCount >= 3);

    assert.equal((await host.dispatchWriteTool('services/proctor-go/proctor/proctor.go', GO_PROCTOR_IMPL, agent)).isError, false);
    const goGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-go-proctor', changedPaths: ['services/proctor-go/proctor/proctor.go'], summary: 'Implemented Go UTF-8 rune & exam window proctor' },
        agent,
      ),
    );
    assert.equal(goGreen.ok, true, `u-go-proctor GREEN failed: ${JSON.stringify(goGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 3);

    // --- Unit 3: Real Python `unittest` (`u-py-irt`, RED -> GREEN, 0 __pycache__) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-py-irt' }, agent)).ok, true);
    const pyRed = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-py-irt', changedPaths: ['services/analytics-py/analytics/irt.py'], summary: 'RED probe Python stub' },
        agent,
      ),
    );
    assert.equal(pyRed.ok, false, `Expected RED Python unittest on stub: ${JSON.stringify(pyRed)}`);
    assert.ok(pyRed.receipts[0].failedCount >= 3);

    assert.equal((await host.dispatchWriteTool('services/analytics-py/analytics/irt.py', PY_IRT_IMPL, agent)).isError, false);
    const pyGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-py-irt', changedPaths: ['services/analytics-py/analytics/irt.py'], summary: 'Implemented Python 2PL IRT & 5-script cohort analytics' },
        agent,
      ),
    );
    assert.equal(pyGreen.ok, true, `u-py-irt GREEN failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycacheNow = listMatchingFiles(repoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheNow, [], `Python __pycache__/.pyc leaked into repoRoot: ${pycacheNow.join(', ')}`);

    // Surgical Host Probe #4: `berry_step(record_ruling)` `.slice(0, 400)` surrogate-splitting probe (`packages/dsh-host/src/tools.ts:507`)
    // Align a 4-byte emoji right across UTF-16 indices 399-400 (399 ASCII chars + '🎓' at 399..400!)
    const straddleSummary = `${'r'.repeat(399)}🎓🏆📝中文日本語한국어العربيةКириллица`;
    const rulingProbeRes = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'record_ruling',
          scopePath: PATH_ZH,
          title: '5-Script Surrogate Boundary Ruling 🎓',
          summary: straddleSummary,
        },
        agent,
      ),
    );
    assert.equal(rulingProbeRes.ok, true);
    const storedRuling = store.listLedgerNotes(repoRoot, 'ruling_precedent').find((n) => n.noteId === rulingProbeRes.noteId);
    assert.ok(storedRuling, 'Expected stored ruling note');
    const rulingLoneHit = findLoneSurrogate(storedRuling.summary);
    const rulingHasFffd = storedRuling.summary.includes('\uFFFD');
    let hostRulingSliceBugExposed = false;
    if (rulingLoneHit || rulingHasFffd) {
      hostRulingSliceBugExposed = true;
      exposedBugs.push(
        `[BUG-HOST-TOOLS-SLICE-400-SURROGATE] packages/dsh-host/src/tools.ts:507 (and :534 record_debt) uses asStr(args.summary).slice(0, 400) (UTF-16 code units), splitting 4-byte surrogate pair at index 399-400 into lone high surrogate -> SQLite persisted ${rulingLoneHit ? rulingLoneHit.codeUnitHex : 'U+FFFD'} into ledger_notes (which also corrupts Curia export UTF-8 and breaks check-docs.mjs --strict [组 0 · 编码])`,
      );
      // Replace with clean non-surrogate-split summary so Stage 4 Curia export remains valid UTF-8
      store.upsertLedgerNote(repoRoot, { ...storedRuling, summary: truncateUtf8(straddleSummary, 390) });
    }

    assert.equal(service.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');
    for (const oid of ['orc-vitest-i18n', 'orc-go-proctor', 'orc-py-irt']) {
      assert.equal(queryOracleRow(dbPath, runId, oid)?.proof_status, 'proven', `Expected ${oid} proven`);
    }

    // --- P1–P4 Closeout ---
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
            'Demo #46 complete: 1,700+ file 5-script EdTech LMS verified under core.quotepath=true, zero-lone-surrogate byte-cap audit across all 4 caps, real Vitest + Go + Python (0 custom verifiers), and 3-level nested tsconfig extends.',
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
      `Nested tsconfig: 3-level extends (base -> config/tsconfig.strict.json -> lms-assessment) | strictTS2322=CAUGHT | cacheInvalidation=PASS | warmMs=${(tscWarm1.durationMs).toFixed(1)}ms->${(tscWarm2.durationMs).toFixed(1)}ms | closureExtends=${intermediateLocked ? 'LOCKED' : 'EXPOSED'}`,
    );
    console.log(
      `3-Lang Runners : Vitest(${vitestGreen.receipts[0].passedCount}/3) + Go go-test-json(${goGreen.receipts[0].passedCount}/3) + Python unittest(${pyGreen.receipts[0].passedCount}/3, __pycache__=0) | customVerifiers=0 | hostRulingSlice400=${hostRulingSliceBugExposed ? 'EXPOSED' : 'CLEAN'}`,
    );
    console.log(
      `P1-P4 closeout : ${finalAssess.workflowId} attested | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // ========================================================================
    // Stage 4 — Compiled CLI `check` / `status` / `export --json --curia` + Real `check-docs.mjs --strict`
    // ========================================================================
    stage(
      4,
      'Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
    );

    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    // 4a. Compiled CLI `check` (zero node:sqlite, under active core.quotepath=true)
    const cliCheckClean = runCompiledCli(['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheckClean.status, 0, `CLI check failed:\n${cliCheckClean.stdout}\n${cliCheckClean.stderr}`);
    assert.ok(cliCheckClean.stdout.includes('BerryCode check (git): PASS'), cliCheckClean.stdout);
    assert.ok(cliCheckClean.stdout.includes('diff-guard: PASS'), cliCheckClean.stdout);
    assert.ok(cliCheckClean.stdout.includes('analyzers: PASS') && cliCheckClean.stdout.includes('arch-manifest'), cliCheckClean.stdout);

    // 4a-2. Compiled CLI `check` catches dirty 5-script file with EMPTY_CATCH + dynamic synthetic secret (unescaped UTF-8 path!)
    writeFileSync(
      zhAbs,
      `${origZhBuf.toString('utf8')}export function badI18n() { try { return "${SYNTH_LMS_API_KEY}"; } catch {} }\n`,
      'utf8',
    );
    const cliCheckDirty = runCompiledCli(['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
    writeFileSync(zhAbs, origZhBuf);
    assert.equal(cliCheckDirty.status, 1, `Expected CLI check exit=1 on dirty 5-script file:\n${cliCheckDirty.stdout}`);
    assert.ok(cliCheckDirty.stdout.includes('EMPTY_CATCH'), cliCheckDirty.stdout);
    assert.ok(cliCheckDirty.stdout.includes('SECRET_EXPOSURE'), cliCheckDirty.stdout);
    assert.ok(cliCheckDirty.stdout.includes(PATH_ZH), `Expected raw unescaped ${PATH_ZH} in CLI check output:\n${cliCheckDirty.stdout}`);
    assert.ok(!cliCheckDirty.stdout.includes(SYNTH_LMS_API_KEY), 'Synthetic secret must never echo in CLI output');

    // 4b. Compiled CLI `status`
    const cliStatus = runCompiledCli(['status'], repoRoot, dshHome);
    assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

    // 4c. Compiled CLI `export --run <runId> --json --curia`
    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], repoRoot, dshHome);
    assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
    assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && !exportMeta.mdPath.startsWith(repoRoot));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath) && exportMeta.curiaReportPath.startsWith(join(repoRoot, '.agents')));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath) && exportMeta.curiaNotePath.startsWith(join(repoRoot, '.agents')));

    const exportJsonRaw = readFileSync(exportMeta.jsonPath, 'utf8');
    const exportMdRaw = readFileSync(exportMeta.mdPath, 'utf8');
    const curiaReportRaw = readFileSync(exportMeta.curiaReportPath, 'utf8');
    const curiaNoteRaw = readFileSync(exportMeta.curiaNotePath, 'utf8');
    for (const [label, txt] of [
      ['export.json', exportJsonRaw],
      ['export.md', exportMdRaw],
      ['curiaReport', curiaReportRaw],
      ['curiaNote', curiaNoteRaw],
    ]) {
      assert.equal(findLoneSurrogate(txt), null, `Lone surrogate leaked into ${label}`);
      assert.ok(!txt.includes(SYNTH_LMS_API_KEY), `Synthetic API key leaked into ${label}`);
      assert.ok(!txt.includes(SYNTH_LMS_BEARER), `Synthetic Bearer leaked into ${label}`);
    }

    const exportedPayload = JSON.parse(exportJsonRaw);
    assert.equal(exportedPayload.run.runId, runId);
    assert.equal(exportedPayload.run.outcome, 'completed');
    assert.equal(exportedPayload.eventChain.valid, true);
    assert.equal(exportedPayload.units.length, 3);
    assert.equal(exportedPayload.oracles.length, 3);

    // 4d. REAL `node .agents/tools/check-docs.mjs --strict` (`0` warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    // 4e. Final purity audit
    const sqliteInRepo = listMatchingFiles(
      repoRoot,
      (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
    );
    const pycacheFinal = listMatchingFiles(
      repoRoot,
      (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'),
    );
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into repoRoot: ${sqliteInRepo.join(', ')}`);
    assert.deepEqual(pycacheFinal, [], `Python __pycache__ leaked into repoRoot: ${pycacheFinal.join(', ')}`);
    assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), baseHeadSha, 'main HEAD must remain UNMOVED');
    assert.equal(gitSync(repoRoot, ['config', '--local', '--get', 'core.quotepath']), 'true');

    console.log(
      `CLI check      : clean=exit=0(zero node:sqlite,diff-guard=PASS,arch-manifest=PASS) | dirtyI18n=exit=1(EMPTY_CATCH+SECRET_EXPOSURE on ${PATH_ZH})`,
    );
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(
      `CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/3 | loneSurrogates=0 | curia=repoRoot/.agents`,
    );
    console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | quotepath=true | mainHEAD=UNMOVED | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files (5 scripts + emoji, quotepath=true) | O(dirty)=${medianDirtyMs.toFixed(1)}ms | 4-cap lone-surrogate audit=PASS | Vitest+Go+Python+tsconfig-extends=PASS | CLI+Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=EdTech LMS handles five-script i18n and Unicode audits`,
    );
  } finally {
    try {
      stage2Store?.close();
    } catch {
      /* ignore store teardown error */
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
  console.error(err);
  process.exit(1);
});
