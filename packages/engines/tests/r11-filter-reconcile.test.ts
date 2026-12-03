import { describe, expect, it } from 'vitest';
import {
  argvHasNameFilter,
  extractExecutedTestCount,
  extractFailedTestIds,
  reconcileReceiptWithLockedTests,
} from '../src/judge-reports.js';

const receipt = (over: Record<string, unknown> = {}) => ({
  oracleId: 'O-R11',
  ok: true,
  exitCode: 0,
  durationMs: 1,
  passedCount: 1,
  failedCount: 0,
  skippedCount: 0,
  coveredPaths: [],
  v8DiffCoverage: null,
  summary: 'ok',
  ...over,
});

describe('R11-1: Vitest line filter, Cargo positional filter, executedTestCount=0, and unittest-text failed IDs', () => {
  it('detects Vitest :line and :line:col filters while ignoring flag values like --exclude a.test.ts:999', () => {
    expect(argvHasNameFilter(['vitest', 'run', 'tests/a.test.ts:2'])).toBe(true);
    expect(argvHasNameFilter(['vitest', 'run', '--includeTaskLocation', 'tests/a.test.ts:12:5'])).toBe(true);
    expect(argvHasNameFilter(['pnpm', 'exec', 'vitest', 'run', 'tests/a.test.ts:3'])).toBe(true);
    expect(argvHasNameFilter(['vitest', 'run', '--exclude', 'a.test.ts:999', 'tests/a.test.ts'])).toBe(false);
    expect(argvHasNameFilter(['vitest', 'run', 'tests/a.test.ts'])).toBe(false);
  });

  it('detects Cargo positional & post-dd filters while keeping --quiet / --lib / -p pkg / -- --nocapture clean', () => {
    expect(argvHasNameFilter(['cargo', 'test', 'only_one_test'])).toBe(true);
    expect(argvHasNameFilter(['cargo', 'test', '-p', 'pkg', 'only_one_test'])).toBe(true);
    expect(argvHasNameFilter(['cargo', 'test', 'tests::only_one'])).toBe(true);
    expect(argvHasNameFilter(['cargo', 'test', '--', 'only_one_test'])).toBe(true);
    expect(argvHasNameFilter(['cargo', 'test', '--', '--skip', 'slow_test'])).toBe(true);

    expect(argvHasNameFilter(['cargo', 'test'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '--quiet'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '--lib'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '-p', 'pkg'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '--package', 'pkg'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '--', '--nocapture'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '--', '--quiet', '--exact', '--ignored', '--show-output'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', '--', '--color', 'never', '--format=pretty'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', './...'])).toBe(false);
    expect(argvHasNameFilter(['cargo', 'test', 'src/...'])).toBe(false);
  });

  it('reconcileReceiptWithLockedTests rejects Vitest :line and Cargo positional partial runs and executedTestCount === 0', () => {
    const vPartial = reconcileReceiptWithLockedTests({
      receipt: receipt({ passedCount: 1, executedTestCount: 1 }),
      argv: ['vitest', 'run', 'tests/a.test.ts:2'],
      lexicalCount: 3,
      coverageEnforcement: 'strict',
    });
    expect(vPartial).toMatchObject({ ok: false, code: 'ORACLE_PARTIALLY_EXECUTED' });
    if (!vPartial.ok) expect(vPartial.reason).toContain('tests/a.test.ts:2');

    const cPartial = reconcileReceiptWithLockedTests({
      receipt: receipt({ passedCount: 1, executedTestCount: 1 }),
      argv: ['cargo', 'test', 'only_one_test'],
      lexicalCount: 3,
      coverageEnforcement: 'strict',
    });
    expect(cPartial).toMatchObject({ ok: false, code: 'ORACLE_PARTIALLY_EXECUTED' });
    if (!cPartial.ok) expect(cPartial.reason).toContain('only_one_test');

    // executedTestCount === 0 fails as ORACLE_NOT_EXECUTED even when passedCount > 0 and no filter is present
    const spoofedZero = reconcileReceiptWithLockedTests({
      receipt: receipt({ passedCount: 2, executedTestCount: 0 }),
      argv: ['node', '--test', 'tests/a.test.mjs'],
      lexicalCount: 2,
      coverageEnforcement: 'strict',
    });
    expect(spoofedZero).toMatchObject({ ok: false, code: 'ORACLE_NOT_EXECUTED' });
  });

  it('extracts FAIL/ERROR test IDs for unittest-text when present, stays undefined otherwise, and never reports executedTestCount=0', () => {
    const unitFail = [
      '======================================================================',
      'FAIL: test_discount (tests.test_pricing.TestPricing)',
      '----------------------------------------------------------------------',
      'AssertionError: 10 != 20',
      '',
      '======================================================================',
      'ERROR: test_boom (tests.test_pricing.TestPricing)',
      '----------------------------------------------------------------------',
      'RuntimeError: boom',
      '',
      'Ran 3 tests in 0.002s',
      '',
      'FAILED (failures=1, errors=1)',
    ].join('\n');
    expect(extractFailedTestIds('unittest-text', unitFail)).toEqual([
      'tests.test_pricing.TestPricing::test_boom',
      'tests.test_pricing.TestPricing::test_discount',
    ]);
    expect(extractFailedTestIds('unittest-text', 'Ran 3 tests in 0.1s\nFAILED (failures=1)')).toBeUndefined();
    expect(extractExecutedTestCount('unittest-text', unitFail)).toBeNull();
  });
});
