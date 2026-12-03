import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OracleExecutionReceipt } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectV8FileCoverage,
  countAddedExecutableLines,
  evaluateAggregatedUnitCoverage,
  parseLcovFileCoverage,
} from '../src/coverage-diff.js';

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const execLines = (n: number): string[] => Array.from({ length: n }, (_, i) => `+export const v${i} = compute(${i});`);
const newFileDiff = (filePath: string, lines: readonly string[]): string =>
  [`diff --git a/${filePath} b/${filePath}`, '--- /dev/null', `+++ b/${filePath}`, `@@ -0,0 +1,${lines.length} @@`, ...lines].join('\n');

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

describe('R10 P1: coverage-diff strict enforcement bypass fixes', () => {
  it('does not treat tests/fixtures/index.js or unrelated dir index.js as source_map_miss for src/billing/index.ts', () => {
    for (const fakeJs of ['tests/fixtures/index.js', 'dist/auth/index.js', 'dist/index.js', 'src/billing/index.test.js']) {
      const res = evaluateAggregatedUnitCoverage({
        receipts: [covReceipt({ [fakeJs]: { executableLines: [1, 2], coveredLines: [1, 2] } }, [fakeJs])],
        changedProdPaths: ['src/billing/index.ts'],
        newProdPaths: new Set(['src/billing/index.ts']),
        diffText: newFileDiff('src/billing/index.ts', execLines(12)),
        wave: 1,
        minDiffCoverage: 0.8,
        enforcement: 'strict',
      });
      expect(res.ok, `fakeJs=${fakeJs}`).toBe(false);
      expect(res.degradedReason).toBeUndefined();
    }

    for (const validJs of ['dist/billing/index.js', 'lib/billing/index.js', 'src/billing/index.js']) {
      const res = evaluateAggregatedUnitCoverage({
        receipts: [covReceipt({ [validJs]: { executableLines: [1, 2], coveredLines: [1, 2] } }, [validJs])],
        changedProdPaths: ['src/billing/index.ts'],
        newProdPaths: new Set(['src/billing/index.ts']),
        diffText: newFileDiff('src/billing/index.ts', execLines(12)),
        wave: 1,
        minDiffCoverage: 0.8,
        enforcement: 'strict',
      });
      expect(res.ok, `validJs=${validJs}`).toBe(true);
      expect(res.degradedReason).toBe('source_map_miss:src/billing/index.ts');
    }
  });

  it('counts semicolon-separated statements on minified + lines so 2 minified lines do not get <10 exempt', () => {
    const minLine1 = '+const a=1;const b=2;const c=3;const d=4;const e=5;const f=6;export const g=a+b+c+d+e+f;';
    const minLine2 = '+const h=1;const i=2;const j=3;const k=4;const l=5;const m=6;export const n=h+i+j+k+l+m;';
    const diff = newFileDiff('src/min.ts', [minLine1, minLine2]);
    expect(countAddedExecutableLines(diff, new Set(['src/min.ts']))).toBeGreaterThanOrEqual(10);

    const res = evaluateAggregatedUnitCoverage({
      receipts: [covReceipt({ 'src/unrelated.ts': { executableLines: [1], coveredLines: [1] } })],
      changedProdPaths: ['src/min.ts'],
      newProdPaths: new Set(['src/min.ts']),
      diffText: diff,
      wave: 1,
      minDiffCoverage: 0.8,
      enforcement: 'strict',
    });
    expect(res.ok).toBe(false);
    expect(res.exempted).toBe(false);
    expect(res.degradedReason).not.toBe('small_diff_under_10_exec_lines');
  });

  it('uses realpathSync.native in safeReal so APFS case variants match canonical prodFiles', () => {
    const root = realpathSync.native(mkTmp('berry-r10-apfs-'));
    mkdirSync(join(root, 'src'), { recursive: true });
    const canonicalFile = join(root, 'src', 'BillingService.ts');
    const code = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n';
    writeFileSync(canonicalFile, code, 'utf8');

    const variantFile = join(root, 'SRC', 'billingservice.ts');
    if (!existsSync(variantFile)) {
      // Case-sensitive filesystem (e.g. Linux ext4): nothing to case-fold, verify canonical path works.
      const lcov = `SF:${canonicalFile}\nDA:1,1\nDA:2,1\nDA:3,1\nend_of_record\n`;
      expect(parseLcovFileCoverage(lcov, root)['src/BillingService.ts']).toBeDefined();
      return;
    }

    const lcov = `SF:${variantFile}\nDA:1,1\nDA:2,1\nDA:3,1\nend_of_record\n`;
    const parsed = parseLcovFileCoverage(lcov, root);
    expect(parsed['src/BillingService.ts']).toEqual({ executableLines: [1, 2, 3], coveredLines: [1, 2, 3] });

    const v8Dir = join(root, 'v8');
    mkdirSync(v8Dir);
    const url = pathToFileURL(variantFile).href;
    writeFileSync(
      join(v8Dir, 'cov.json'),
      JSON.stringify({ result: [{ url, functions: [{ ranges: [{ startOffset: 0, endOffset: code.length, count: 1 }] }] }] }),
    );
    const v8Cov = collectV8FileCoverage(v8Dir, root);
    expect(v8Cov['src/BillingService.ts']).toEqual({ executableLines: [1, 2, 3], coveredLines: [1, 2, 3] });
  });
});
