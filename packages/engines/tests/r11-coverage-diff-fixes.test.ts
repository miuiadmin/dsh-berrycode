import type { OracleExecutionReceipt } from '@berrycode/core';
import { describe, expect, it } from 'vitest';
import { countAddedExecutableLines, evaluateAggregatedUnitCoverage } from '../src/coverage-diff.js';

const newFileDiff = (filePath: string, lines: readonly string[]): string =>
  [`diff --git a/${filePath} b/${filePath}`, '--- /dev/null', `+++ b/${filePath}`, `@@ -0,0 +1,${lines.length} @@`, ...lines].join('\n');

const modFileDiff = (filePath: string, lines: readonly string[]): string =>
  [`diff --git a/${filePath} b/${filePath}`, `--- a/${filePath}`, `+++ b/${filePath}`, `@@ -1,1 +1,${lines.length} @@`, ...lines].join('\n');

const execLines = (n: number): string[] => Array.from({ length: n }, (_, i) => `+export const v${i} = compute(${i});`);

function covReceipt(fileCoverage: OracleExecutionReceipt['fileCoverage'], coveredPaths: readonly string[] = []): OracleExecutionReceipt {
  return {
    oracleId: 'O-1',
    ok: true,
    exitCode: 0,
    durationMs: 1,
    passedCount: 1,
    failedCount: 0,
    skippedCount: 0,
    coveredPaths,
    v8DiffCoverage: 0.5,
    summary: 'ok',
    ...(fileCoverage ? { fileCoverage } : {}),
  };
}

describe('R11 Item 2: coverage-diff NON_EXEC_LINE_RE, countAddedLineStmts, and isSourceMapMiss fixes', () => {
  it('counts dynamic import(...) as executable while keeping static import declarations non-executable', () => {
    const diff = newFileDiff('src/lazy.ts', [
      "+import { helper } from './helper.js';",
      "+import type { Foo } from './types.js';",
      "+import('./mod-a').then((m) => m.run());",
      "+import ('./mod-b').then((m) => m.run());",
    ]);
    expect(countAddedExecutableLines(diff, new Set(['src/lazy.ts']))).toBe(2);

    const tenDynamic = newFileDiff(
      'src/lazy10.ts',
      Array.from({ length: 10 }, (_, i) => `+import('./mod-${i}').then((m) => m.run());`),
    );
    expect(countAddedExecutableLines(tenDynamic, new Set(['src/lazy10.ts']))).toBe(10);
  });

  it('does not split for(...) headers on their two internal semicolons', () => {
    const diff = newFileDiff('src/loops.ts', [
      '+for (let i = 0; i < 10; i += 1) { sum += i; }',
      '+for (let j = 0; j < 10; j += 1) { sum += j; }',
      '+for (let k = 0; k < 10; k += 1) { sum += k; }',
      '+for (let m = 0; m < 10; m += 1) { sum += m; }',
    ]);
    expect(countAddedExecutableLines(diff, new Set(['src/loops.ts']))).toBe(4);

    const minified = newFileDiff('src/minloop.ts', ['+for (let i = 0; i < 10; i += 1) { a(); b(); }']);
    expect(countAddedExecutableLines(minified, new Set(['src/minloop.ts']))).toBe(2);
  });

  it('skips pure TS type/interface declarations and inline type annotations while counting minified runtime statements', () => {
    const pureTypes = newFileDiff('src/types.ts', [
      '+export type Foo = { a: number; b: string; c: boolean; d: string; e: number };',
      '+export interface Bar { a: number; b: string; c: boolean; d: string; e: number; }',
      '+export interface Multi {',
      '+  x: number; y: string; z: boolean;',
      '+}',
    ]);
    expect(countAddedExecutableLines(pureTypes, new Set(['src/types.ts']))).toBe(0);

    const inlineTypes = newFileDiff('src/fn.ts', [
      "+function f(x: { a: number; b: string; c: boolean }): { ok: boolean; msg: string } { return { ok: true, msg: '' }; }",
      "+const cfg: { host: string; port: number; tls: boolean } = { host: 'a', port: 1, tls: true };",
      '+const x = (raw as { a: number; b: string; c: boolean }).a;',
    ]);
    expect(countAddedExecutableLines(inlineTypes, new Set(['src/fn.ts']))).toBe(3);

    const minifiedJs = newFileDiff('src/min.js', ['+const a=1;const b=2;const c=3;const d=4;const e=5;']);
    expect(countAddedExecutableLines(minifiedJs, new Set(['src/min.js']))).toBe(5);
  });

  it('does not treat sibling .js/.mjs/.cjs in changedProdPaths as unmapped compiled output', () => {
    for (const sib of ['src/feat.js', 'src/feat.mjs', 'src/feat.cjs']) {
      const res = evaluateAggregatedUnitCoverage({
        receipts: [covReceipt({ [sib]: { executableLines: [1, 2], coveredLines: [1, 2] } }, [sib])],
        changedProdPaths: ['src/feat.ts', sib],
        newProdPaths: new Set(['src/feat.ts']),
        diffText: newFileDiff('src/feat.ts', execLines(12)),
        wave: 1,
        minDiffCoverage: 0.8,
        enforcement: 'strict',
      });
      expect(res.ok, `sib=${sib}`).toBe(false);
      expect(res.degradedReason).toBeUndefined();
    }
  });

  it('applies isSourceMapMiss symmetrically to existing modified .ts files when covered === 0 and dist/lib/build/out JS ran', () => {
    for (const compiled of ['dist/feat.js', 'lib/feat.js', 'build/feat.js', 'out/feat.js']) {
      const res = evaluateAggregatedUnitCoverage({
        receipts: [covReceipt({ [compiled]: { executableLines: [1, 2], coveredLines: [1, 2] } }, [compiled])],
        changedProdPaths: ['src/feat.ts'],
        newProdPaths: new Set<string>(),
        diffText: modFileDiff('src/feat.ts', execLines(12)),
        wave: 1,
        minDiffCoverage: 0.8,
        enforcement: 'strict',
      });
      expect(res.ok, `compiled=${compiled}`).toBe(true);
      expect(res.degradedReason).toBe('source_map_miss:src/feat.ts');
    }

    // Unexecuted compiled counterpart (coveredLines empty, not in coveredPaths) must NOT exempt
    const unexecuted = evaluateAggregatedUnitCoverage({
      receipts: [covReceipt({ 'dist/feat.js': { executableLines: [1, 2], coveredLines: [] } }, [])],
      changedProdPaths: ['src/feat.ts'],
      newProdPaths: new Set<string>(),
      diffText: modFileDiff('src/feat.ts', execLines(12)),
      wave: 1,
      minDiffCoverage: 0.8,
      enforcement: 'strict',
    });
    expect(unexecuted.ok).toBe(false);

    // Source-mapped existing .ts with 0 covered lines must still fail
    const mappedZero = evaluateAggregatedUnitCoverage({
      receipts: [covReceipt({ 'src/feat.ts': { executableLines: [1, 2], coveredLines: [] } }, [])],
      changedProdPaths: ['src/feat.ts'],
      newProdPaths: new Set<string>(),
      diffText: modFileDiff('src/feat.ts', execLines(12)),
      wave: 1,
      minDiffCoverage: 0.8,
      enforcement: 'strict',
    });
    expect(mappedZero.ok).toBe(false);
  });
});
