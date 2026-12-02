import type { OracleExecutionReceipt } from '@berrycode/core';
import { describe, expect, it } from 'vitest';
import { countAddedExecutableLines, evaluateAggregatedUnitCoverage } from '../src/coverage-diff.js';

const SMALL_DIFF = 'small_diff_under_10_exec_lines';

const modDiff = (path: string, removed: readonly string[], added: readonly string[]): string =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join('\n');

const code = (tag: string, n: number): string[] => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = compute(${i});`);

const uncoveredReceipt: OracleExecutionReceipt = {
  oracleId: 'O-1', ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0,
  coveredPaths: [], v8DiffCoverage: 0.5, summary: 'ok',
  fileCoverage: { 'src/unrelated.ts': { executableLines: [1], coveredLines: [1] } },
};

function evaluate(changedProdPaths: readonly string[], diffText: string) {
  return evaluateAggregatedUnitCoverage({
    receipts: [uncoveredReceipt],
    changedProdPaths,
    newProdPaths: new Set<string>(),
    diffText,
    wave: 1,
    minDiffCoverage: 0.8,
    enforcement: 'strict',
  });
}

describe('V2-R13 small-diff exemption counts added executable lines, not net lines', () => {
  it('does not exempt a 200-for-200 rewrite of one prod file', () => {
    const diff = modDiff('src/engine.ts', code('old', 200), code('neu', 200));
    expect(countAddedExecutableLines(diff, new Set(['src/engine.ts']))).toBe(200);
    const res = evaluate(['src/engine.ts'], diff);
    expect(res.degradedReason).not.toBe(SMALL_DIFF);
    expect(res.ok).toBe(false);
  });

  it('does not let removals in one file offset additions in another', () => {
    const diff = [modDiff('src/a.ts', [], code('a', 100)), modDiff('src/b.ts', code('b', 95), [])].join('\n');
    expect(countAddedExecutableLines(diff, new Set(['src/a.ts', 'src/b.ts']))).toBe(100);
    const res = evaluate(['src/a.ts', 'src/b.ts'], diff);
    expect(res.degradedReason).not.toBe(SMALL_DIFF);
    expect(res.ok).toBe(false);
  });

  it('still exempts a genuinely tiny 3-line edit', () => {
    const diff = modDiff('src/engine.ts', code('old', 3), code('neu', 3));
    expect(countAddedExecutableLines(diff, new Set(['src/engine.ts']))).toBe(3);
    expect(evaluate(['src/engine.ts'], diff)).toMatchObject({ ok: true, exempted: true, degradedReason: SMALL_DIFF });
  });

  it('counts every executable line of a new file and ignores comments and blanks', () => {
    const lines = ['// header', '', ...code('n', 4)];
    const diff = ['diff --git a/src/n.ts b/src/n.ts', '--- /dev/null', '+++ b/src/n.ts', '@@ -0,0 +1,6 @@', ...lines.map((l) => `+${l}`)].join('\n');
    expect(countAddedExecutableLines(diff, new Set(['src/n.ts']))).toBe(4);
  });
});
