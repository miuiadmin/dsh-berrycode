/**
 * Thin mirror of `evals/helpers/cli-check-output.ts` for the demo scripts.
 *
 * Demos print their own CLI summary lines; this mirror lets them derive those
 * lines from the parsed report instead of hard-coding an analyzer set or the
 * verdict wording (see the TypeScript helper for the rationale). Keep the two in
 * lockstep: `evals/cli-check-output-helper.test.ts` runs both over the same
 * reports and requires identical answers.
 */

const PRIMARY_CHECKS = [
  {
    verdict: (stdout) => checkHeadlinePass(stdout) === true,
    summary: (stdout) => {
      const analyzers = parseAnalyzerLine(stdout);
      if (analyzers === null) return 'analyzers=unavailable';
      const findings = checkFindingLines(stdout).length;
      return `diff-guard=${parseDiffGuardLine(stdout)?.verdict ?? 'unavailable'} | analyzers=${analyzers.verdict} | findings=${analyzers.findings}`;
    },
  },
  {
    verdict: (stdout) => checkAnalyzersGreen(stdout),
    summary: (stdout) => summarizeAnalyzers(stdout),
  },
];

const FINDING_LINE_RE = /^( {4,})\[(\w+)] (\S+) (\S+) - (.*)$/;
// Independently printed finding lines; see the TypeScript helper. A demo transcript is scanned line by
// line, a real `berry check` report only through these lines.
const CLI_FINDING_LINE = /^ {4,}\[(?:error|warn|info|note|hint)] \S+ \S+ - .+$/gm;
const ANALYZER_LINE_RE =
  /^ {2}analyzers: (ok|FAIL)(?: \((\d+)(?:[^()]|\([^()]*\))*\))? \(ran=\[([^\]]*)\], (\d+) findings, ([\d.]+)ms\)$/;

const SKIPPED_COUNT_RE = /(?:^| )\((\d+)(?:[^()]|\([^()]*\))*\) \(ran=\[/;

/** N of a "(N analyzer(s) ...)" suffix: counted, not worded, so its phrasing is not pinned. */
function skippedCountOf(line) {
  const m = SKIPPED_COUNT_RE.exec(line);
  return m === null ? 0 : Number(m[1]);
}

export function parseAnalyzerLine(stdout) {
  const lines = stdout.split(/\r?\n/);
  const index = lines.findIndex((l) => l.startsWith('  analyzers: '));
  const line = lines[index];
  if (line === undefined) return null;
  const m = ANALYZER_LINE_RE.exec(line);
  if (m === null) return null;
  const ran = (m[3] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  // A skipped suffix is recognised structurally (the only parenthetical before the stats block),
  // so its wording can change without touching this mirror.
  return {
    line,
    verdict: m[1],
    skippedSuffix: skippedCountOf(line) > 0,
    skippedCount: skippedCountOf(line),
    ran,
    ranSet: new Set(ran),
    findings: Number(m[4]),
    durationMs: Number(m[5]),
    skippedFindings: checkSkippedAnalyzerFindings(stdout),
  };
}

export function parseDiffGuardLine(stdout) {
  const m = /^ {2}diff-guard: (PASS|FAIL) \((?<findings>\d+) findings, (?<ms>[\d.]+)ms\)$/m.exec(stdout);
  return m === null ? null : { verdict: m[1], findings: Number(m[2]), durationMs: Number(m[3]) };
}

export function parseCheckVerdict(stdout) {
  const m = /^BerryCode check \((git|non-git)\): (PASS|FAIL|SKIPPED)\b(.*)$/.exec(stdout.split(/\r?\n/, 1)[0] ?? '');
  return m === null ? null : { mode: m[1], verdict: m[2], detail: m[3].trim() };
}

export function checkHeadlinePass(stdout) {
  const verdict = parseCheckVerdict(stdout);
  return verdict !== null && verdict.verdict === 'PASS' && verdict.detail === '';
}

export function checkHeadlineNonGitSkipped(stdout) {
  const verdict = parseCheckVerdict(stdout);
  return verdict !== null && verdict.mode === 'non-git' && verdict.verdict === 'SKIPPED';
}

export function checkAnalyzersGreen(stdout) {
  return parseAnalyzerLine(stdout)?.verdict === 'ok';
}

export function checkAnalyzersOk(stdout) {
  return parseAnalyzerLine(stdout)?.verdict === 'ok';
}

export function checkAnalyzersRun(stdout) {
  return parseAnalyzerLine(stdout)?.ran ?? [];
}

export function checkAnalyzerRan(stdout, name) {
  return parseAnalyzerLine(stdout)?.ranSet.has(name) ?? false;
}

export function checkFindingLines(stdout) {
  const findings = [];
  const lines = parseCheckVerdict(stdout) !== null ? (stdout.match(CLI_FINDING_LINE) ?? []) : stdout.split(/\r?\n/);
  for (const raw of lines) {
    const m = FINDING_LINE_RE.exec(raw);
    if (m === null) continue;
    const loc = /^(.*?):(\d+)$/.exec(m[4]);
    findings.push({ severity: m[2], analyzer: m[3], path: loc ? loc[1] : m[4], message: m[5], raw });
  }
  return findings;
}

export function checkErrorFindings(stdout) {
  return checkFindingLines(stdout).filter((f) => f.severity !== 'warn' && !/\bdid not run\b/.test(f.message));
}

export function checkSkippedAnalyzerFindings(stdout, analyzer) {
  return checkFindingLines(stdout).filter(
    (f) => /\bdid not run\b/.test(f.message) && (analyzer === undefined || f.analyzer === analyzer),
  );
}

const ANALYZER_STATE_LABEL = {
  ran: 'ran',
  skipped: 'SKIPPED(did not run)',
  'not-selected': 'not selected on this host',
};

/** Factual state of one analyzer in a report: `ran`, `skipped` (did not run) or `not-selected`. */
export function checkAnalyzerState(stdout, analyzer) {
  if (checkAnalyzerRan(stdout, analyzer)) return 'ran';
  if (checkSkippedAnalyzerFindings(stdout, analyzer).length > 0) return 'skipped';
  return 'not-selected';
}

/** `<name> ran|SKIPPED|not selected`, for rows such as `CLI re-check`. Never claims a run that did not happen. */
export function cliCheckAnalyzerFact(stdout, analyzer) {
  return `${analyzer} ${ANALYZER_STATE_LABEL[checkAnalyzerState(stdout, analyzer)]}`;
}

/**
 * Demo rows are single lines: collapse whitespace in values echoed from the CLI so a report head that
 * ever spans lines cannot inject extra rows (the verdict itself is never echoed verbatim).
 */
export function sanitizeForSingleLine(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/** Short factual form of the report head: `<mode> <verdict>` (never the CLI's own sentence). */
export function cliCheckHeadline(stdout) {
  const verdict = parseCheckVerdict(stdout);
  if (verdict === null) return 'headline=unavailable';
  return `${verdict.mode} ${verdict.verdict}`;
}

export function summarizeAnalyzers(stdout) {
  const parsed = parseAnalyzerLine(stdout);
  if (parsed === null) return 'analyzers=unavailable';
  const skipped = checkSkippedAnalyzerFindings(stdout).length;
  return `analyzers=${parsed.verdict} ran=[${parsed.ran.join(', ')}]${skipped > 0 ? ` skipped=${skipped}` : ''}`;
}

/**
 * True when an analyzers summary names `analyzer` as a completed run. Evals use it on rows such as
 * `CLI re-check   : exit=0 | curia-docs ran (...)`, so a row that claims a run is cross-checked
 * against the summary's own ran=[...] list instead of being trusted as text.
 */
export function summaryClaimsRun(summary, analyzer) {
  const ran = /ran=\[([^\]]*)\](?= |$)/.exec(summary);
  if (ran === null) return false;
  return ran[1].split(',').map((name) => name.trim()).includes(analyzer);
}

/** Parses the analyzers summary printed on `CLI re-check` rows: every `name state` pair it carries. */
export function parseAnalyzersSummary(summary) {
  const pairs = [];
  for (const m of summary.matchAll(/([a-z][\w-]*) (ran|SKIPPED|not selected)/g)) pairs.push([m[1], m[2]]);
  return pairs;
}

/** `<analyzer> <state>` for each named analyzer: `ran`, `SKIPPED(did not run)` or `not selected on this host`. */
export function cliCheckAnalyzersSummary(stdout, analyzers = ['curia-docs']) {
  return analyzers.map((analyzer) => cliCheckAnalyzerFact(stdout, analyzer)).join(', ');
}

export function cliCheckSummary(label, reports) {
  const rows = reports.map((report, index) =>
    (PRIMARY_CHECKS[index] ?? { summary: () => 'unparsed-check-output' }).summary(report.stdout),
  );
  return `${label}exit=${reports[0]?.status ?? 'unavailable'} — ${rows.join(' | ')}`;
}

/** Header fields printed after `check=N/5` in the production-gate demos (1/5 check). */
export function cliCheckRow(label, report) {
  return `${label}exit=${report.status ?? 'unavailable'} — ${cliCheckHeadline(report.stdout)} ${sanitizeForSingleLine(summarizeAnalyzers(report.stdout))}`;
}
