/**
 * Rung 3/4 传递式测试底座闭包原地验证、进程组回收、统一覆盖率与 2 探针 Flaky 鉴伪（Layer 1，零 DSH 依赖）。
 * 契约见 docs/ARCHITECTURE.md §3.3 & §4.3 与 .agents/plans/engines/design.md §3。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyFailure,
  sha256Hex,
  type BerryErrorCode,
  type CancelSignal,
  type FailureCategory,
  type InPlaceOracleInput,
  type OracleExecutionReceipt,
  type TimeoutTier,
} from '@berrycode/core';
import { collectOracleCoverageSummary, resolveCrossLangBuildArgv } from './coverage-diff.js';
import { realpathOf as safeReal, toPosixPath as normPath } from './git-workspace.js';
import {
  computeTestClosureHashes,
  computeWorktreeDigest,
  isDir,
  isFile,
  isInsideRoot,
  verifyTestClosureHashes,
} from './judge-closure.js';
import { relockResolvedUnresolved } from './judge-closure-relock.js';
import {
  augmentWithMachineReport,
  extractExecutedTestCount,
  extractFailedTestIds,
  extractVjFailureMessages,
  ID_BEARING_FORMATS,
  parseMachineReport,
  stripBin,
  validateOracleArgv,
  VITEST_BOOL_FLAG_RE,
  type CoverageSummary,
  type ExecutedTestReceipt,
  type MachineReportCounts,
  type ReportFormat,
  type TestFramework,
} from './judge-reports.js';

export { computeTestClosureHashes, computeWorktreeDigest, verifyTestClosureHashes, type ClosureVerifyResult } from './judge-closure.js';
export { relockResolvedUnresolved } from './judge-closure-relock.js';
export {
  augmentWithMachineReport,
  extractFailedTestIds,
  MAX_FAILED_TEST_IDS,
  parseMachineReport,
  reconcileReceiptWithLockedTests,
  validateOracleArgv,
  argvHasNameFilter,
  countLexicalTestCases,
  type ArgvValidationResult,
  type AugmentedArgv,
  type CoverageSummary,
  type ExecutedTestReceipt,
  type ReceiptReconcileInput,
  type ReceiptReconcileVerdict,
  type MachineReportCounts,
  type ReportFormat,
  type TestFramework,
} from './judge-reports.js';

export interface SpawnGroupOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs: number;
  readonly signal?: CancelSignal | undefined;
}

export interface SpawnGroupResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly pid: number | undefined;
}

export interface RunOracleOptions {
  readonly signal?: CancelSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly computeTreeDigest?: ((repoRoot: string) => Promise<string>) | undefined;
  readonly knownShadowCheckDirs?: readonly string[] | undefined;
  readonly runBuildBeforeTest?: boolean | undefined;
  /** LCOV file name inside the per-oracle report dir (paths outside it, or files older than the run, are ignored). */
  readonly lcovPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface FlakyProbeInput {
  readonly oracleInput: InPlaceOracleInput;
  readonly touchesChangedSurface: boolean;
  readonly initialReceipt?: OracleExecutionReceipt | undefined;
  readonly options?: RunOracleOptions | undefined;
  readonly maxProbes?: number | undefined;
}

export interface FlakyProbeResult {
  readonly category: FailureCategory;
  readonly probesRun: number;
  readonly passedOnProbe: number | null;
  readonly receipts: readonly OracleExecutionReceipt[];
}

export const TIMEOUT_TIER_MS: Readonly<Record<TimeoutTier, number>> = {
  fast_30s: 30_000,
  integration_300s: 300_000,
  heavy_600s: 600_000,
};

const SECRET_ENV_RE =
  /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)$|^(?:(?:AWS|OPENAI|ANTHROPIC|DEEPSEEK|LD|DYLD)_|CARGO_TARGET_.+_(?:RUNNER|LINKER|RUST(?:DOC)?FLAGS)$|CARGO_BUILD_RUST(?:C(?:_WRAPPER|_WORKSPACE_WRAPPER)?|DOC(?:FLAGS)?|FLAGS)$|CARGO_ENCODED_RUST(?:DOC)?FLAGS$|RUST(?:FLAGS|C(?:_WRAPPER|_WORKSPACE_WRAPPER)?|DOC(?:FLAGS)?)$|GO(?:FLAGS|ENV)$|PYTEST_(?:ADDOPTS|PLUGINS)$|PYTHON(?:STARTUP|INSPECT|PATH|USERBASE)$|NODE_(?:OPTIONS|PATH)$|BASH_ENV$|ENV$|PERL5OPT$|RUBYOPT$)/i;
const MAX_CAPTURE_BYTES = 512 * 1024;

const isCancelSignal = (v: RunOracleOptions | CancelSignal | undefined): v is CancelSignal =>
  v !== undefined && 'aborted' in v && typeof v.aborted === 'boolean';

const sanitizeEnv = (base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  Object.assign(Object.fromEntries(Object.entries(base).filter(([k, v]) => v !== undefined && !SECRET_ENV_RE.test(k))), extra);

/** 绑定 127.0.0.1:0 获取立即可用的动态端口。 */
export function allocateEphemeralPort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((e) => (e ? rej(e) : res(port)));
    });
  });
}

function killGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  for (const t of [-pid, pid]) {
    try {
      process.kill(t, 'SIGKILL');
    } catch {
      // ESRCH
    }
  }
}

/** 以 detached: true 启动子进程并在超时/取消/退出时按 -pgid 强杀整组孤儿进程。 */
export function spawnWithGroupKill(argv: readonly string[], opts: SpawnGroupOptions): Promise<SpawnGroupResult> {
  const start = Date.now();
  if (opts.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
      durationMs: 0,
      pid: undefined,
    });
  }
  return new Promise((res) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const cap = (b: string, c: Buffer): string => {
      const n = b + c.toString('utf8');
      return n.length > MAX_CAPTURE_BYTES ? n.slice(-MAX_CAPTURE_BYTES) : n;
    };
    child.stdout?.on('data', (c: Buffer) => {
      stdout = cap(stdout, c);
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr = cap(stderr, c);
    });
    const onAbort = (): void => {
      aborted = true;
      killGroup(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, Math.max(1, opts.timeoutMs)).unref();
    const isDomSig = opts.signal && 'addEventListener' in opts.signal && typeof (opts.signal as AbortSignal).addEventListener === 'function';
    const poll =
      !isDomSig && opts.signal
        ? setInterval(() => {
            if (opts.signal?.aborted) onAbort();
          }, 50).unref()
        : undefined;
    const finish = (exitCode: number | null, sig: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (isDomSig) (opts.signal as AbortSignal).removeEventListener('abort', onAbort);
      killGroup(child.pid);
      res({ exitCode, signal: sig, stdout, stderr, timedOut, aborted, durationMs: Date.now() - start, pid: child.pid });
    };
    if (isDomSig) (opts.signal as AbortSignal).addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1, null);
    });
    child.once('exit', () => {
      if (child.pid && child.pid > 0) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // ESRCH
        }
      }
    });
    child.once('close', (code, sig) => finish(code, sig));
  });
}

type ReceiptMaker = (
  ok: boolean,
  summary: string,
  exitCode?: number | null,
  c?: MachineReportCounts,
  cov?: CoverageSummary,
  errorCode?: BerryErrorCode,
  failureCategory?: FailureCategory,
  failureDigest?: string,
) => OracleExecutionReceipt;

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const TAP_DUR_RE = /\bduration_ms\s*:\s*\d+(?:\.\d+)?/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
const CLOCK_TIME_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|ns|us|µs|s)\b/gi;
const FILE_URL_RE = /\bfile:\/\/[^\s)]+/gi;
const PY_FILE_QUOTE_RE = /\bFile\s+"[^"]+"/g;
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s:()'"\x60,;]+(?::\d+(?::\d+)?)?/g;
const POSIX_ABS_PATH_RE = /(?:^|(?<=[\s(\["'=]))(?:\/[^/\s:()'"\x60,;]+)+(?::\d+(?::\d+)?)?/g;
const REL_SLASH_PATH_RE = /(?:^|(?<=[\s(\["'=]))(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]*(?::\d+(?::\d+)?)?/g;
const FILE_LINE_RE = /\b[\w.-]+\.[A-Za-z][A-Za-z0-9]*:\d+(?::\d+)?\b/g;
const LINE_COL_NUM_RE = /(?<=[^\d\s]):\d+(?::\d+)?\b|:\d+:\d+\b/g;
const LINE_WORD_RE = /\bline\s+\d+\b/gi;
const COL_WORD_RE = /\bcol(?:umn)?\s+\d+\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]{4,}\b/gi;
const STREAM_ERR_RE = /\b(?:error|exception|fail(?:ed)?|panic|assertion|syntaxerror|typeerror|referenceerror|rangeerror|cannot|err_)\b/i;

/** Strips volatile paths, line/column numbers, timestamps, durations, and ANSI codes from a failure excerpt. */
export function normalizeFailureExcerpt(raw: string): string {
  return raw
    .replace(ANSI_RE, '')
    .replace(TAP_DUR_RE, 'duration_ms:<dur>')
    .replace(ISO_TS_RE, '<ts>')
    .replace(CLOCK_TIME_RE, '<time>')
    .replace(DURATION_RE, '<dur>')
    .replace(FILE_URL_RE, '<path>')
    .replace(PY_FILE_QUOTE_RE, 'File <path>')
    .replace(WIN_ABS_PATH_RE, '<path>')
    .replace(POSIX_ABS_PATH_RE, '<path>')
    .replace(REL_SLASH_PATH_RE, '<path>')
    .replace(FILE_LINE_RE, '<path>')
    .replace(LINE_COL_NUM_RE, ':<n>')
    .replace(LINE_WORD_RE, 'line <n>')
    .replace(COL_WORD_RE, 'col <n>')
    .replace(HEX_ADDR_RE, '<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2048);
}

function junitFailureExcerpt(s: string): string {
  const msgs: string[] = [];
  const re = /<(failure|error)\b([^>]*)>([\s\S]*?)<\/\1>|<(failure|error)\b([^>]*?)\/>/g;
  for (const m of s.matchAll(re)) {
    const attrs = m[2] ?? m[5] ?? '';
    const typ = attrs.match(/\btype="([^"]*)"/)?.[1]?.trim() ?? '';
    const msg = attrs.match(/\bmessage="([^"]*)"/)?.[1]?.trim() ?? '';
    const combined = [typ, msg, (m[3] ?? '').trim()].filter(Boolean).join(' ');
    if (combined) msgs.push(combined);
  }
  return [...new Set(msgs)].sort().slice(0, 20).join('\n');
}

function goFailureExcerpt(s: string): string {
  const outByKey = new Map<string, string[]>();
  const failedKeys = new Set<string>();
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { Action?: string; Package?: string; Test?: string; Output?: string };
      const key = `${ev.Package ?? ''}:${ev.Test ?? ''}`;
      if (ev.Action === 'output' && typeof ev.Output === 'string' && !/^===\s+(?:RUN|PAUSE|CONT)\b/.test(ev.Output)) {
        const arr = outByKey.get(key) ?? [];
        arr.push(ev.Output.trimEnd());
        outByKey.set(key, arr);
      } else if (ev.Action === 'fail' || ev.Action === 'build-fail') {
        failedKeys.add(key);
      }
    } catch {
      /* ignore */
    }
  }
  const msgs = [...failedKeys].sort().map((k) => (outByKey.get(k) ?? []).join('\n').trim()).filter(Boolean);
  if (msgs.length > 0) return msgs.slice(0, 20).join('\n');
  return [...s.matchAll(/^--- FAIL:[\s\S]*?(?=\r?\n(?:---|===|FAIL|PASS)|$(?![\s\S]))/gm)]
    .map((m) => m[0].trim())
    .sort()
    .slice(0, 20)
    .join('\n');
}

function cargoFailureExcerpt(s: string): string {
  const msgs: string[] = [];
  for (const line of s.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as {
        reason?: string;
        message?: { level?: string; message?: string; rendered?: string };
        type?: string;
        event?: string;
        name?: string;
        stdout?: string;
      };
      if (ev.reason === 'compiler-message' && ev.message?.level === 'error') {
        msgs.push(ev.message.rendered ?? ev.message.message ?? '');
      } else if (ev.type === 'test' && ev.event === 'failed' && ev.stdout) {
        msgs.push(`${ev.name ?? ''} ${ev.stdout}`);
      }
    } catch {
      /* ignore */
    }
  }
  if (msgs.length === 0) {
    for (const m of s.matchAll(/^---- \S+ stdout ----\r?\n([\s\S]*?)(?=\r?\n---- |\r?\nfailures:|$(?![\s\S]))/gm)) msgs.push(m[1]!.trim());
    for (const m of s.matchAll(/^(?:error(?:\[E\d+\])?:.*|thread '[^']+' panicked at.*)$/gm)) msgs.push(m[0]);
  }
  return [...new Set(msgs.map((m) => m.trim()).filter(Boolean))].sort().slice(0, 20).join('\n');
}

function tapFailureExcerpt(s: string): string {
  const blocks: string[] = [];
  let inYaml = false;
  let cur: string[] = [];
  for (const line of s.split(/\r?\n/)) {
    if (/^\s*---\s*$/.test(line)) {
      inYaml = true;
      cur = [];
    } else if (inYaml && /^\s*\.\.\.\s*$/.test(line)) {
      inYaml = false;
      if (cur.length > 0) blocks.push(cur.join('\n'));
    } else if (inYaml && !/^\s*(?:duration_ms|location|type):/.test(line)) {
      const t = line.trim();
      if (t) cur.push(t);
    }
  }
  return [...new Set(blocks)].sort().slice(0, 20).join('\n');
}

function unittestFailureExcerpt(s: string): string {
  return s
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l && !/^={10,}$|^-{10,}$|^Ran \d+ tests? in \d+(?:\.\d+)?s/.test(l))
    .slice(0, 80)
    .join('\n');
}

const REPORT_EXCERPT_EXTRACTORS: Readonly<Record<ReportFormat, (s: string) => string>> = {
  'vitest-json': (s) => extractVjFailureMessages(s).join('\n'),
  'jest-json': (s) => extractVjFailureMessages(s).join('\n'),
  'junit-xml': junitFailureExcerpt,
  'go-json': goFailureExcerpt,
  'cargo-json': cargoFailureExcerpt,
  'node-tap': tapFailureExcerpt,
  'unittest-text': unittestFailureExcerpt,
};

function fallbackStreamExcerpt(stderr: string, stdout: string): string {
  const text = stderr.trim() || stdout.trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hits = lines.filter((l) => STREAM_ERR_RE.test(l));
  return (hits.length > 0 ? hits : lines.slice(-15)).slice(0, 30).join('\n');
}

/** Extracts a bounded, normalized SHA-256 digest of failure details from a machine report or stderr/stdout fallback. */
export function extractFailureDigest(
  format: ReportFormat,
  content: string,
  stderr = '',
  stdout = '',
): string | undefined {
  const rawReportExcerpt = content.trim() ? REPORT_EXCERPT_EXTRACTORS[format](content) : '';
  const raw = rawReportExcerpt.trim() || fallbackStreamExcerpt(stderr, stdout);
  const norm = raw ? normalizeFailureExcerpt(raw) : '';
  return norm ? sha256Hex(norm) : undefined;
}

function checkUnittestStartDirs(argv: readonly string[], runCwd: string, absRoot: string): string | null {
  for (let i = Math.max(0, argv.indexOf('unittest') + 1); i < argv.length; i += 1) {
    const a = argv[i]!;
    const rawDir =
      a === '-s' || a === '--start-directory'
        ? (argv[++i] ?? '')
        : a.startsWith('--start-directory=')
          ? a.slice(18)
          : null;
    if (rawDir === null) continue;
    const d = safeReal(resolve(runCwd, rawDir));
    if (!rawDir || (d !== absRoot && !isInsideRoot(d, absRoot)) || !isDir(d)) {
      return `Oracle unittest start-directory outside repoRoot or missing: ${rawDir}`;
    }
  }
  return null;
}

function extractVitestLineFilters(argv: readonly string[], runCwd: string): Map<string, Set<number>> {
  const vitestLines = new Map<string, Set<number>>();
  const vStart = argv.findIndex((a) => stripBin(a) === 'vitest') + 1;
  const unfiltered: { raw: string; real: string }[] = [];
  for (let i = Math.max(1, vStart); i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      if (!a.includes('=') && !VITEST_BOOL_FLAG_RE.test(a) && argv[i + 1] && !argv[i + 1]!.startsWith('-')) i += 1;
      continue;
    }
    if (i === vStart && (a === 'run' || a === 'related')) continue;
    const m = /^(.+):(\d+)(?::\d+)?$/.exec(a);
    if (m) {
      const k = safeReal(resolve(runCwd, m[1]!));
      const set = vitestLines.get(k) ?? new Set<number>();
      set.add(Number(m[2]));
      vitestLines.set(k, set);
    } else {
      unfiltered.push({ raw: normPath(a), real: safeReal(resolve(runCwd, a)) });
    }
  }
  for (const k of [...vitestLines.keys()]) {
    if (unfiltered.some((u) => k === u.real || (u.raw !== '' && (u.raw === '.' || k.includes(u.raw))))) {
      vitestLines.delete(k);
    }
  }
  return vitestLines;
}

async function runBuildBeforeTestPhase(
  input: InPlaceOracleInput,
  opts: RunOracleOptions,
  absRoot: string,
  runCwd: string,
  timeoutMs: number,
  digestFn: (repoRoot: string) => Promise<string>,
  beforeDigest: string,
  mk: ReceiptMaker,
): Promise<
  | { readonly ok: true; readonly buildVerified: boolean; readonly nextDigest: string }
  | { readonly ok: false; readonly receipt: OracleExecutionReceipt }
> {
  const buildArgv = opts.runBuildBeforeTest ? resolveCrossLangBuildArgv(runCwd) : null;
  if (!buildArgv) return { ok: true, buildVerified: false, nextDigest: beforeDigest };
  const preSrc = !opts.computeTreeDigest && existsSync(join(absRoot, '.git')) ? await computeWorktreeDigest(input.repoRoot, true) : null;
  const b = await spawnWithGroupKill(buildArgv, {
    cwd: runCwd,
    env: sanitizeEnv(opts.env ?? process.env),
    timeoutMs,
    signal: opts.signal,
  });
  if (b.exitCode !== 0 || b.timedOut || b.aborted) {
    const receipt = mk(
      false,
      `Build-before-test failed: ${(b.stderr || b.stdout).trim().slice(-300)}`,
      b.exitCode,
      undefined,
      undefined,
      'ORACLE_FAILED',
      classifyFailure({ exitCode: b.exitCode, stderrTail: b.stderr.slice(-4096), infraTimeout: b.timedOut }),
      extractFailureDigest('node-tap', '', b.stderr, b.stdout),
    );
    return { ok: false, receipt };
  }
  const reLocked = relockResolvedUnresolved(input.repoRoot, input.lockedClosureHashes) ?? input.lockedClosureHashes;
  const c2 = verifyTestClosureHashes(input.repoRoot, reLocked, opts.knownShadowCheckDirs);
  if (!c2.ok) return { ok: false, receipt: mk(false, c2.detail ?? 'Closure tampered', null, undefined, undefined, 'FIREWALL_BLOCKED') };
  if (preSrc !== null) {
    if ((await computeWorktreeDigest(input.repoRoot, true)) !== preSrc) {
      return {
        ok: false,
        receipt: mk(false, 'Workspace mutated during build-before-test', null, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY'),
      };
    }
    return { ok: true, buildVerified: true, nextDigest: await digestFn(input.repoRoot) };
  }
  if ((await digestFn(input.repoRoot)) !== beforeDigest) {
    return {
      ok: false,
      receipt: mk(false, 'Workspace mutated during build-before-test', null, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY'),
    };
  }
  return { ok: true, buildVerified: false, nextDigest: beforeDigest };
}

const isIdlessSummaryReceipt = (
  reportFormat: ReportFormat,
  c: MachineReportCounts,
  executedTestCount: number | null,
  proc: SpawnGroupResult,
): boolean =>
  ID_BEARING_FORMATS.has(reportFormat) &&
  c.passed + c.failed > 0 &&
  executedTestCount === 0 &&
  (proc.exitCode === 0 || c.passed > 0);

function finalizeOracleReceipt(
  proc: SpawnGroupResult,
  parsed: MachineReportCounts | null,
  cov: CoverageSummary,
  timeoutMs: number,
  mk: ReceiptMaker,
  reportFormat: ReportFormat,
  executedTestCount: number | null,
): OracleExecutionReceipt {
  const c: MachineReportCounts = parsed ?? { passed: 0, failed: 0, skipped: 0 };
  if (proc.timedOut || proc.aborted) {
    return mk(
      false,
      proc.timedOut ? `Timed out after ${timeoutMs}ms` : 'Oracle aborted',
      proc.exitCode,
      c,
      cov,
      'ORACLE_FAILED',
      classifyFailure({ exitCode: proc.exitCode, stderrTail: proc.stderr.slice(-4096), infraTimeout: proc.timedOut }),
    );
  }
  if (c.passed === 0 && c.failed === 0 && c.skipped === 0 && proc.signal === null && proc.exitCode !== 137 && (proc.exitCode === 0 || parsed !== null)) {
    return mk(false, 'Zero tests executed', proc.exitCode, c, cov, 'ZERO_TESTS_EXECUTED');
  }
  if (c.skipped > 0) {
    return mk(false, `${c.skipped} skipped test(s) forbidden`, proc.exitCode, c, cov, 'ORACLE_FAILED', 'DETERMINISTIC_CODE_DEFECT');
  }
  if (isIdlessSummaryReceipt(reportFormat, c, executedTestCount, proc)) {
    return mk(
      false,
      `Oracle reported ${c.passed + c.failed} test(s) without executed case IDs (${reportFormat})`,
      proc.exitCode,
      c,
      cov,
      'ORACLE_NOT_EXECUTED',
      'DETERMINISTIC_CODE_DEFECT',
    );
  }
  if (proc.exitCode !== 0 || c.failed > 0) {
    return mk(
      false,
      `Oracle failed (exit=${proc.exitCode}, passed=${c.passed}, failed=${c.failed})`,
      proc.exitCode,
      c,
      cov,
      'ORACLE_FAILED',
      classifyFailure({
        exitCode: proc.exitCode,
        oomKilled: proc.signal === 'SIGKILL',
        stderrTail: (proc.stderr || proc.stdout).slice(-4096),
      }),
    );
  }
  return mk(true, `Oracle passed (${c.passed} passed)`, proc.exitCode, c, cov);
}

function preflightOracleInputs(
  input: InPlaceOracleInput,
  opts: RunOracleOptions,
  mk: ReceiptMaker,
):
  | { readonly ok: true; readonly framework: TestFramework; readonly absRoot: string; readonly runCwd: string }
  | { readonly ok: false; readonly receipt: OracleExecutionReceipt } {
  const val = validateOracleArgv(input.argv);
  if (!val.ok) return { ok: false, receipt: mk(false, val.reason, null, undefined, undefined, 'FIREWALL_BLOCKED') };
  const absRoot = safeReal(input.repoRoot);
  const runCwd = input.cwd ? safeReal(isAbsolute(input.cwd) ? resolve(input.cwd) : resolve(absRoot, input.cwd)) : input.repoRoot;
  if (input.cwd && ((runCwd !== absRoot && !isInsideRoot(runCwd, absRoot)) || !isDir(runCwd))) {
    return {
      ok: false,
      receipt: mk(false, `Oracle cwd outside repoRoot or missing: ${input.cwd}`, null, undefined, undefined, 'FIREWALL_BLOCKED'),
    };
  }
  if (val.framework === 'unittest') {
    const startDirErr = checkUnittestStartDirs(input.argv, runCwd, absRoot);
    if (startDirErr) return { ok: false, receipt: mk(false, startDirErr, null, undefined, undefined, 'FIREWALL_BLOCKED') };
  }
  const closure = verifyTestClosureHashes(input.repoRoot, input.lockedClosureHashes, opts.knownShadowCheckDirs);
  if (!closure.ok) {
    return { ok: false, receipt: mk(false, closure.detail ?? 'Closure tampered', null, undefined, undefined, 'FIREWALL_BLOCKED') };
  }
  return { ok: true, framework: val.framework, absRoot, runCwd };
}

function attachReceiptExtras(
  receipt: OracleExecutionReceipt,
  format: ReportFormat,
  rawReport: string,
  proc: SpawnGroupResult,
  failedTestIds: string[] | undefined,
  executedTestCount: number | null,
): ExecutedTestReceipt {
  const failureDigest = receipt.ok ? undefined : extractFailureDigest(format, rawReport, proc.stderr, proc.stdout);
  const extras = {
    ...(failedTestIds === undefined ? {} : { failedTestIds }),
    ...(executedTestCount === null ? {} : { executedTestCount }),
    ...(failureDigest === undefined ? {} : { failureDigest }),
  };
  return Object.keys(extras).length === 0 ? receipt : { ...receipt, ...extras };
}

async function executeAugmentedOracle(params: {
  readonly input: InPlaceOracleInput;
  readonly opts: RunOracleOptions;
  readonly framework: TestFramework;
  readonly runCwd: string;
  readonly timeoutMs: number;
  readonly start: number;
  readonly digestFn: (repoRoot: string) => Promise<string>;
  readonly beforeDigest: string;
  readonly buildVerified: boolean;
  readonly mk: ReceiptMaker;
}): Promise<ExecutedTestReceipt> {
  const { input, opts, framework, runCwd, timeoutMs, start, digestFn, beforeDigest, buildVerified, mk } = params;
  const port = await allocateEphemeralPort();
  const reportDir = mkdtempSync(join(tmpdir(), 'berry-oracle-'));
  const needsV8 = framework === 'vitest' || framework === 'jest' || framework === 'node-test';
  const v8Dir = needsV8 ? mkdtempSync(join(tmpdir(), 'berry-v8cov-')) : null;
  try {
    const aug = augmentWithMachineReport(input.argv, framework, reportDir);
    const extraEnv: Record<string, string> = {
      PORT: String(port),
      BERRY_TEST_PORT: String(port),
      ...(v8Dir ? { NODE_V8_COVERAGE: v8Dir } : {}),
      ...(framework === 'pytest' || framework === 'unittest' ? { PYTHONDONTWRITEBYTECODE: '1' } : {}),
    };
    const proc = await spawnWithGroupKill(aug.argv, {
      cwd: runCwd,
      env: sanitizeEnv(opts.env ?? process.env, extraEnv),
      timeoutMs,
      signal: opts.signal,
    });
    const afterDigest = await digestFn(input.repoRoot);
    if ((!buildVerified && input.candidateTreeDigest && afterDigest !== input.candidateTreeDigest) || afterDigest !== beforeDigest) {
      return mk(
        false,
        'Workspace mutated during oracle verification (TOCTOU)',
        proc.exitCode,
        undefined,
        undefined,
        'WORKSPACE_MUTATED_DURING_VERIFY',
      );
    }
    const cov: CoverageSummary = collectOracleCoverageSummary({
      v8Dir,
      lcovPath: opts.lcovPath,
      reportDir,
      repoRoot: input.repoRoot,
      oracleStartMs: start,
      collectV8: collectV8Coverage,
      parseLcov: parseLcovCoverage,
    });
    const vitestLines = framework === 'vitest' ? extractVitestLineFilters(aug.argv, runCwd) : undefined;
    const rawReport =
      aug.reportFile !== null
        ? isFile(aug.reportFile)
          ? readFileSync(aug.reportFile, 'utf8')
          : ''
        : aug.reportFormat === 'unittest-text'
          ? proc.stderr
          : proc.stdout;
    const parsed = parseMachineReport(aug.reportFormat, rawReport, vitestLines);
    const failedTestIds = extractFailedTestIds(aug.reportFormat, rawReport);
    // R8: executed-case identifiers from the report (where it names cases) feed the submit-time receipt reconciliation.
    const executedTestCount = extractExecutedTestCount(aug.reportFormat, rawReport);
    const receipt = finalizeOracleReceipt(proc, parsed, cov, timeoutMs, mk, aug.reportFormat, executedTestCount);
    return attachReceiptExtras(receipt, aug.reportFormat, rawReport, proc, failedTestIds, executedTestCount);
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
    if (v8Dir) rmSync(v8Dir, { recursive: true, force: true });
  }
}

/** Rung 3/4 主入口：实现 VerificationPort['runOracleInPlace']。 */
export async function runOracleInPlace(
  input: InPlaceOracleInput,
  optionsOrSignal?: RunOracleOptions | CancelSignal,
): Promise<OracleExecutionReceipt> {
  const start = Date.now();
  const opts: RunOracleOptions = isCancelSignal(optionsOrSignal) ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
  const mk: ReceiptMaker = (
    ok,
    summary,
    exitCode = null,
    c = { passed: 0, failed: 0, skipped: 0 },
    cov = { coveredPaths: [], lineRate: null },
    errorCode,
    failureCategory,
    failureDigest,
  ) => ({
    oracleId: input.oracleId,
    ok,
    exitCode,
    durationMs: Date.now() - start,
    passedCount: c.passed,
    failedCount: c.failed,
    skippedCount: c.skipped,
    coveredPaths: cov.coveredPaths,
    v8DiffCoverage: cov.lineRate,
    summary,
    ...(cov.fileCoverage ? { fileCoverage: cov.fileCoverage } : {}),
    ...(cov.degradedReason ? { coverageDegradedReason: cov.degradedReason } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(failureCategory ? { failureCategory } : {}),
    ...(failureDigest ? { failureDigest } : {}),
  });

  const preflight = preflightOracleInputs(input, opts, mk);
  if (!preflight.ok) return preflight.receipt;
  const { framework, absRoot, runCwd } = preflight;

  const digestFn = opts.computeTreeDigest ?? computeWorktreeDigest;
  const initialDigest = await digestFn(input.repoRoot);
  if (input.candidateTreeDigest && initialDigest !== input.candidateTreeDigest) {
    return mk(false, 'Candidate tree digest mismatch before verification', null, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY');
  }
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_TIER_MS[input.timeoutTier];
  const buildPhase = await runBuildBeforeTestPhase(input, opts, absRoot, runCwd, timeoutMs, digestFn, initialDigest, mk);
  if (!buildPhase.ok) return buildPhase.receipt;

  return executeAugmentedOracle({
    input,
    opts,
    framework,
    runCwd,
    timeoutMs,
    start,
    digestFn,
    beforeDigest: buildPhase.nextDigest,
    buildVerified: buildPhase.buildVerified,
    mk,
  });
}

/** 2 探针确定性 Flaky 鉴伪：至多隔离重跑 2 次并委托 core classifyFailure 分诊。 */
export async function runFlakyProbes(input: FlakyProbeInput): Promise<FlakyProbeResult> {
  if (input.initialReceipt?.failureCategory === 'ENV_INFRA') {
    return { category: 'ENV_INFRA', probesRun: 0, passedOnProbe: null, receipts: [] };
  }
  const maxProbes = Math.max(1, input.maxProbes ?? 2);
  const receipts: OracleExecutionReceipt[] = [];
  for (let i = 0; i < maxProbes; i += 1) {
    const r = await runOracleInPlace(input.oracleInput, input.options);
    receipts.push(r);
    if (r.ok) {
      return {
        category: classifyFailure({
          exitCode: 0,
          stderrTail: '',
          sameFixturePassedOnProbe: true,
          touchesChangedSurface: input.touchesChangedSurface,
        }),
        probesRun: i + 1,
        passedOnProbe: i + 1,
        receipts,
      };
    }
    if (r.failureCategory === 'ENV_INFRA') {
      return { category: 'ENV_INFRA', probesRun: i + 1, passedOnProbe: null, receipts };
    }
  }
  const last = receipts[receipts.length - 1];
  return {
    category: classifyFailure({
      exitCode: last?.exitCode ?? 1,
      stderrTail: last?.summary ?? '',
      sameFixturePassedOnProbe: false,
      touchesChangedSurface: input.touchesChangedSurface,
    }),
    probesRun: receipts.length,
    passedOnProbe: null,
    receipts,
  };
}

interface V8Range {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

export function parseLcovCoverage(lcovText: string, repoRoot: string): CoverageSummary {
  const absRoot = safeReal(repoRoot);
  const covered = new Set<string>();
  let cur: string | null = null;
  let rF = 0;
  let rH = 0;
  let sawDa = false;
  let tF = 0;
  let tH = 0;
  const flush = (): void => {
    if (cur && !cur.startsWith('node_modules/') && !cur.startsWith('..')) {
      tF += rF;
      tH += rH;
      if (rH > 0) covered.add(cur);
    }
    cur = null;
    rF = 0;
    rH = 0;
    sawDa = false;
  };
  for (const raw of lcovText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      flush();
      const sf = line.slice(3).trim();
      const abs = safeReal(isAbsolute(sf) ? sf : resolve(absRoot, sf));
      cur = isInsideRoot(abs, absRoot) ? normPath(relative(absRoot, abs)) : null;
    } else if (line.startsWith('DA:') && cur) {
      sawDa = true;
      rF += 1;
      if (Number(line.slice(3).split(',')[1] ?? 0) > 0) rH += 1;
    } else if (line.startsWith('LF:') && !sawDa && cur) {
      rF = Number(line.slice(3));
    } else if (line.startsWith('LH:') && !sawDa && cur) {
      rH = Number(line.slice(3));
    } else if (line === 'end_of_record') {
      flush();
    }
  }
  flush();
  return { coveredPaths: [...covered].sort(), lineRate: tF > 0 ? tH / tF : null };
}

function isValidV8Range(r: unknown): r is V8Range {
  if (!r || typeof r !== 'object') return false;
  const obj = r as { startOffset?: unknown; endOffset?: unknown; count?: unknown };
  return (
    typeof obj.startOffset === 'number' &&
    typeof obj.endOffset === 'number' &&
    typeof obj.count === 'number' &&
    obj.endOffset > obj.startOffset
  );
}

function scoreV8Script(sc: unknown, absRoot: string): { readonly rel: string; readonly total: number; readonly hit: number } | null {
  if (!sc || typeof sc !== 'object') return null;
  const { url, functions } = sc as { url?: unknown; functions?: unknown };
  if (typeof url !== 'string' || !url.startsWith('file://') || !Array.isArray(functions)) return null;
  let fp: string;
  try {
    fp = safeReal(fileURLToPath(url));
  } catch {
    return null;
  }
  const rel = isInsideRoot(fp, absRoot) ? normPath(relative(absRoot, fp)) : '';
  if (!rel || rel.startsWith('node_modules/') || rel.startsWith('.git/')) return null;
  const ranges = functions
    .flatMap((fn) => (fn && typeof fn === 'object' && Array.isArray((fn as { ranges?: unknown }).ranges) ? (fn as { ranges: unknown[] }).ranges : []))
    .filter(isValidV8Range);
  if (ranges.length === 0) return null;
  const pts = [...new Set(ranges.flatMap((r) => [r.startOffset, r.endOffset]))].sort((a, b) => a - b);
  let total = 0;
  let hit = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    let bestLen = Infinity;
    let bestCnt = 0;
    for (const r of ranges) {
      if (r.startOffset <= a && r.endOffset >= b && r.endOffset - r.startOffset < bestLen) {
        bestLen = r.endOffset - r.startOffset;
        bestCnt = r.count;
      }
    }
    if (bestLen < Infinity) {
      total += b - a;
      if (bestCnt > 0) hit += b - a;
    }
  }
  return { rel, total, hit };
}

/** 解析 NODE_V8_COVERAGE 目录 JSON，提取真实覆盖源码路径与区间覆盖率。 */
export function collectV8Coverage(v8Dir: string, repoRoot: string): CoverageSummary {
  if (!existsSync(v8Dir)) return { coveredPaths: [], lineRate: null };
  const absRoot = safeReal(repoRoot);
  const covered = new Set<string>();
  let totalBytes = 0;
  let coveredBytes = 0;
  for (const name of readdirSync(v8Dir).filter((n) => n.endsWith('.json'))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(v8Dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { result?: unknown }).result)) continue;
    for (const sc of (parsed as { result: unknown[] }).result) {
      const stats = scoreV8Script(sc, absRoot);
      if (!stats) continue;
      totalBytes += stats.total;
      coveredBytes += stats.hit;
      if (stats.hit > 0) covered.add(stats.rel);
    }
  }
  return { coveredPaths: [...covered].sort(), lineRate: totalBytes > 0 ? coveredBytes / totalBytes : null };
}
