/**
 * Single source of truth for reading a `berry[code] check` report (Wave 114).
 *
 * Every demo/eval used to pin the analyzer line as a frozen literal
 * (`analyzers: ok (ran=[arch-manifest], 0 findings...)`, `arch-manifest+tsc: ok`,
 * `arch-manifest: PASS`, `'[warn] tsc . - tsc did not run'`, ...). That made the
 * analyzer SET (which tooling happens to exist on the host), the analyzer ORDER
 * and the warning wording look like product contracts, so any honest wording or
 * ordering change turned a dozen demos red even though the gate behaved the
 * same. Worse, the ran=[...] check was a plain substring test: `'arch-manifest'`
 * also matched the `[warn] arch-manifest ./ - arch-manifest did not run: ...`
 * finding line.
 *
 * This helper parses the report structurally instead:
 *
 *   BerryCode check (git): PASS
 *     diff-guard: PASS (0 findings, 3ms)
 *     analyzers: ok (1 analyzer(s) did not run; see findings) (ran=[curia-docs, arch-manifest], 1 findings, 812ms)
 *       [warn] tsc . - tsc did not run: <cfg> needs TypeScript, but node_modules/.bin/tsc is absent
 *
 * and answers semantic questions ("did analyzer X actually run?", "which analyzers
 * ran?", "the verdict said ok", "the first line claimed PASS"). It is invariant to
 * analyzer order, count, and to the `(N analyzer(s) did not run; see findings)`
 * suffix, and it never confuses a "did not run" warning with a completed run.
 *
 * Pure text parsing: no subprocess, no filesystem, so it can be used from evals,
 * from demo scripts (via a lib mirror) and from unit tests.
 */

/** Header variants the CLI prints on the first line of `check`. */
export const CHECK_VERDICT_RE = /^BerryCode check \((git|non-git)\): (PASS|FAIL|SKIPPED)\b(.*)$/m;

/**
 * The single analyzers line: 2-space indent, verdict, an optional parenthetical before the stats
 * block, then the ran list and the stats. The parenthetical is recognised by its SHAPE
 * (`(N ...)`) and its N is read for reporting, so the missing-tooling wording never has to match.
 */
export const ANALYZER_LINE_RE =
  /^ {2}analyzers: (?<verdict>ok|FAIL)\b(?: \((?<skippedCount>\d+)(?:[^()]|\([^()]*\))*\))? \(ran=\[(?<ran>[^\]]*)\], (?<findings>\d+) findings, (?<ms>[\d.]+)ms\)$/m;

/** The single diff-guard line: 2-space indent, verdict, findings, duration (ms may be fractional). */
export const DIFF_GUARD_LINE_RE = /^ {2}diff-guard: (PASS|FAIL) \((\d+) findings, ([\d.]+)ms\)$/m;

/**
 * One analyzer/diff-guard finding line the CLI prints itself (`    [warn] tsc . - msg`,
 * `    [error] EMPTY_CATCH src/a.ts:3 - msg`): 4-space indent, severity in brackets, analyzer, path
 * (optional `:line`), " - " and the message. The CLI escapes control characters in paths, so it is
 * matched as a run of non-space characters.
 */
export const FINDING_LINE_RE = /^( {4,})\[(\w+)] (\S+) (\S+) - (.*)$/;

/** Message fragment of a missing-tooling skip finding (`tsc did not run: ...`). */
export const DID_NOT_RUN_RE = /\bdid not run\b/;

export type AnalyzerVerdict = 'ok' | 'FAIL';

export interface AnalyzerLine {
  /** Raw line as printed. */
  readonly line: string;
  /** `ok` (green: executed, possibly with missing-tooling warns) or `FAIL`. */
  readonly verdict: AnalyzerVerdict;
  /** True when the verdict carries a missing-tooling suffix of the shape `(N ...)` before the stats. */
  readonly skippedSuffix: boolean;
  /** N from the suffix (0 when absent). */
  readonly skippedCount: number;
  /** Analyzers that executed, in the order the CLI printed them (may contain duplicates for batched tsc). */
  readonly ran: readonly string[];
  /** Analyzer names that actually ran (deduplicated, trimmed). */
  readonly ranSet: ReadonlySet<string>;
  /** Findings count from the stats tail. */
  readonly findings: number;
  readonly durationMs: number;
  /** Parsed findings that say an analyzer did not run (missing tooling), in report order. */
  readonly skippedFindings: readonly CheckFinding[];
}

/**
 * Independently printed finding lines (`    [warn] tsc . - ...`). The CLI's own report lines match
 * this shape; demo summary rows and echoed tool output do not (they are prefixed by a row label or
 * are indented differently), so a real `berry check` transcript is filtered down to them and a
 * `[warn] tsc ...` quoted inside a demo row is never mistaken for a report finding.
 */
const CLI_FINDING_LINE = /^ {4,}\[(?:error|warn|info|note|hint)] \S+ \S+ - .+$/gm;

/** True when the stdout is something `berry check` printed (first line is its verdict). */
export function looksLikeCheckReport(stdout: string): boolean {
  return parseCheckVerdict(stdout) !== null;
}

/** Parse the analyzers line; returns null when the line is missing or malformed. */
export function parseAnalyzerLine(stdout: string): AnalyzerLine | null {
  const match = ANALYZER_LINE_RE.exec(stdout);
  if (match === null) return null;
  const groups = match.groups ?? {};
  const ran = (groups.ran ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const verdict = groups.verdict === 'FAIL' ? 'FAIL' : 'ok';
  const skippedCount = Number(groups.skippedCount ?? 0);
  return {
    line: match[0],
    verdict,
    skippedSuffix: (groups.skippedCount ?? '') !== '',
    skippedCount,
    ran,
    ranSet: new Set(ran),
    findings: Number(groups.findings ?? 0),
    durationMs: Number(groups.ms ?? 0),
    skippedFindings: checkSkippedAnalyzerFindings(stdout),
  };
}

/** Analyzer names that actually ran (empty when the line is missing). */
export function checkAnalyzersRun(stdout: string): readonly string[] {
  return parseAnalyzerLine(stdout)?.ran ?? [];
}

/** True when `name` appears in the ran=[...] list, i.e. the analyzer really executed. */
export function checkAnalyzerRan(stdout: string, name: string): boolean {
  return parseAnalyzerLine(stdout)?.ranSet.has(name) ?? false;
}

/** True when the analyzers verdict is exactly `ok` (with or without the did-not-run suffix). */
export function checkAnalyzersOk(stdout: string): boolean {
  return parseAnalyzerLine(stdout)?.verdict === 'ok';
}

/**
 * True when the analyzers line reads as green (verdict `ok`). Deliberately ignores *which* analyzers
 * ran (host tooling decides that) and the missing-tooling suffix (reported separately, see
 * `checkSkippedAnalyzerFindings`); the CLI already folds error findings into `FAIL`.
 */
export function checkAnalyzersGreen(stdout: string): boolean {
  return parseAnalyzerLine(stdout)?.verdict === 'ok';
}

export interface CheckFinding {
  readonly severity: string;
  /** Analyzer name (e.g. `tsc`, `arch-manifest`, `diff-guard`). */
  readonly analyzer: string;
  readonly path: string;
  readonly line?: number;
  readonly message: string;
  readonly raw: string;
}

/**
 * All report finding lines (diff-guard and analyzer findings share the `[sev] analyzer path[:line] - msg`
 * shape). When the stdout is a whole `berry check` report, only the finding lines the CLI printed
 * itself are considered; otherwise (a demo transcript) every well-formed finding-shaped line qualifies.
 */
export function checkFindingLines(stdout: string): readonly CheckFinding[] {
  const lines = looksLikeCheckReport(stdout) ? (stdout.match(CLI_FINDING_LINE) ?? []) : stdout.split(/\r?\n/);
  const findings: CheckFinding[] = [];
  for (const raw of lines) {
    const match = FINDING_LINE_RE.exec(raw);
    if (match === null) continue;
    const [, , severity = '', analyzer = '', location = '', message = ''] = match;
    const loc = /^(.*?):(\d+)$/.exec(location);
    findings.push({
      severity,
      analyzer,
      path: loc?.[1] ?? location,
      ...(loc?.[2] !== undefined ? { line: Number(loc[2]) } : {}),
      message,
      raw,
    });
  }
  return findings;
}

/**
 * Findings that make the report not green: every finding that is neither a
 * `did not run` skip nor a `warn`. This is the analyzer-leg counterpart of
 * "0 findings", computed without needing a clean host.
 */
export function checkErrorFindings(stdout: string): readonly CheckFinding[] {
  return checkFindingLines(stdout).filter((f) => f.severity !== 'warn' && !DID_NOT_RUN_RE.test(f.message));
}

/** Findings from `analyzer` whose message says it did not run (missing tooling). */
export function checkSkippedAnalyzerFindings(stdout: string, analyzer?: string): readonly CheckFinding[] {
  return checkFindingLines(stdout).filter(
    (f) => DID_NOT_RUN_RE.test(f.message) && (analyzer === undefined || f.analyzer === analyzer),
  );
}

export interface CheckVerdict {
  readonly mode: 'git' | 'non-git';
  readonly verdict: 'PASS' | 'FAIL' | 'SKIPPED';
  readonly detail: string;
}

/** Parse the first-line verdict (`BerryCode check (git): PASS`). */
export function parseCheckVerdict(stdout: string): CheckVerdict | null {
  const head = stdout.split(/\r?\n/, 1)[0] ?? '';
  const match = /^BerryCode check \((git|non-git)\): (PASS|FAIL|SKIPPED)\b(.*)$/.exec(head);
  if (match === null) return null;
  return {
    mode: match[1] === 'non-git' ? 'non-git' : 'git',
    verdict: match[2] as CheckVerdict['verdict'],
    detail: (match[3] ?? '').trim(),
  };
}

/** True when the first line is exactly `BerryCode check (git): PASS` (no trailing claim). */
export function checkHeadlinePass(stdout: string): boolean {
  const verdict = parseCheckVerdict(stdout);
  return verdict?.mode === 'git' && verdict.verdict === 'PASS' && verdict.detail === '';
}

/** True when the first line is a non-git SKIPPED verdict (a git checkout was expected but is not there). */
export function checkHeadlineNonGitSkipped(stdout: string): boolean {
  const verdict = parseCheckVerdict(stdout);
  return verdict?.mode === 'non-git' && verdict.verdict === 'SKIPPED';
}

/**
 * Human summary of which analyzers ran, for demo log lines / failure messages
 * (e.g. `ran=[arch-manifest]` or `analyzers=unavailable`). Never claims an
 * analyzer that did not appear in the ran list.
 */
export function summarizeAnalyzers(stdout: string): string {
  const parsed = parseAnalyzerLine(stdout);
  if (parsed === null) return 'analyzers=unavailable';
  const skipped = checkSkippedAnalyzerFindings(stdout).length;
  return `analyzers=${parsed.verdict} ran=[${parsed.ran.join(', ')}]${skipped > 0 ? ` skipped=${skipped}` : ''}`;
}
