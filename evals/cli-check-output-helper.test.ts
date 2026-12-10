/**
 * Tests for `evals/helpers/cli-check-output.ts` and its demo mirror
 * `examples/lib/cli-check-output.mjs`.
 *
 * The helper exists so demos/evals stop pinning an analyzer SET, the analyzer
 * ORDER or the exact verdict/finding wording. That only holds if the parser is
 * strict about what a report says: these tests feed it reports in different
 * shapes (light and heavy analyzer sets, an injected "(N analyzer(s) did not
 * run)" suffix, shuffled order) and require identical answers, plus the
 * negative cases the old substring assertions got wrong (a "did not run" warn
 * read as a completed run).
 */
import { describe, expect, it } from 'vitest';
import {
  checkAnalyzerRan,
  checkAnalyzersGreen,
  checkAnalyzersOk,
  checkAnalyzersRun,
  checkErrorFindings,
  checkFindingLines,
  checkHeadlineNonGitSkipped,
  checkHeadlinePass,
  checkSkippedAnalyzerFindings,
  looksLikeCheckReport,
  parseAnalyzerLine,
  parseCheckVerdict,
  summarizeAnalyzers,
} from './helpers/cli-check-output';
import * as mirror from '../examples/lib/cli-check-output.mjs';

const HEAVY_REPORT = [
  'BerryCode check (git): PASS',
  '  diff-guard: PASS (0 findings, 3ms)',
  '  analyzers: ok (ran=[curia-docs, tsc, oxlint, biome, eslint, ruff, cargo-clippy, go-vet, retired-refs, arch-manifest], 0 findings, 812ms)',
  '',
].join('\n');

const LIGHT_REPORT = [
  'BerryCode check (git): PASS',
  '  diff-guard: PASS (0 findings, 1ms)',
  '  analyzers: ok (ran=[tsc, arch-manifest], 0 findings, 40ms)',
  '',
].join('\n');

const SKIPPED_REPORT = [
  'BerryCode check (git): PASS',
  '  diff-guard: PASS (0 findings, 1ms)',
  '  analyzers: ok (1 analyzer(s) did not run; see findings) (ran=[arch-manifest], 1 findings, 40ms)',
  '    [warn] tsc . - tsc did not run: tsconfig.json needs TypeScript, but node_modules/.bin/tsc is absent',
  '',
].join('\n');

const FAILED_REPORT = [
  'BerryCode check (git): FAIL',
  '  diff-guard: FAIL (1 findings, 2ms)',
  '    [error] EMPTY_CATCH src/a.ts:3 - Added empty catch/except block without handling or explanation.',
  '  analyzers: FAIL (ran=[tsc], 1 findings, 20ms)',
  '    [error] tsc packages/app/src/index.ts:1 - Type \'string\' is not assignable to type \'number\'.',
  '',
].join('\n');

const NON_GIT_REPORT = [
  'BerryCode check (non-git): SKIPPED (no worktree diff to compare; not a git repository)',
  '  analyzers: ok (ran=[tsc], 0 findings, 5ms)',
  '',
].join('\n');

describe('cli-check-output helper: analyzer line', () => {
  it('parses the analyzer set and order without pinning them', () => {
    const heavy = parseAnalyzerLine(HEAVY_REPORT);
    const light = parseAnalyzerLine(LIGHT_REPORT);
    expect(heavy).not.toBeNull();
    expect(light).not.toBeNull();
    expect(checkAnalyzersRun(HEAVY_REPORT)).toEqual([
      'curia-docs', 'tsc', 'oxlint', 'biome', 'eslint', 'ruff', 'cargo-clippy', 'go-vet', 'retired-refs', 'arch-manifest',
    ]);
    expect(checkAnalyzersRun(LIGHT_REPORT)).toEqual(['tsc', 'arch-manifest']);
    // Green + "arch-manifest really ran" holds in BOTH host shapes: that is the semantic assertion
    // the evals now use instead of a frozen `ran=[arch-manifest]`.
    for (const report of [HEAVY_REPORT, LIGHT_REPORT]) {
      expect(checkAnalyzersGreen(report)).toBe(true);
      expect(checkAnalyzersOk(report)).toBe(true);
      expect(checkAnalyzerRan(report, 'arch-manifest')).toBe(true);
      expect(checkSkippedAnalyzerFindings(report)).toEqual([]);
      expect(heavy!.findings).toBe(0);
      expect(heavy!.skippedSuffix).toBe(false);
    }
  });

  it('treats the "(N analyzer(s) did not run)" suffix structurally and never as a ran entry', () => {
    const parsed = parseAnalyzerLine(SKIPPED_REPORT);
    expect(parsed).not.toBeNull();
    expect(parsed!.verdict).toBe('ok');
    expect(parsed!.skippedSuffix).toBe(true);
    expect(parsed!.skippedCount).toBe(1);
    expect(parsed!.ran).toEqual(['arch-manifest']);
    expect(checkAnalyzersGreen(SKIPPED_REPORT)).toBe(true);
    expect(checkAnalyzerRan(SKIPPED_REPORT, 'tsc')).toBe(false);
    expect(checkSkippedAnalyzerFindings(SKIPPED_REPORT, 'tsc')).toHaveLength(1);
    expect(checkSkippedAnalyzerFindings(SKIPPED_REPORT, 'tsc')[0]!.analyzer).toBe('tsc');
    expect(checkSkippedAnalyzerFindings(SKIPPED_REPORT, 'tsc')[0]!.message).toMatch(/needs TypeScript/);
    expect(summarizeAnalyzers(SKIPPED_REPORT)).toBe('analyzers=ok ran=[arch-manifest] skipped=1');
  });

  it('does not confuse a substring in a finding line with a completed run', () => {
    // The retired assertion `toContain('arch-manifest')` also matched this warn line.
    const skippedArch = [
      'BerryCode check (git): PASS',
      '  diff-guard: PASS (0 findings, 1ms)',
      '  analyzers: ok (ran=[curia-docs], 1 findings, 40ms)',
      '    [warn] arch-manifest ./ - arch-manifest did not run: no architecture manifest found',
      '',
    ].join('\n');
    expect(skippedArch).toContain('arch-manifest');
    expect(checkAnalyzerRan(skippedArch, 'arch-manifest')).toBe(false);
    expect(checkSkippedAnalyzerFindings(skippedArch, 'arch-manifest')).toHaveLength(1);
  });

  it('reports missing or malformed analyzer lines as unavailable instead of guessing', () => {
    expect(parseAnalyzerLine('BerryCode check (git): PASS\n')).toBeNull();
    expect(parseAnalyzerLine('  analyzers: ok\n')).toBeNull();
    expect(checkAnalyzersRun('')).toEqual([]);
    expect(checkAnalyzersGreen('')).toBe(false);
    expect(summarizeAnalyzers('')).toBe('analyzers=unavailable');
  });
});

describe('cli-check-output helper: verdict and findings', () => {
  it('parses the headline verdict per mode', () => {
    expect(parseCheckVerdict(HEAVY_REPORT)).toEqual({ mode: 'git', verdict: 'PASS', detail: '' });
    expect(parseCheckVerdict(FAILED_REPORT)).toEqual({ mode: 'git', verdict: 'FAIL', detail: '' });
    expect(checkHeadlinePass(HEAVY_REPORT)).toBe(true);
    expect(checkHeadlinePass(FAILED_REPORT)).toBe(false);
    expect(checkHeadlinePass('BerryCode check (git): PASS (with a caveat)')).toBe(false);
    expect(checkHeadlineNonGitSkipped(NON_GIT_REPORT)).toBe(true);
    expect(checkHeadlinePass(NON_GIT_REPORT)).toBe(false);
    expect(parseCheckVerdict('nothing here')).toBeNull();
  });

  it('separates error findings from missing-tooling skips', () => {
    expect(checkErrorFindings(FAILED_REPORT).map((f) => f.analyzer)).toEqual(['EMPTY_CATCH', 'tsc']);
    expect(checkErrorFindings(LIGHT_REPORT)).toEqual([]);
    expect(checkErrorFindings(SKIPPED_REPORT)).toEqual([]);
    expect(checkFindingLines(FAILED_REPORT)[1]).toMatchObject({ analyzer: 'tsc', path: 'packages/app/src/index.ts', line: 1 });
  });

  it('only treats CLI-printed lines of a real report as findings', () => {
    // A demo row quotes a finding-shaped string; a report transcript cannot invent findings.
    const transcript = [
      'Finding quote  : [warn] tsc . - tsc did not run',
      SKIPPED_REPORT.trimEnd(),
    ].join('\n');
    expect(looksLikeCheckReport(transcript)).toBe(false);
    expect(checkSkippedAnalyzerFindings(transcript)).toHaveLength(1);
  });
});

describe('cli-check-output helper: demo mirror stays in lockstep', () => {
  const REPORTS = [HEAVY_REPORT, LIGHT_REPORT, SKIPPED_REPORT, FAILED_REPORT, NON_GIT_REPORT];

  it('answers every parse question identically to the TypeScript helper', () => {
    for (const report of REPORTS) {
      expect(mirror.parseAnalyzerLine(report)).toEqual(parseAnalyzerLine(report));
      expect(mirror.checkAnalyzersRun(report)).toEqual(checkAnalyzersRun(report));
      expect(mirror.checkAnalyzerRan(report, 'arch-manifest')).toBe(checkAnalyzerRan(report, 'arch-manifest'));
      expect(mirror.checkAnalyzersGreen(report)).toBe(checkAnalyzersGreen(report));
      expect(mirror.checkAnalyzersOk(report)).toBe(checkAnalyzersOk(report));
      expect(mirror.summarizeAnalyzers(report)).toBe(summarizeAnalyzers(report));
      expect(mirror.parseCheckVerdict(report)).toEqual(parseCheckVerdict(report));
      expect(mirror.checkHeadlinePass(report)).toBe(checkHeadlinePass(report));
      expect(mirror.checkHeadlineNonGitSkipped(report)).toBe(checkHeadlineNonGitSkipped(report));
      expect(mirror.checkSkippedAnalyzerFindings(report).length).toBe(checkSkippedAnalyzerFindings(report).length);
      expect(mirror.checkErrorFindings(report).map((f: { analyzer: string }) => f.analyzer)).toEqual(
        checkErrorFindings(report).map((f) => f.analyzer),
      );
    }
  });

  it('derives demo summary rows from the reports instead of a pinned analyzer set', () => {
    for (const reports of [
      [{ status: 0, stdout: HEAVY_REPORT }, { status: 0, stdout: LIGHT_REPORT }],
      [{ status: 0, stdout: LIGHT_REPORT }, { status: 0, stdout: HEAVY_REPORT }],
    ]) {
      const row = mirror.cliCheckSummary('CLI check      : ', reports);
      expect(row).toMatch(/^CLI check      : exit=0 — diff-guard=PASS \| analyzers=ok \| findings=0 \| analyzers=ok ran=\[[^\]]*\]$/);
      expect(row).toContain('arch-manifest');
    }
    expect(mirror.cliCheckSummary('CLI check      : ', [{ status: 1, stdout: FAILED_REPORT }])).toContain('diff-guard=FAIL');
    expect(mirror.cliCheckRow('CLI 1/5 check  : ', { status: 0, stdout: HEAVY_REPORT })).toBe(
      'CLI 1/5 check  : exit=0 — git PASS analyzers=ok ran=[curia-docs, tsc, oxlint, biome, eslint, ruff, cargo-clippy, go-vet, retired-refs, arch-manifest]',
    );
    expect(mirror.cliCheckRow('CLI 1/5 check  : ', { status: 1, stdout: FAILED_REPORT })).toMatch(/^CLI 1\/5 check  : exit=1 — git FAIL analyzers=FAIL ran=\[tsc\]$/);
    expect(mirror.cliCheckHeadline('')).toBe('headline=unavailable');
  });
});
