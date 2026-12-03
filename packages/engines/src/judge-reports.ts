/**
 * Oracle argv 白名单校验、机器报告参数注入/解析与统一覆盖率采集（Layer 1，零 DSH 依赖）。
 */
import { basename, join } from 'node:path';
import type { BerryErrorCode, FileCoverageEntry, OracleExecutionReceipt } from '@berrycode/core';
import { realpathOf as safeReal, toPosixPath as normPath } from './git-workspace.js';

export type TestFramework = 'vitest' | 'jest' | 'pytest' | 'unittest' | 'go' | 'cargo' | 'node-test';
export type ReportFormat = 'vitest-json' | 'jest-json' | 'junit-xml' | 'unittest-text' | 'go-json' | 'cargo-json' | 'node-tap';

export type ArgvValidationResult =
  | { readonly ok: true; readonly framework: TestFramework }
  | { readonly ok: false; readonly reason: string; readonly errorCode: 'FIREWALL_BLOCKED' };

export interface AugmentedArgv {
  readonly argv: readonly string[];
  readonly framework: TestFramework;
  readonly reportFile: string | null;
  readonly reportFormat: ReportFormat;
}

export interface MachineReportCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface CoverageSummary {
  readonly coveredPaths: readonly string[];
  readonly lineRate: number | null;
  readonly fileCoverage?: Readonly<Record<string, FileCoverageEntry>>;
  readonly degradedReason?: string;
}

const SHELL_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'cmd', 'powershell', 'pwsh', 'eval', 'source', '.']);
const WRAPPER_BINS = new Set(['pnpm', 'npx', 'yarn', 'npm', 'bun', 'uv', 'poetry']);
const PKG_WRAPPERS = new Set(['pnpm', 'yarn', 'npm', 'bun']);
const BANNED_FLAGS_RE = /^--pass-?with-?no-?tests(?:=|$)/i;
const NODE_BAD_RE =
  /^-(?:[eprC](?:=|$)|[ep]{2}$|-(?:eval|print|require|import|loader|experimental-loader|experimental-(?:default-)?config-file|test-reporter|test-global-setup|test-isolation|env-file|conditions|run)(?:=|-|$))/;
const VJ_BAD_RE =
  /^(?:-[a-z]*[cr]|--(?:config(?:-?loader)?|reporters?|setup-?files(?:-?after-?env)?|global-?(?:setup|teardown)|root(?:-?dir)?|dir|test-?(?:runner|environment|sequencer)|environment|resolver|runner|projects|preset|transform|workspace|pool|(?:pool-?options\.(?:[^=]*\.)?)?exec-?argv(?:\.[^=]*)?|browser\.provider|merge-?reports|diff|coverage\.custom-?provider-?module|module-?name-?mapper)(?:=|$))/i;
const PYTEST_BAD_RE = /^(?:-[vqxsla]*[cpo]|--(?:override-ini|noconftest|rootdir|basetemp|confcutdir)(?:=|$))/;
const UNITTEST_BAD_RE = /^(?:-[^-]*t|-[^-]+s|-s.+|--t|--s(?!tart-directory(?:=.+)?$))/;
const GO_BAD_RE = /^--?(?:C|exec|toolexec|overlay|modfile|ldflags|gccgoflags)(?:=|$)/;
const CARGO_BAD_RE = /^(?:-[qvr]*[Zm]|--(?:config|manifest-path)(?:=|$))/;
const REPORT_FLAG_RE = /^--(?:output-?file(?:\.[^=]+)?|junit-?xml|test-reporter(?:-destination)?|reporters?)(?:=|$)/i;
const GHOST_FILE_RE = /^(?:(?:\/|[A-Za-z]:\\)[^\n]*|\S+)\.[cm]?[jt]sx?$/;

export const stripBin = (s: string): string => basename(s).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');

export const normFlag = (a: string): string => {
  if (!a.startsWith('--')) return a;
  const eq = a.indexOf('=');
  return eq >= 0 ? a.slice(0, eq).replace(/_/g, '-') + a.slice(eq) : a.replace(/_/g, '-');
};

type ArgvDenyResult = Extract<ArgvValidationResult, { ok: false }>;

const denyArgv = (reason: string): ArgvDenyResult => ({ ok: false, reason, errorCode: 'FIREWALL_BLOCKED' });

function validatePythonArgv(head: string, rest: readonly string[]): ArgvValidationResult {
  const mod = head === 'pytest' ? 'pytest' : rest[0] === '-m' && (rest[1] === 'pytest' || rest[1] === 'unittest') ? rest[1] : null;
  const pyRest = head === 'pytest' ? rest : mod ? rest.slice(2) : null;
  if (!pyRest || !mod) return denyArgv('Only `python -m pytest` or `python -m unittest` is allowed');
  const badFlag = pyRest.some((a, i) => {
    if (a === '--' || a === '-' || a === '--command') return true;
    if (mod === 'pytest') return PYTEST_BAD_RE.test(a);
    return UNITTEST_BAD_RE.test(a) || ((a === '-s' || a === '--start-directory') && !pyRest[i + 1]);
  });
  if (badFlag) return denyArgv(`Forbidden ${mod}/python flag or -- separator`);
  if (mod === 'unittest' && pyRest[0]?.toLowerCase() === 'discover') {
    for (let i = 1; i < pyRest.length; i += 1) {
      const a = pyRest[i]!;
      const takesVal =
        /^-[hvqfcb]*[spk]$/.test(a) ||
        a === '--start-directory' ||
        (a.length >= 3 && ('--pattern'.startsWith(a) || '--durations'.startsWith(a)));
      if (takesVal) i += 1;
      else if (!a.startsWith('-')) return denyArgv(`Positional unittest discover argument forbidden: ${a}`);
    }
  }
  return { ok: true, framework: mod };
}

function unwrapRunnerHead(
  argv: readonly string[],
): { readonly ok: true; readonly head: string; readonly rest: readonly string[] } | ArgvDenyResult {
  if (argv.length === 0) return denyArgv('Empty oracle argv');
  for (const arg of argv) {
    if (BANNED_FLAGS_RE.test(arg)) return denyArgv(`Forbidden flag: ${arg}`);
  }
  let idx = 0;
  let head = stripBin(argv[0] ?? '');
  if (SHELL_BINS.has(head)) return denyArgv(`Shell/eval executable forbidden: ${head}`);
  if (WRAPPER_BINS.has(head)) {
    if (PKG_WRAPPERS.has(head)) {
      if (argv[1] !== 'exec') return denyArgv(`${head} only allows exec of vetted runners`);
      idx = 2;
    } else {
      idx = head !== 'npx' && argv[1] === 'run' ? 2 : 1;
    }
    if (idx >= argv.length) return denyArgv(`Missing runner after ${head}`);
    head = stripBin(argv[idx] ?? '');
    if (SHELL_BINS.has(head)) return denyArgv(`Wrapped shell/eval forbidden: ${head}`);
  }
  return { ok: true, head, rest: argv.slice(idx + 1) };
}

function validateNodeGoCargoArgv(head: string, rest: readonly string[]): ArgvValidationResult {
  if (head === 'node') {
    if (rest.some((a) => a === '--' || NODE_BAD_RE.test(normFlag(a)))) return denyArgv('Forbidden node flag or -- separator');
    const ti = rest.indexOf('--test');
    const badBeforeTest = ti < 0 || rest.slice(0, ti).some((a) => a === '-' || !a.startsWith('-'));
    return badBeforeTest ? denyArgv('Only `node --test` before script is allowed') : { ok: true, framework: 'node-test' };
  }
  if (head === 'go' && rest[0] === 'test') {
    return rest.some((a) => a === '--' || GO_BAD_RE.test(a))
      ? denyArgv('Forbidden go test flag or -- separator')
      : { ok: true, framework: 'go' };
  }
  if (head === 'cargo' && rest[0] === 'test') {
    const dd = rest.indexOf('--');
    const cargoFlags = dd >= 0 ? rest.slice(1, dd) : rest.slice(1);
    return cargoFlags.some((a) => CARGO_BAD_RE.test(a)) ? denyArgv('Forbidden cargo test flag') : { ok: true, framework: 'cargo' };
  }
  return denyArgv(`Unsupported oracle runner: ${head}`);
}

/** 严格 argv 白名单校验，拒绝 shell/eval 逃逸与 --passWithNoTests。 */
export function validateOracleArgv(argv: readonly string[]): ArgvValidationResult {
  const unwrapped = unwrapRunnerHead(argv);
  if (!unwrapped.ok) return unwrapped;
  const { head, rest } = unwrapped;
  if (head === 'vitest' || head === 'jest') {
    return rest.some((a) => a === '--' || VJ_BAD_RE.test(a))
      ? denyArgv(`Forbidden ${head} flag or -- separator`)
      : { ok: true, framework: head };
  }
  if (head === 'pytest' || head === 'python' || head === 'python3') return validatePythonArgv(head, rest);
  return validateNodeGoCargoArgv(head, rest);
}

function stripExistingReportFlags(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (REPORT_FLAG_RE.test(normFlag(a))) {
      if (!a.includes('=') && argv[i + 1] !== '--') i += 1;
    } else {
      out.push(a);
    }
  }
  return out;
}

/** 按框架自动附加机器报告参数（Vitest/Jest JSON、pytest JUnit、Go -json、Cargo json、node --test TAP）。 */
export function augmentWithMachineReport(argv: readonly string[], framework: TestFramework, reportDir: string): AugmentedArgv {
  const out = stripExistingReportFlags(argv);
  const ins = (...flags: string[]): void => {
    const dd = out.indexOf('--');
    out.splice(dd >= 0 ? dd : out.length, 0, ...flags);
  };
  if (framework === 'vitest' || framework === 'jest') {
    const reportFile = join(reportDir, `${framework}-report.json`);
    const reporterFlags = framework === 'vitest' ? ['--reporter=json'] : out.includes('--json') ? [] : ['--json'];
    ins(...reporterFlags, `--outputFile=${reportFile}`);
    return { argv: out, framework, reportFile, reportFormat: framework === 'vitest' ? 'vitest-json' : 'jest-json' };
  }
  if (framework === 'pytest') {
    const reportFile = join(reportDir, 'pytest-junit.xml');
    ins(`--junitxml=${reportFile}`);
    return { argv: out, framework, reportFile, reportFormat: 'junit-xml' };
  }
  if (framework === 'unittest') return { argv: out, framework, reportFile: null, reportFormat: 'unittest-text' };
  if (framework === 'go') {
    if (!out.includes('-json')) {
      const testIdx = out.indexOf('test');
      const dd = out.indexOf('--');
      out.splice(testIdx >= 0 ? testIdx + 1 : dd >= 0 ? dd : out.length, 0, '-json');
    }
    return { argv: out, framework, reportFile: null, reportFormat: 'go-json' };
  }
  if (framework === 'cargo') {
    if (!out.some((a) => a.startsWith('--message-format'))) ins('--message-format=json');
    return { argv: out, framework, reportFile: null, reportFormat: 'cargo-json' };
  }
  const ti = out.indexOf('--test');
  const dd = out.indexOf('--');
  const pos = ti >= 0 && (dd < 0 || ti < dd) ? ti + 1 : dd >= 0 ? dd : 1;
  out.splice(pos, 0, '--test-reporter=tap');
  return { argv: out, framework, reportFile: null, reportFormat: 'node-tap' };
}

interface VitestAssertionResult {
  status?: string;
  duration?: number;
  location?: { line?: number };
  title?: string;
  fullName?: string;
  ancestorTitles?: string[];
  failureMessages?: string[];
}

interface VitestJestJson {
  numPassedTests?: number;
  numFailedTests?: number;
  numFailedTestSuites?: number;
  numPendingTests?: number;
  numTodoTests?: number;
  success?: boolean;
  testResults?: {
    name?: string;
    status?: string;
    message?: string;
    assertionResults?: VitestAssertionResult[];
  }[];
}

function tryTopLevelVjCounts(d: VitestJestJson): MachineReportCounts | null {
  const hasCounts =
    typeof d.numPassedTests === 'number' || typeof d.numFailedTests === 'number' || typeof d.numFailedTestSuites === 'number';
  if (!hasCounts) return null;
  let failed = 0;
  if ((d.numFailedTests ?? 0) > 0) failed = d.numFailedTests!;
  else if ((d.numFailedTestSuites ?? 0) > 0) failed = d.numFailedTestSuites!;
  else if (d.success === false) failed = 1;
  return { passed: d.numPassedTests ?? 0, failed, skipped: (d.numPendingTests ?? 0) + (d.numTodoTests ?? 0) };
}

function isUnselectedLineSkip(a: VitestAssertionResult, lines: ReadonlySet<number> | undefined): boolean {
  return Boolean(
    lines && a.status === 'skipped' && typeof a.duration !== 'number' && typeof a.location?.line === 'number' && !lines.has(a.location.line),
  );
}

function countSuiteAssertions(
  assertions: readonly VitestAssertionResult[],
  lines: ReadonlySet<number> | undefined,
): MachineReportCounts {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const a of assertions) {
    if (a.status === 'passed') passed += 1;
    else if (a.status === 'failed') failed += 1;
    else if (a.status === 'pending' || a.status === 'skipped' || a.status === 'todo') {
      if (!isUnselectedLineSkip(a, lines)) skipped += 1;
    }
  }
  return { passed, failed, skipped };
}

function parseVitestJestJson(
  format: 'vitest-json' | 'jest-json',
  s: string,
  lineFiltered?: ReadonlyMap<string, ReadonlySet<number>>,
): MachineReportCounts | null {
  let d: VitestJestJson;
  try {
    d = JSON.parse(s.includes('{') ? s.slice(s.indexOf('{')) : s) as VitestJestJson;
  } catch {
    return null;
  }
  if (!lineFiltered?.size || !Array.isArray(d.testResults)) {
    const top = tryTopLevelVjCounts(d);
    if (top) return top;
  }
  if (!Array.isArray(d.testResults)) return null;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let suiteFailed = 0;
  for (const r of d.testResults) {
    const lines =
      format === 'vitest-json' && lineFiltered?.size && typeof r.name === 'string' ? lineFiltered.get(safeReal(r.name)) : undefined;
    const c = countSuiteAssertions(r.assertionResults ?? [], lines);
    passed += c.passed;
    failed += c.failed;
    skipped += c.skipped;
    if (c.failed === 0 && r.status === 'failed') suiteFailed += 1;
  }
  const totalFailed = failed > 0 ? failed : suiteFailed > 0 ? suiteFailed : d.success === false ? 1 : 0;
  return { passed, failed: totalFailed, skipped };
}

function parseJunitXml(s: string): MachineReportCounts | null {
  const attr = (tag: string, k: string): number => Number(tag.match(new RegExp(`\\b${k}="(\\d+)"`))?.[1] ?? 0);
  const root = s.match(/<testsuites\b[^>]*\btests="\d+"[^>]*>/);
  const tags = root ? [root[0]] : [...s.matchAll(/<testsuite\b[^>]*>/g)].map((m) => m[0]);
  if (tags.length === 0) return null;
  let tests = 0;
  let failed = 0;
  let skipped = 0;
  for (const t of tags) {
    tests += attr(t, 'tests');
    failed += attr(t, 'failures') + attr(t, 'errors');
    skipped += attr(t, 'skipped') + attr(t, 'disabled');
  }
  return { passed: Math.max(0, tests - failed - skipped), failed, skipped };
}

function parseUnittestText(s: string): MachineReportCounts | null {
  const m =
    /(?:^|\r?\n)Ran\s+(\d+)\s+tests?\s+in\s+\d+(?:\.\d+)?s\s*(?:\r?\n)+\s*(OK|FAILED|NO TESTS RAN)(?:\s*\(([^)]*)\))?\s*$/.exec(
      s,
    );
  if (!m) return null;
  const total = Number(m[1]);
  const det = m[3] ?? '';
  const cnt = (k: string): number => Number(det.match(new RegExp(`(?:^|,)\\s*${k}=(\\d+)\\b`))?.[1] ?? 0);
  const rawF = cnt('failures') + cnt('errors') + cnt('unexpected successes');
  const failed = m[2] === 'FAILED' ? Math.max(1, rawF) : rawF;
  const skipped = cnt('skipped');
  return { passed: Math.max(0, total - failed - skipped), failed, skipped };
}

function parseGoJson(s: string): MachineReportCounts | null {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let pkgFailed = 0;
  let matched = false;
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { Action?: string; Test?: string };
      if (typeof ev.Action !== 'string') continue;
      matched = true;
      if (ev.Test) {
        if (ev.Action === 'pass') passed += 1;
        else if (ev.Action === 'fail') failed += 1;
        else if (ev.Action === 'skip') skipped += 1;
      } else if (ev.Action === 'fail' || ev.Action === 'build-fail') {
        pkgFailed += 1;
      }
    } catch {
      // ignore non-json lines
    }
  }
  return matched ? { passed, failed: failed > 0 ? failed : pkgFailed, skipped } : null;
}

function parseCargoJson(s: string): MachineReportCounts | null {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let matched = false;
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; event?: string };
      if (ev.type === 'test' && (ev.event === 'ok' || ev.event === 'failed' || ev.event === 'ignored')) {
        matched = true;
        if (ev.event === 'ok') passed += 1;
        else if (ev.event === 'failed') failed += 1;
        else skipped += 1;
      }
    } catch {
      // ignore non-json lines
    }
  }
  if (!matched) {
    for (const m of s.matchAll(/test result: (?:ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;/g)) {
      matched = true;
      passed += Number(m[1]);
      failed += Number(m[2]);
      skipped += Number(m[3]);
    }
  }
  return matched ? { passed, failed, skipped } : null;
}

function parseNodeTap(s: string): MachineReportCounts | null {
  const plans = [...s.matchAll(/^1\.\.\d+\s*$/gm)];
  const lastPlan = plans[plans.length - 1];
  if (!lastPlan || lastPlan.index === undefined) return null;
  const body = s.slice(0, lastPlan.index);
  const tail = s.slice(lastPlan.index + lastPlan[0].length);
  const tapNum = (k: string): number | null => {
    const ms = [...tail.matchAll(new RegExp(`^#\\s+${k}\\s+(\\d+)\\s*$`, 'gm'))];
    return ms.length ? Number(ms[ms.length - 1]![1]) : null;
  };
  const p = tapNum('pass');
  if (p === null && tapNum('tests') === null) return null;
  let sub: string | null = null;
  let hasChild = false;
  let ghostFilePasses = 0;
  for (const line of body.split(/\r?\n/)) {
    const top = line.match(/^# Subtest: (.+)$/);
    if (top) {
      sub = top[1]!.trim();
      hasChild = false;
      continue;
    }
    if (/^\s+# Subtest:/.test(line)) {
      hasChild = true;
      continue;
    }
    const okM = line.match(/^(not )?ok \d+ - (.+)$/);
    if (okM) {
      const nm = okM[2]!.trim();
      if (!okM[1] && !hasChild && (sub === null || sub === nm) && GHOST_FILE_RE.test(nm)) ghostFilePasses += 1;
      sub = null;
      hasChild = false;
    }
  }
  return {
    passed: Math.max(0, (p ?? 0) - ghostFilePasses),
    failed: (tapNum('fail') ?? 0) + (tapNum('cancelled') ?? 0),
    skipped: (tapNum('skipped') ?? 0) + (tapNum('todo') ?? 0),
  };
}

const REPORT_PARSERS: Readonly<Record<Exclude<ReportFormat, 'vitest-json' | 'jest-json'>, (s: string) => MachineReportCounts | null>> = {
  'junit-xml': parseJunitXml,
  'unittest-text': parseUnittestText,
  'go-json': parseGoJson,
  'cargo-json': parseCargoJson,
  'node-tap': parseNodeTap,
};

/** 解析各测试框架机器报告，提取精确的 passed / failed / skipped 计数。 */
export function parseMachineReport(
  format: ReportFormat,
  content: string,
  lineFiltered?: ReadonlyMap<string, ReadonlySet<number>>,
): MachineReportCounts | null {
  const s = content.trim();
  if (!s) return null;
  if (format === 'vitest-json' || format === 'jest-json') return parseVitestJestJson(format, s, lineFiltered);
  return REPORT_PARSERS[format](s);
}

/** Upper bound on failing identifiers carried on a receipt: the baseline signature must stay O(1)-ish in size. */
export const MAX_FAILED_TEST_IDS = 200;

/** Formats whose machine report names executed cases (`unittest-text` does not, though it may print FAIL lines). */
export const ID_BEARING_FORMATS: ReadonlySet<ReportFormat> = new Set<ReportFormat>([
  'vitest-json',
  'jest-json',
  'junit-xml',
  'go-json',
  'cargo-json',
  'node-tap',
]);

const FAILED_ID_EXTRACTORS: Readonly<Record<Exclude<ReportFormat, 'unittest-text'>, (s: string) => string[]>> = {
  'vitest-json': vjFailedIds,
  'jest-json': vjFailedIds,
  'junit-xml': junitFailedIds,
  'go-json': goFailedIds,
  'cargo-json': cargoFailedIds,
  'node-tap': tapFailedIds,
};

function unittestFailedIds(s: string): string[] | undefined {
  const ids = [...s.matchAll(/^(?:FAIL|ERROR):\s+(\S+)\s+\(([^)]+)\)/gm)].map((m) => `${m[2]!.trim()}::${m[1]!.trim()}`);
  return ids.length > 0 ? [...new Set(ids)].sort().slice(0, MAX_FAILED_TEST_IDS) : undefined;
}

/** `undefined` when the format cannot name failing cases; otherwise the (possibly empty) capped, de-duplicated list. */
export function extractFailedTestIds(format: ReportFormat, content: string): string[] | undefined {
  const s = content.trim();
  if (format === 'unittest-text') return s ? unittestFailedIds(s) : undefined;
  if (!ID_BEARING_FORMATS.has(format)) return undefined;
  if (!s) return [];
  const ids = FAILED_ID_EXTRACTORS[format as Exclude<ReportFormat, 'unittest-text'>](s);
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))].sort().slice(0, MAX_FAILED_TEST_IDS);
}

function vjFailedIds(s: string): string[] {
  let d: VitestJestJson;
  try {
    d = JSON.parse(s.includes('{') ? s.slice(s.indexOf('{')) : s) as VitestJestJson;
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const r of d.testResults ?? []) {
    const file = typeof r.name === 'string' ? r.name : '';
    for (const a of r.assertionResults ?? []) {
      if (a.status !== 'failed') continue;
      const name = [a.fullName, [...(a.ancestorTitles ?? []), a.title].filter(Boolean).join(' > ')].find((v) => typeof v === 'string' && v.trim());
      ids.push(name ? `${file}::${name}` : file || 'unknown');
    }
    if (!(r.assertionResults ?? []).some((a) => a.status === 'failed') && r.status === 'failed') ids.push(`${file}::<suite failed>`);
  }
  return ids;
}

function junitFailedIds(s: string): string[] {
  const ids: string[] = [];
  // Self-closing form first so a `<testcase ... />` cannot swallow the next case's body.
  for (const m of s.matchAll(/<testcase\b([^>]*?)\/>|<testcase\b([^>]*)>([\s\S]*?)<\/testcase>/g)) {
    const attrs = m[1] ?? m[2] ?? '';
    const body = m[3] ?? '';
    if (!/<(?:failure|error)\b/.test(body)) continue;
    const attr = (k: string): string => (attrs.match(new RegExp(`\\b${k}="([^"]*)"`))?.[1] ?? '').trim();
    const name = attr('name');
    const cls = attr('classname');
    ids.push(cls && name ? `${cls}::${name}` : name || cls || '<unknown testcase>');
  }
  return ids;
}

function goFailedIds(s: string): string[] {
  const ids: string[] = [];
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { Action?: string; Test?: string; Package?: string };
      if (ev.Action === 'fail' && typeof ev.Test === 'string' && ev.Test) ids.push(`${ev.Package ?? ''}:${ev.Test}`);
    } catch {
      // ignore non-json lines
    }
  }
  if (ids.length === 0) for (const m of s.matchAll(/^--- FAIL: (\S+).*$/gm)) ids.push(m[1]!);
  return ids;
}

function cargoFailedIds(s: string): string[] {
  const ids: string[] = [];
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; event?: string; name?: string };
      if (ev.type === 'test' && ev.event === 'failed' && typeof ev.name === 'string') ids.push(ev.name);
    } catch {
      // ignore non-json lines
    }
  }
  if (ids.length === 0) for (const m of s.matchAll(/^test (\S+) \.\.\. (?:FAILED|ignored|ok)\b/gm)) if (m[0]!.includes('FAILED')) ids.push(m[1]!);
  return ids;
}

/**
 * `node --test` TAP: every `not ok N - name` is a failure; the YAML block that follows carries `location: '<file>:l:c'`,
 * giving the stable `<reported path>::name` id (multiple files add an extra file-level Subtest, which only repeats the file).
 */
function tapFailedIds(s: string): string[] {
  const ids: string[] = [];
  let pending: string | null = null;
  const flush = (): void => {
    if (pending !== null) ids.push(pending);
    pending = null;
  };
  for (const line of s.split(/\r?\n/)) {
    const notOk = line.match(/^\s*not ok \d+ - (.+)$/);
    if (notOk) {
      flush();
      pending = notOk[1]!.trim();
      continue;
    }
    if (pending === null) continue;
    const loc = line.match(/^\s+location: '(.+?):\d+:\d+'\s*$/);
    if (loc) {
      // Keep the path exactly as the framework reported it (absolute for node --test), as for vitest/jest `name`.
      pending = `${loc[1]!.trim()}::${pending}`;
      flush();
      continue;
    }
    if (/^\s*\.\.\.\s*$/.test(line)) flush();
  }
  flush();
  return ids;
}

/** Extracts sorted failure messages from a Vitest or Jest JSON report for failure-digest calculation. */
export function extractVjFailureMessages(content: string): string[] {
  const s = content.trim();
  if (!s) return [];
  let d: VitestJestJson;
  try {
    d = JSON.parse(s.includes('{') ? s.slice(s.indexOf('{')) : s) as VitestJestJson;
  } catch {
    return [];
  }
  const msgs: string[] = [];
  for (const r of d.testResults ?? []) {
    for (const a of r.assertionResults ?? []) {
      if (a.status === 'failed' && Array.isArray(a.failureMessages)) msgs.push(...a.failureMessages);
    }
    if (r.status === 'failed' && typeof r.message === 'string' && r.message.trim()) msgs.push(r.message);
  }
  return [...new Set(msgs.map((m) => m.trim()).filter(Boolean))].sort().slice(0, 20);
}

/** 统一 LCOV 解析器：提取命中源码相对路径与行覆盖率。 */
/* ------------------------------------------------------------------------------------------------
 * V2-R8: receipt reconciliation. A behavioural oracle receipt must prove the locked tests actually ran: the lexical test-case
 * count of a locked file (NOT an AST), the executed case count from an id-bearing machine report, and the verdict.
 * ---------------------------------------------------------------------------------------------- */

const TEST_CASE_RE = /\b(?:it|test)\s*\(|\bdef\s+test_\w+|\bfunc\s+Test\w+\s*\(|#\[(?:tokio::)?test\b/g;
// JS `.skip` / `.todo` / `.only` / `xit(` forms never match TEST_CASE_RE (no `it(`/`test(` there), so only the markers that sit ON a counted
// registration are subtracted: `t.Skip(` in a Go `func Test`, `#[ignore]` on a Rust `#[test]`, `pytest.mark.skip` on a `def test_`.
const SKIP_MARKER_RE = /@pytest\.mark\.skip\b|pytest\.skip\s*\(|unittest\.skip\b|\bt\.Skip\s*\(|#\[ignore\b/g;

/** Length-preserving mask of string / template / comment spans so lexical probes never fire inside literals. */
function maskLiteralsForCount(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1: string) => p1 + m.slice(p1.length).replace(/[^\n]/g, ' '))
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * Lexical test-case count of one test file: `it(` / `test(` / `def test_` / `func Test` / `#[test]` / `#[tokio::test]`
 * registrations minus `.skip` / `.todo` / `.only` / `xit` / `pytest.mark.skip` / `t.Skip(` / `#[ignore]` markers.
 */
export function countLexicalTestCases(text: string): number {
  const masked = maskLiteralsForCount(text);
  const cases = (masked.match(TEST_CASE_RE) ?? []).length;
  const skipped = (masked.match(SKIP_MARKER_RE) ?? []).length;
  return Math.max(0, cases - skipped);
}

/** Name-filter flags: `-t` / `--testNamePattern` / `-k` / `--grep` / `-n` (split or `=`), Vitest `:line[:col]`, or Cargo positional filters. */
const NAME_FILTER_RE = /^(?:-t|-k|-n|-run|--testNamePattern|--test-name-pattern|--grep)(?:=|$)/;
const LINE_FILTER_RE = /:\d+(?::\d+)?$/;
export const VITEST_BOOL_FLAG_RE =
  /^(?:-u|--(?:no-[A-Za-z0-9.-]+|run|includeTaskLocation|globals|dom|isolate|fileParallelism|expandSnapshotDiff|disableConsoleIntercept|printConsoleTrace|hideSkippedTests|logHeapUsage|update|allowOnly|clearScreen|color))$/;
const CARGO_VAL_FLAG_RE =
  /^(?:-[pFjZ]|--(?:package|bin|example|test|bench|exclude|features|target|target-dir|jobs|profile|color|message-format|manifest-path|config))$/;
const CARGO_DD_OK_RE = /^(?:--nocapture|--quiet|-q|--exact|--ignored|--show-output|(?:--color|--format|-Z)(?:=.*)?)$/;
const CARGO_DD_VAL_RE = /^(?:--color|--format|-Z)$/;

function cargoNameFilterTokens(args: readonly string[]): string[] {
  const hits: string[] = [];
  const dd = args.indexOf('--');
  const pre = dd >= 0 ? args.slice(0, dd) : args;
  for (let i = 0; i < pre.length; i += 1) {
    const a = pre[i]!;
    if (a.startsWith('-')) {
      if (NAME_FILTER_RE.test(a)) hits.push(a);
      if (!a.includes('=') && CARGO_VAL_FLAG_RE.test(a) && pre[i + 1]) i += 1;
    } else if (!a.startsWith('.') && !a.includes('/') && !a.includes('\\')) {
      hits.push(a);
    }
  }
  if (dd < 0) return hits;
  const post = args.slice(dd + 1);
  for (let i = 0; i < post.length; i += 1) {
    const a = post[i]!;
    if (CARGO_DD_VAL_RE.test(a) && post[i + 1]) i += 1;
    else if (!CARGO_DD_OK_RE.test(a)) hits.push(a);
  }
  return hits;
}

function findNameFilterTokens(argv: readonly string[]): string[] {
  const unwrapped = unwrapRunnerHead(argv);
  if (unwrapped.ok && unwrapped.head === 'cargo' && unwrapped.rest[0] === 'test') {
    return cargoNameFilterTokens(unwrapped.rest.slice(1));
  }
  const isVitest = unwrapped.ok && unwrapped.head === 'vitest';
  const hits: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (NAME_FILTER_RE.test(a)) {
      hits.push(a);
      continue;
    }
    if (a.startsWith('-')) {
      if (isVitest && !a.includes('=') && !VITEST_BOOL_FLAG_RE.test(a) && argv[i + 1] && !argv[i + 1]!.startsWith('-')) i += 1;
      continue;
    }
    if (LINE_FILTER_RE.test(a)) hits.push(a);
  }
  return hits;
}

export const argvHasNameFilter = (argv: readonly string[]): boolean => findNameFilterTokens(argv).length > 0;

/**
 * Executed (passed + failed, never skipped / todo / pending) case count from an id-bearing machine report, or null when the
 * format cannot name cases (`unittest-text`) or the report is empty — counts are then the fallback.
 */
/** `[passed-or-failed test cases]` counter over one JSON-lines report (go-json / cargo-json). */
function countJsonLineCases(s: string, hit: (ev: { Action?: string; Test?: string; type?: string; event?: string }) => boolean): number {
  let n = 0;
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      if (hit(JSON.parse(line) as { Action?: string; Test?: string; type?: string; event?: string })) n += 1;
    } catch {
      // ignore non-json lines
    }
  }
  return n;
}

function cargoExecutedCount(s: string): number | null {
  let hasTestJson = false;
  let n = 0;
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; event?: string };
      if (ev.type !== 'test') continue;
      hasTestJson = true;
      if (ev.event === 'ok' || ev.event === 'failed') n += 1;
    } catch {
      // ignore non-json lines
    }
  }
  if (hasTestJson) return n;
  const lineCount = [...s.matchAll(/^test \S+ \.\.\. (?:ok|FAILED)\b/gm)].length;
  if (lineCount > 0) return lineCount;
  // Stable `cargo test --quiet` prints `running N test(s)` + dots + `test result: ok. N passed; ...` without per-test lines: fall back to counts.
  const quietRust = /^running [1-9]\d* tests?\b/m.test(s) && /^test result: (?:ok|FAILED)\.\s+\d+ passed;\s+\d+ failed;/m.test(s);
  return quietRust ? null : 0;
}

function vjExecutedCount(s: string): number {
  let d: VitestJestJson;
  try {
    d = JSON.parse(s.includes('{') ? s.slice(s.indexOf('{')) : s) as VitestJestJson;
  } catch {
    return 0;
  }
  let n = 0;
  for (const r of d.testResults ?? []) for (const a of r.assertionResults ?? []) if (a.status === 'passed' || a.status === 'failed') n += 1;
  return n;
}

function junitExecutedCount(s: string): number {
  let n = 0;
  for (const m of s.matchAll(/<testcase\b([^>]*?)\/>|<testcase\b([^>]*)>([\s\S]*?)<\/testcase>/g)) if (!/<skipped\b/.test(m[0])) n += 1;
  return n;
}

/** `node --test` TAP: every `ok` / `not ok` case line, minus SKIP / TODO directives and the file-level ghost pass. */
function tapExecutedCount(s: string): number {
  let n = 0;
  for (const line of s.split(/\r?\n/)) {
    const m = /^\s*(?:not )?ok \d+ - (.+)$/.exec(line);
    if (!m || /#\s*(?:SKIP|TODO)\b/.test(m[1]!)) continue;
    if (!GHOST_FILE_RE.test(m[1]!.trim())) n += 1;
  }
  return n;
}

const EXECUTED_COUNTERS: Readonly<Record<Exclude<ReportFormat, 'unittest-text'>, (s: string) => number | null>> = {
  'vitest-json': vjExecutedCount,
  'jest-json': vjExecutedCount,
  'junit-xml': junitExecutedCount,
  'go-json': (s) => countJsonLineCases(s, (ev) => Boolean(ev.Test) && (ev.Action === 'pass' || ev.Action === 'fail')),
  'cargo-json': cargoExecutedCount,
  'node-tap': tapExecutedCount,
};

/**
 * Executed (passed + failed, never skipped / todo / pending) case count from an id-bearing machine report, or null when the
 * format cannot name cases (`unittest-text`) or the report is empty — counts are then the fallback.
 */
export function extractExecutedTestCount(format: ReportFormat, content: string): number | null {
  const s = content.trim();
  if (!s || format === 'unittest-text') return null;
  return EXECUTED_COUNTERS[format]?.(s) ?? null;
}

/** Receipt plus the R8 executed-case count the runner attaches from the machine report (absent when the report cannot name cases). */
export type ExecutedTestReceipt = OracleExecutionReceipt & { readonly executedTestCount?: number };

export type ReceiptReconcileInput = {
  readonly receipt: ExecutedTestReceipt;
  readonly argv: readonly string[];
  /** Sum of `countLexicalTestCases` over the locked test files; 0 = nothing countable (fallback, no partial verdict). */
  readonly lexicalCount: number;
  readonly coverageEnforcement?: 'strict' | 'warn' | 'off' | undefined;
};
export type ReceiptReconcileVerdict = { readonly ok: true } | { readonly ok: false; readonly code: BerryErrorCode; readonly reason: string };

/**
 * R8 verdict: `ORACLE_NOT_EXECUTED` when passed + failed is 0 or executedTestCount is 0 (also under `coverageEnforcement: 'off'`);
 * `ORACLE_PARTIALLY_EXECUTED` when argv carries a name filter and fewer cases executed (report identifiers when the report
 * names them, else passed + failed) than the locked files lexically declare, unless `coverageEnforcement` is `'off'`.
 */
export function reconcileReceiptWithLockedTests(input: ReceiptReconcileInput): ReceiptReconcileVerdict {
  const { receipt: r, argv, lexicalCount, coverageEnforcement } = input;
  const counted = r.passedCount + r.failedCount;
  const executed = typeof r.executedTestCount === 'number' ? r.executedTestCount : counted;
  if (counted === 0 || executed === 0) {
    return {
      ok: false,
      code: 'ORACLE_NOT_EXECUTED',
      reason: `Oracle ${r.oracleId} receipt proves no test ran (passed=${r.passedCount}, failed=${r.failedCount}, executed=${executed}): the locked tests were not executed`,
    };
  }
  const filters = findNameFilterTokens(argv);
  if (filters.length === 0 || lexicalCount === 0 || coverageEnforcement === 'off') return { ok: true };
  if (executed < lexicalCount) {
    return {
      ok: false,
      code: 'ORACLE_PARTIALLY_EXECUTED',
      reason:
        `Oracle ${r.oracleId} executed ${executed} of ${lexicalCount} lexically declared locked test case(s) under a name filter ` +
        `(${filters.join(' ')}): the locked tests did not all run`,
    };
  }
  return { ok: true };
}
