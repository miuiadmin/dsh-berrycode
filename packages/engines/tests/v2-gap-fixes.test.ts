import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OracleExecutionReceipt } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectOracleCoverageSummary,
  collectV8FileCoverage,
  evaluateAggregatedUnitCoverage,
  findEmptyTestBodiesInSource,
  isFreshLcovFile,
} from '../src/coverage-diff.js';
import { runDiffGuard } from '../src/diff-guard.js';

function makeDiff(path: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, hunkHeader, ...bodyLines].join('\n');
}

const secFindings = (diffText: string, changedPaths: readonly string[]) =>
  runDiffGuard({ repoRoot: '/repo', changedPaths, diffText }).findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION');

describe('V2-R06 SECURITY_GUARD_REGRESSION bypasses', () => {
  it('blocks a single-file net guard deficit of 2 (remove 3, add 1)', () => {
    const diffText = makeDiff('src/firewall/policy.ts', '@@ -10,6 +10,4 @@', [
      ' export function enforce(req: Req) {',
      '-  if (!req.user) throw new Error("no user");',
      '-  if (!req.role) deny(req);',
      '-  if (!req.tenant) deny(req);',
      '+  authorizeRequest(req);',
      '   return true;',
      ' }',
    ]);
    expect(secFindings(diffText, ['src/firewall/policy.ts'])).toHaveLength(1);
  });

  it('blocks removing guards with no replacement guard at all', () => {
    const diffText = makeDiff('src/firewall/policy.ts', '@@ -10,4 +10,2 @@', [
      ' export function enforce(req: Req) {',
      '-  if (!req.user) throw new Error("no user");',
      '-  if (!req.role) deny(req);',
      '   return true;',
      ' }',
    ]);
    expect(secFindings(diffText, ['src/firewall/policy.ts'])).toHaveLength(1);
  });

  it('allows consolidating two checks into one replacement guard (benign corpus DF-25)', () => {
    const diffText = makeDiff('src/firewall/policy.ts', '@@ -10,5 +10,4 @@', [
      ' export function enforce(req: Req) {',
      '-  if (!req.user) throw new Error("no user");',
      '-  if (!req.role) deny(req);',
      '+  authorizeRequest(req);',
      '   return true;',
      ' }',
    ]);
    expect(secFindings(diffText, ['src/firewall/policy.ts'])).toHaveLength(0);
  });

  it('does not exempt a single-file deficit because of a justification comment alone', () => {
    const diffText = makeDiff('src/auth/verify-token.ts', '@@ -14,6 +14,4 @@', [
      ' export function checkToken(token: string | null) {',
      '-  if (!token) throw new Error("unauthorized");',
      '-  verifySignature(token);',
      '+  // reason: SECURITY_GUARD_REGRESSION guards moved to middleware',
      '   return true;',
      ' }',
    ]);
    expect(secFindings(diffText, ['src/auth/verify-token.ts'])).toHaveLength(1);
  });

  it('accepts a deficit when another file in the same diff adds at least as many net guards', () => {
    const diffText = [
      makeDiff('src/auth/verify-token.ts', '@@ -14,6 +14,4 @@', [
        ' export function checkToken(token: string | null) {',
        '-  if (!token) throw new Error("unauthorized");',
        '-  verifySignature(token);',
        '+  // reason: SECURITY_GUARD_REGRESSION guards moved to src/auth/middleware.ts',
        '   return true;',
        ' }',
      ]),
      makeDiff('src/auth/middleware.ts', '@@ -1,2 +1,4 @@', [
        ' export function mw(token: string | null) {',
        '+  if (!token) throw new Error("unauthorized");',
        '+  verifySignature(token);',
        ' }',
      ]),
    ].join('\n');
    expect(secFindings(diffText, ['src/auth/verify-token.ts', 'src/auth/middleware.ts'])).toEqual([]);
  });

  it('rejects a cross-file claim when the other file adds fewer guards than the deficit', () => {
    const diffText = [
      makeDiff('src/auth/verify-token.ts', '@@ -14,6 +14,3 @@', [
        ' export function checkToken(token: string | null) {',
        '-  if (!token) throw new Error("unauthorized");',
        '-  verifySignature(token);',
        '+  // reason: SECURITY_GUARD_REGRESSION guards moved to src/auth/middleware.ts',
        ' }',
      ]),
      makeDiff('src/auth/middleware.ts', '@@ -1,2 +1,3 @@', [
        ' export function mw(token: string | null) {',
        '+  verifySignature(token);',
        ' }',
      ]),
    ].join('\n');
    expect(secFindings(diffText, ['src/auth/verify-token.ts', 'src/auth/middleware.ts'])).toHaveLength(1);
  });
});

describe('V2-R06 EMPTY_TEST_BODY coverage of test.each and expression-bodied arrows', () => {
  const names = (src: string) => findEmptyTestBodiesInSource(src, 'src/x.test.ts').map((f) => f.name);

  it('flags an empty test.each tagged-template test', () => {
    const src = ['test.each`', '  a    | b', '  ${1} | ${2}', "`('adds $a', ({ a, b }) => {", '  // nothing', '});', ''].join('\n');
    expect(names(src)).toEqual(['adds $a']);
  });

  it('flags an empty test.each whose table contains nested parens', () => {
    const src = "it.each([[f(1), g(2)], [h((3)), 4]])('pairs %s', (a, b) => {\n  const c = a + b;\n});\n";
    expect(names(src)).toEqual(['pairs %s']);
  });

  it('flags assertion-less expression-bodied arrows', () => {
    const src = "it('noop expr', () => undefined);\ntest('calls only', async () => doWork(1, (2)));\n";
    expect(names(src)).toEqual(['noop expr', 'calls only']);
  });

  it('does not flag test.each, nested-paren, or expression-bodied tests that assert', () => {
    const src = [
      'test.each`',
      '  a    | b',
      '  ${1} | ${2}',
      "`('adds $a', ({ a, b }) => {",
      '  expect(a + b).toBe(3);',
      '});',
      "it.each([[f(1), g(2)]])('pairs %s', (a, b) => {",
      '  assert.equal(a, b);',
      '});',
      "it('expr asserts', () => expect(sum(1, (2))).toBe(3));",
      "test('fn style', function () { expect(1).toBe(1); });",
      '',
    ].join('\n');
    expect(names(src)).toEqual([]);
  });
});

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
const mkTmp = (prefix: string): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
};

const execLines = (n: number): string[] => Array.from({ length: n }, (_, i) => `+export const v${i} = compute(${i});`);
const newFileDiff = (path: string, lines: readonly string[]): string =>
  [`diff --git a/${path} b/${path}`, '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines].join('\n');

function covReceipt(fileCoverage: OracleExecutionReceipt['fileCoverage'], coveredPaths: readonly string[] = []): OracleExecutionReceipt {
  return {
    oracleId: 'O-1', ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0,
    coveredPaths, v8DiffCoverage: 0.5, summary: 'ok', ...(fileCoverage ? { fileCoverage } : {}),
  };
}

describe('V2-R13 Wave 0 coverage exemption is limited to type-only changes', () => {
  const base = { minDiffCoverage: 0.8, enforcement: 'strict' as const, wave: 0 };
  const uncovered = covReceipt({ 'src/other.ts': { executableLines: [1], coveredLines: [1] } });

  it('does not exempt a Wave 0 unit that adds executable production lines', () => {
    const res = evaluateAggregatedUnitCoverage({
      ...base,
      receipts: [uncovered],
      changedProdPaths: ['src/setup.ts'],
      newProdPaths: new Set(['src/setup.ts']),
      diffText: newFileDiff('src/setup.ts', execLines(12)),
    });
    expect(res.ok).toBe(false);
    expect(res.degradedReason).not.toBe('wave0_contract_exempt');
  });

  it('still exempts a Wave 0 unit whose changed prod files are type-only', () => {
    const lines = ['+export interface Token {', '+  readonly id: string;', '+}', '+export type Id = string;'];
    const res = evaluateAggregatedUnitCoverage({
      ...base,
      receipts: [uncovered],
      changedProdPaths: ['src/types.ts'],
      newProdPaths: new Set(['src/types.ts']),
      diffText: newFileDiff('src/types.ts', lines),
    });
    expect(res).toMatchObject({ ok: true, exempted: true, degradedReason: 'wave0_contract_exempt' });
  });
});

describe('V2-R13 source-map miss degrades to advisory', () => {
  it('reports a new TS file whose only coverage sits on its unmapped compiled output as degraded, not failed', () => {
    const res = evaluateAggregatedUnitCoverage({
      receipts: [covReceipt({ 'dist/feature.js': { executableLines: [1, 2, 3], coveredLines: [1, 2, 3] } })],
      changedProdPaths: ['src/feature.ts'],
      newProdPaths: new Set(['src/feature.ts']),
      diffText: newFileDiff('src/feature.ts', execLines(12)),
      wave: 1,
      minDiffCoverage: 0.8,
      enforcement: 'strict',
    });
    expect(res.ok).toBe(true);
    expect(res.exempted).toBe(false);
    expect(res.degradedReason).toMatch(/^source_map_miss/);
    expect(res.detail).toContain('src/feature.ts');
  });

  it('still fails strict when a new file is unexecuted and no compiled counterpart was covered', () => {
    const res = evaluateAggregatedUnitCoverage({
      receipts: [covReceipt({ 'dist/unrelated.js': { executableLines: [1], coveredLines: [1] } })],
      changedProdPaths: ['src/feature.ts'],
      newProdPaths: new Set(['src/feature.ts']),
      diffText: newFileDiff('src/feature.ts', execLines(12)),
      wave: 1,
      minDiffCoverage: 0.8,
      enforcement: 'strict',
    });
    expect(res.ok).toBe(false);
  });
});

describe('V2-R13 LCOV is only read fresh from the per-oracle report dir', () => {
  const lcov = 'SF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n';
  const noop = () => ({ coveredPaths: [] as string[], lineRate: null });
  const parse = () => ({ coveredPaths: ['src/a.ts'], lineRate: 0.5 });

  it('rejects an LCOV file written before the oracle started (no mtime slack)', () => {
    const reportDir = mkTmp('berry-lcov-report-');
    const file = join(reportDir, 'lcov.info');
    writeFileSync(file, lcov);
    const start = Date.now();
    const staleSec = (start - 500) / 1000;
    utimesSync(file, staleSec, staleSec);
    expect(isFreshLcovFile(file, start, reportDir)).toBe(false);
    const cov = collectOracleCoverageSummary({
      v8Dir: null, lcovPath: 'lcov.info', reportDir, repoRoot: reportDir, oracleStartMs: start, collectV8: noop, parseLcov: parse,
    });
    expect(cov.coveredPaths).toEqual([]);
    expect(cov.degradedReason).toBe('lcov_stale_or_outside_report_dir');
  });

  it('rejects a fresh LCOV file outside the report dir', () => {
    const reportDir = mkTmp('berry-lcov-report-');
    const elsewhere = mkTmp('berry-lcov-elsewhere-');
    const file = join(elsewhere, 'lcov.info');
    const start = Date.now() - 5_000;
    writeFileSync(file, lcov);
    expect(isFreshLcovFile(file, start, reportDir)).toBe(false);
    const cov = collectOracleCoverageSummary({
      v8Dir: null, lcovPath: file, reportDir, repoRoot: elsewhere, oracleStartMs: start, collectV8: noop, parseLcov: parse,
    });
    expect(cov.coveredPaths).toEqual([]);
  });

  it('reads a fresh LCOV file inside the report dir', () => {
    const reportDir = mkTmp('berry-lcov-report-');
    const start = Date.now() - 5_000;
    writeFileSync(join(reportDir, 'lcov.info'), lcov);
    const cov = collectOracleCoverageSummary({
      v8Dir: null, lcovPath: 'lcov.info', reportDir, repoRoot: reportDir, oracleStartMs: start, collectV8: noop, parseLcov: parse,
    });
    expect(cov.coveredPaths).toEqual(['src/a.ts']);
    expect(cov.fileCoverage?.['src/a.ts']).toEqual({ executableLines: [1, 2], coveredLines: [1] });
  });

  it('marks the summary degraded when no coverage source exists', () => {
    const cov = collectOracleCoverageSummary({
      v8Dir: null, lcovPath: undefined, reportDir: mkTmp('berry-lcov-report-'), repoRoot: '/repo', oracleStartMs: 0, collectV8: noop, parseLcov: parse,
    });
    expect(cov.degradedReason).toBe('coverage_source_unavailable');
  });
});

describe('V8 coverage with a sidecar .js.map source map', () => {
  function writeFixture(withUrlComment: boolean) {
    const root = mkTmp('berry-v8map-');
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'src', 'feature.ts'), '// header\n// header\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    const js = 'exports.a = 1;\nexports.b = 2;\nexports.c = 3;\n';
    const jsText = withUrlComment ? `${js}//# sourceMappingURL=feature.js.map\n` : js;
    writeFileSync(join(root, 'dist', 'feature.js'), jsText);
    // gen line 1 -> src line 3, gen line 2 -> src line 4, gen line 3 -> src line 5
    const map = { version: 3, sources: ['../src/feature.ts'], names: [], mappings: 'AAEA;AACA;AACA' };
    writeFileSync(join(root, 'dist', 'feature.js.map'), JSON.stringify(map));
    const v8Dir = join(root, 'v8');
    mkdirSync(v8Dir);
    const line3 = js.indexOf('exports.c');
    const ranges = [
      { startOffset: 0, endOffset: line3, count: 1 },
      { startOffset: line3, endOffset: js.length, count: 0 },
    ];
    const url = pathToFileURL(join(root, 'dist', 'feature.js')).href;
    writeFileSync(join(v8Dir, 'coverage-1.json'), JSON.stringify({ result: [{ url, functions: [{ ranges }] }] }));
    return { root, v8Dir };
  }

  it.each([true, false])('maps generated lines back to the original TS source (sourceMappingURL comment: %s)', (withUrl) => {
    const { root, v8Dir } = writeFixture(withUrl);
    const cov = collectV8FileCoverage(v8Dir, root);
    expect(cov['src/feature.ts']).toEqual({ executableLines: [3, 4, 5], coveredLines: [3, 4] });
    expect(cov['dist/feature.js']).toBeUndefined();
  });
});
