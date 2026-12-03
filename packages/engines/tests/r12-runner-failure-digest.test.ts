import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InPlaceOracleInput, OracleExecutionReceipt } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import { harnessBudget } from '../../../examples/perf-budget.mjs';
import { computeTestClosureHashes, extractFailureDigest, normalizeFailureExcerpt, runOracleInPlace } from '../src/judge-runner.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'berry-r12-digest-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R12: runner failureDigest extraction & normalization', () => {
  it(
    'node --test: attaches sha256 failureDigest on failure, omits on pass, distinguishes AssertionError vs TypeError, and stays invariant across line shifts',
    async () => {
      const repo = makeTempDir('berry-r12-node-');
      writeFiles(repo, {
        'data/config.json': JSON.stringify({ mode: 'assertA' }),
        'src/app.mjs': [
          "import { readFileSync } from 'node:fs';",
          'function failAssertPrimary() {',
          '  return 6;',
          '}',
          '// padding',
          '// padding',
          '// padding',
          'function failAssertShifted() {',
          '  return 6;',
          '}',
          'export function compute() {',
          "  const cfg = JSON.parse(readFileSync(new URL('../data/config.json', import.meta.url), 'utf8'));",
          "  if (cfg.mode === 'pass') return 4;",
          "  if (cfg.mode === 'assertB') return failAssertShifted();",
          "  if (cfg.mode === 'typeError') {",
          '    const obj = null;',
          '    return obj.value;',
          '  }',
          '  return failAssertPrimary();',
          '}',
          '',
        ].join('\n'),
        'tests/app.test.mjs': [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { compute } from '../src/app.mjs';",
          "test('compute returns 4', () => {",
          '  assert.equal(compute(), 4);',
          '});',
          '',
        ].join('\n'),
      });

      const mkInput = (): InPlaceOracleInput => ({
        repoRoot: repo,
        oracleId: 'O-NODE',
        kind: 'unit',
        argv: ['node', '--test', 'tests/app.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(repo, ['tests/app.test.mjs']),
        candidateTreeDigest: '',
      });

      const assertA: OracleExecutionReceipt = await runOracleInPlace(mkInput());
      expect(assertA.ok).toBe(false);
      expect(assertA.summary).toMatch(/^Oracle failed \(exit=1, passed=0, failed=1\)$/);
      expect(assertA.failureDigest).toMatch(/^[0-9a-f]{64}$/);

      // Same AssertionError triggered from a different line number in src/app.mjs -> identical failureDigest.
      writeFileSync(join(repo, 'data/config.json'), JSON.stringify({ mode: 'assertB' }));
      const assertB: OracleExecutionReceipt = await runOracleInPlace(mkInput());
      expect(assertB.ok).toBe(false);
      expect(assertB.failureDigest).toBe(assertA.failureDigest);

      // Switching failure from AssertionError to TypeError -> different failureDigest.
      writeFileSync(join(repo, 'data/config.json'), JSON.stringify({ mode: 'typeError' }));
      const typeErr: OracleExecutionReceipt = await runOracleInPlace(mkInput());
      expect(typeErr.ok).toBe(false);
      expect(typeErr.failureDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(typeErr.failureDigest).not.toBe(assertA.failureDigest);

      // Passing oracle must NOT carry failureDigest.
      writeFileSync(join(repo, 'data/config.json'), JSON.stringify({ mode: 'pass' }));
      const passRes: OracleExecutionReceipt = await runOracleInPlace(mkInput());
      expect(passRes.ok).toBe(true);
      expect(passRes.failureDigest).toBeUndefined();
    },
    harnessBudget(15_000),
  );

  it(
    'vitest: attaches sha256 failureDigest from assertionResults.failureMessages, distinguishes AssertionError vs TypeError, and ignores line shifts',
    async () => {
      expect(existsSync(VITEST_BIN)).toBe(true);
      const repo = makeTempDir('berry-r12-vitest-');
      writeFiles(repo, {
        'package.json': JSON.stringify({ name: 'r12-vitest-fixture', private: true, type: 'module' }),
        'vitest.config.mjs': [
          'export default {',
          '  test: {',
          '    globals: true,',
          "    environment: 'node',",
          "    pool: 'threads',",
          '    poolOptions: { threads: { singleThread: true } },',
          '  },',
          '};',
          '',
        ].join('\n'),
        'data/config.json': JSON.stringify({ mode: 'assertA' }),
        'src/app.mjs': [
          "import { readFileSync } from 'node:fs';",
          'function helperA() {',
          '  return 6;',
          '}',
          '// spacer 1',
          '// spacer 2',
          '// spacer 3',
          'function helperB() {',
          '  return 6;',
          '}',
          'export function compute() {',
          "  const cfg = JSON.parse(readFileSync(new URL('../data/config.json', import.meta.url), 'utf8'));",
          "  if (cfg.mode === 'pass') return 4;",
          "  if (cfg.mode === 'assertB') return helperB();",
          "  if (cfg.mode === 'typeError') {",
          '    const obj = null;',
          '    return obj.value;',
          '  }',
          '  return helperA();',
          '}',
          '',
        ].join('\n'),
        'tests/app.test.mjs': [
          "import { compute } from '../src/app.mjs';",
          "describe('app', () => {",
          "  it('computes 4', () => {",
          '    expect(compute()).toBe(4);',
          '  });',
          '});',
          '',
        ].join('\n'),
      });

      const mkInput = (): InPlaceOracleInput => ({
        repoRoot: repo,
        oracleId: 'O-VITEST',
        kind: 'unit',
        argv: [VITEST_BIN, 'run', 'tests/app.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(repo, ['tests/app.test.mjs']),
        candidateTreeDigest: '',
      });

      const assertA = await runOracleInPlace(mkInput());
      expect(assertA.ok).toBe(false);
      expect(assertA.summary).toMatch(/^Oracle failed \(exit=1, passed=0, failed=1\)$/);
      expect(assertA.failureDigest).toMatch(/^[0-9a-f]{64}$/);

      // Identical AssertionError with shifted line numbers -> same failureDigest.
      writeFileSync(join(repo, 'data/config.json'), JSON.stringify({ mode: 'assertB' }));
      const assertB = await runOracleInPlace(mkInput());
      expect(assertB.ok).toBe(false);
      expect(assertB.failureDigest).toBe(assertA.failureDigest);

      // AssertionError -> TypeError -> different failureDigest.
      writeFileSync(join(repo, 'data/config.json'), JSON.stringify({ mode: 'typeError' }));
      const typeErr = await runOracleInPlace(mkInput());
      expect(typeErr.ok).toBe(false);
      expect(typeErr.failureDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(typeErr.failureDigest).not.toBe(assertA.failureDigest);
    },
    harnessBudget(20_000),
  );

  it('extractFailureDigest covers vitest-json, jest-json, junit-xml, go-json, cargo-json, node-tap, unittest-text, and stderr/stdout fallbacks', () => {
    // 1. vitest-json / jest-json: distinguishes error types, invariant to line/col/temp-path/order shifts
    const vjA = JSON.stringify({
      testResults: [
        {
          name: '/tmp/ws-1/a.test.ts',
          status: 'failed',
          assertionResults: [{ status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2\n at /tmp/ws-1/src/f.ts:12:4'] }],
        },
        {
          name: '/tmp/ws-1/b.test.ts',
          status: 'failed',
          message: 'SyntaxError: Unexpected token',
          assertionResults: [],
        },
      ],
    });
    const vjAShifted = JSON.stringify({
      testResults: [
        {
          name: '/tmp/ws-2/b.test.ts',
          status: 'failed',
          message: 'SyntaxError: Unexpected token',
          assertionResults: [],
        },
        {
          name: '/tmp/ws-2/a.test.ts',
          status: 'failed',
          assertionResults: [{ status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2\n at /tmp/ws-2/src/f.ts:44:9'] }],
        },
      ],
    });
    const vjTypeErr = JSON.stringify({
      testResults: [
        {
          name: '/tmp/ws-2/a.test.ts',
          status: 'failed',
          assertionResults: [{ status: 'failed', failureMessages: ["TypeError: Cannot read properties of null (reading 'x')\n at /tmp/ws-2/src/f.ts:44:9"] }],
        },
      ],
    });
    expect(extractFailureDigest('vitest-json', vjA)).toBe(extractFailureDigest('vitest-json', vjAShifted));
    expect(extractFailureDigest('jest-json', vjA)).toBe(extractFailureDigest('jest-json', vjAShifted));
    expect(extractFailureDigest('vitest-json', vjA)).not.toBe(extractFailureDigest('vitest-json', vjTypeErr));

    // 2. junit-xml: <failure> / <error>
    const junitAssert = '<testsuite tests="1" failures="1"><testcase name="t1"><failure type="AssertionError" message="assert 1 == 2">File "src/app.py", line 10, in fn</failure></testcase></testsuite>';
    const junitAssertShifted = '<testsuite tests="1" failures="1"><testcase name="t1"><failure type="AssertionError" message="assert 1 == 2">File "/tmp/ws2/src/app.py", line 99, in fn</failure></testcase></testsuite>';
    const junitType = '<testsuite tests="1" errors="1"><testcase name="t1"><error type="TypeError" message="bad operand">File "/tmp/ws2/src/app.py", line 99, in fn</error></testcase></testsuite>';
    expect(extractFailureDigest('junit-xml', junitAssert)).toBe(extractFailureDigest('junit-xml', junitAssertShifted));
    expect(extractFailureDigest('junit-xml', junitAssert)).not.toBe(extractFailureDigest('junit-xml', junitType));

    // 3. go-json: Output error lines for failed test
    const goA = [
      JSON.stringify({ Time: '2026-12-03T10:00:00Z', Action: 'output', Package: 'pkg', Test: 'TestAdd', Output: '=== RUN   TestAdd\n' }),
      JSON.stringify({ Time: '2026-12-03T10:00:00Z', Action: 'output', Package: 'pkg', Test: 'TestAdd', Output: '    add_test.go:12: got 1 want 2\n' }),
      JSON.stringify({ Time: '2026-12-03T10:00:01Z', Action: 'fail', Package: 'pkg', Test: 'TestAdd', Elapsed: 0.01 }),
    ].join('\n');
    const goAShifted = [
      JSON.stringify({ Time: '2026-12-03T11:22:33Z', Action: 'output', Package: 'pkg', Test: 'TestAdd', Output: '    add_test.go:48: got 1 want 2\n' }),
      JSON.stringify({ Time: '2026-12-03T11:22:34Z', Action: 'fail', Package: 'pkg', Test: 'TestAdd', Elapsed: 0.25 }),
    ].join('\n');
    const goPanic = [
      JSON.stringify({ Time: '2026-12-03T11:22:33Z', Action: 'output', Package: 'pkg', Test: 'TestAdd', Output: 'panic: runtime error: nil pointer dereference\n' }),
      JSON.stringify({ Time: '2026-12-03T11:22:34Z', Action: 'fail', Package: 'pkg', Test: 'TestAdd', Elapsed: 0.25 }),
    ].join('\n');
    expect(extractFailureDigest('go-json', goA)).toBe(extractFailureDigest('go-json', goAShifted));
    expect(extractFailureDigest('go-json', goA)).not.toBe(extractFailureDigest('go-json', goPanic));

    // 4. cargo-json: json + libtest stdout
    const cargoA = "---- tests::it_works stdout ----\nthread 'tests::it_works' panicked at src/lib.rs:10:9:\nassertion `left == right` failed\n  left: 1\n right: 2\nfailures:\n";
    const cargoAShifted = "---- tests::it_works stdout ----\nthread 'tests::it_works' panicked at src/lib.rs:42:3:\nassertion `left == right` failed\n  left: 1\n right: 2\nfailures:\n";
    const cargoPanic = "---- tests::it_works stdout ----\nthread 'tests::it_works' panicked at src/lib.rs:42:3:\nindex out of bounds: the len is 0 but the index is 1\nfailures:\n";
    expect(extractFailureDigest('cargo-json', cargoA)).toBe(extractFailureDigest('cargo-json', cargoAShifted));
    expect(extractFailureDigest('cargo-json', cargoA)).not.toBe(extractFailureDigest('cargo-json', cargoPanic));

    // 5. unittest-text
    const utA = 'FAIL: test_a (tests.test_app.T.test_a)\nFile "/tmp/a/tests/test_app.py", line 10, in test_a\nAssertionError: 1 != 2\nRan 1 test in 0.001s\n';
    const utAShifted = 'FAIL: test_a (tests.test_app.T.test_a)\nFile "/tmp/b/tests/test_app.py", line 35, in test_a\nAssertionError: 1 != 2\nRan 1 test in 0.089s\n';
    const utType = 'ERROR: test_a (tests.test_app.T.test_a)\nFile "/tmp/b/tests/test_app.py", line 35, in test_a\nTypeError: unsupported operand\nRan 1 test in 0.089s\n';
    expect(extractFailureDigest('unittest-text', utA)).toBe(extractFailureDigest('unittest-text', utAShifted));
    expect(extractFailureDigest('unittest-text', utA)).not.toBe(extractFailureDigest('unittest-text', utType));

    // 6. Fallback to proc.stderr / proc.stdout when rawReport is empty, and undefined when all are empty
    const errA = extractFailureDigest('vitest-json', '', 'SyntaxError: Unexpected token at /tmp/ws-1/src/a.ts:12:5 (12ms)', '');
    const errAShifted = extractFailureDigest('vitest-json', '', 'SyntaxError: Unexpected token at /tmp/ws-2/src/a.ts:99:1 (88ms)', '');
    const errOther = extractFailureDigest('vitest-json', '', 'ReferenceError: foo is not defined at /tmp/ws-2/src/a.ts:99:1', '');
    expect(errA).toMatch(/^[0-9a-f]{64}$/);
    expect(errA).toBe(errAShifted);
    expect(errA).not.toBe(errOther);
    expect(extractFailureDigest('node-tap', '', '', '')).toBeUndefined();
    expect(normalizeFailureExcerpt('  \x1b[31mError\x1b[0m at /tmp/x/a.ts:1:2 2026-12-03T10:00:00Z 15.2ms 0xdeadbeef  ')).toBe(
      'Error at <path> <ts> <dur> <hex>',
    );
  });
});
