import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { InPlaceOracleInput } from '../packages/core/src/index.js';
import {
  augmentWithMachineReport,
  computeTestClosureHashes,
  parseMachineReport,
  runBerrySelftest,
  runOracleInPlace,
  SELFTEST_LEG_COUNT,
  verifyTestClosureHashes,
  type ReportFormat,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NODE_BIN = process.execPath;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function gitStatusPorcelain(cwd: string): string {
  return execFileSync('git', ['status', '--porcelain'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Judge Runner & Selftest Real-World Edge-Case Stress Suite', () => {
  it('1. 6-Format Machine Report Parsing Matrix (valid, 0-pass, mixed pass+skip, malformed/truncated, and real afterAll crash)', async () => {
    const reportDir = makeTempDir('berry-6fmt-aug-');

    // Verify framework -> machine report format wiring across all 6 runners
    expect(augmentWithMachineReport([NODE_BIN, '--test', 'tests/a.test.mjs'], 'node-test', reportDir).reportFormat).toBe('node-tap');
    expect(augmentWithMachineReport(['vitest', 'run', 'tests/a.test.ts'], 'vitest', reportDir).reportFormat).toBe('vitest-json');
    expect(augmentWithMachineReport(['jest', 'tests/a.test.ts'], 'jest', reportDir).reportFormat).toBe('jest-json');
    const pytestAug = augmentWithMachineReport(['pytest', 'tests/test_a.py'], 'pytest', reportDir);
    expect(pytestAug.reportFormat).toBe('junit-xml');
    expect(pytestAug.reportFile).toBe(join(reportDir, 'pytest-junit.xml'));
    expect(augmentWithMachineReport(['go', 'test', './...'], 'go', reportDir).reportFormat).toBe('go-json');
    expect(augmentWithMachineReport(['cargo', 'test', '--lib'], 'cargo', reportDir).reportFormat).toBe('cargo-json');

    interface FormatMatrixCase {
      readonly label: string;
      readonly format: ReportFormat;
      readonly validMulti: string;
      readonly expectedValid: { readonly passed: number; readonly failed: number; readonly skipped: number };
      readonly zeroPass: string;
      readonly mixedPassSkip: string;
      readonly expectedMixed: { readonly passed: number; readonly failed: number; readonly skipped: number };
      readonly malformedPayloads: readonly string[];
    }

    const matrix: readonly FormatMatrixCase[] = [
      {
        label: 'node-tap',
        format: 'node-tap',
        validMulti: [
          'TAP version 13',
          '# Subtest: tests/math.test.mjs',
          '    # Subtest: adds positive numbers',
          '    ok 1 - adds positive numbers',
          '    # Subtest: handles zero',
          '    ok 2 - handles zero',
          '    # Subtest: parses fixture.ts',
          '    ok 3 - parses fixture.ts',
          '    1..3',
          'ok 1 - tests/math.test.mjs',
          '1..1',
          '# tests 3',
          '# suites 1',
          '# pass 3',
          '# fail 0',
          '# cancelled 0',
          '# skipped 0',
          '# todo 0',
        ].join('\n'),
        expectedValid: { passed: 3, failed: 0, skipped: 0 },
        zeroPass: [
          'TAP version 13',
          '# Subtest: tests/empty.test.mjs',
          'ok 1 - tests/empty.test.mjs',
          '1..1',
          '# tests 1',
          '# suites 0',
          '# pass 1',
          '# fail 0',
          '# skipped 0',
          '# todo 0',
        ].join('\n'),
        mixedPassSkip: [
          'TAP version 13',
          '# Subtest: suite',
          '    # Subtest: ok one',
          '    ok 1 - ok one',
          '    # Subtest: ok two',
          '    ok 2 - ok two',
          '    # Subtest: skipped case',
          '    ok 3 - skipped case # SKIP',
          '    # Subtest: todo case',
          '    ok 4 - todo case # TODO',
          '    1..4',
          'ok 1 - suite',
          '1..1',
          '# tests 4',
          '# pass 2',
          '# fail 0',
          '# skipped 1',
          '# todo 1',
        ].join('\n'),
        expectedMixed: { passed: 2, failed: 0, skipped: 2 },
        malformedPayloads: ['', 'TAP version 13\n# Subtest: cut off mid-stream\nok 1 - cut off', '1..2\n# no summary counts at all'],
      },
      {
        label: 'vitest-json',
        format: 'vitest-json',
        validMulti: JSON.stringify({
          numTotalTests: 4,
          numPassedTests: 4,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          success: true,
        }),
        expectedValid: { passed: 4, failed: 0, skipped: 0 },
        zeroPass: JSON.stringify({
          numTotalTests: 0,
          numPassedTests: 0,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: [],
        }),
        mixedPassSkip: JSON.stringify({
          numPassedTests: 3,
          numFailedTests: 0,
          numPendingTests: 1,
          numTodoTests: 2,
        }),
        expectedMixed: { passed: 3, failed: 0, skipped: 3 },
        malformedPayloads: ['', '{"numPassedTests": 3, "testResults": [', '{"unrelated": true}', 'not-json-at-all'],
      },
      {
        label: 'jest-json',
        format: 'jest-json',
        validMulti: JSON.stringify({
          testResults: [
            {
              assertionResults: [
                { status: 'passed' },
                { status: 'passed' },
                { status: 'passed' },
              ],
            },
          ],
        }),
        expectedValid: { passed: 3, failed: 0, skipped: 0 },
        zeroPass: JSON.stringify({
          numPassedTests: 0,
          numFailedTests: 0,
          numPendingTests: 0,
          testResults: [],
        }),
        mixedPassSkip: JSON.stringify({
          testResults: [
            {
              assertionResults: [
                { status: 'passed' },
                { status: 'passed' },
                { status: 'skipped' },
                { status: 'pending' },
                { status: 'todo' },
              ],
            },
          ],
        }),
        expectedMixed: { passed: 2, failed: 0, skipped: 3 },
        malformedPayloads: ['', '{"numPassedTests":', '{}', '<<<corrupt>>>'],
      },
      {
        label: 'pytest-junit',
        format: 'junit-xml',
        validMulti: [
          '<?xml version="1.0" encoding="utf-8"?>',
          '<testsuites>',
          '  <testsuite name="unit" tests="3" errors="0" failures="0" skipped="0"></testsuite>',
          '  <testsuite name="integration" tests="2" errors="0" failures="0" skipped="0"></testsuite>',
          '</testsuites>',
        ].join('\n'),
        expectedValid: { passed: 5, failed: 0, skipped: 0 },
        zeroPass: '<?xml version="1.0" encoding="utf-8"?><testsuites tests="0" errors="0" failures="0" skipped="0"/>',
        mixedPassSkip: '<?xml version="1.0" encoding="utf-8"?><testsuite name="pytest" tests="5" errors="0" failures="0" skipped="1" disabled="1"/>',
        expectedMixed: { passed: 3, failed: 0, skipped: 2 },
        malformedPayloads: ['', '<?xml version="1.0"?><testsuite name="truncated" tests="3"', '<notjunit>ok</notjunit>'],
      },
      {
        label: 'go-json',
        format: 'go-json',
        validMulti: [
          JSON.stringify({ Action: 'start', Package: 'example.com/calc' }),
          JSON.stringify({ Action: 'run', Package: 'example.com/calc', Test: 'TestAdd' }),
          JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Test: 'TestAdd', Elapsed: 0.01 }),
          JSON.stringify({ Action: 'run', Package: 'example.com/calc', Test: 'TestSub' }),
          JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Test: 'TestSub', Elapsed: 0.01 }),
          JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Elapsed: 0.02 }),
        ].join('\n'),
        expectedValid: { passed: 2, failed: 0, skipped: 0 },
        zeroPass: [
          JSON.stringify({ Action: 'start', Package: 'example.com/empty' }),
          JSON.stringify({ Action: 'output', Package: 'example.com/empty', Output: 'testing: warning: no tests to run\n' }),
          JSON.stringify({ Action: 'pass', Package: 'example.com/empty', Elapsed: 0.0 }),
        ].join('\n'),
        mixedPassSkip: [
          JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Test: 'TestOne' }),
          JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Test: 'TestTwo' }),
          JSON.stringify({ Action: 'skip', Package: 'example.com/calc', Test: 'TestSkipped' }),
          JSON.stringify({ Action: 'pass', Package: 'example.com/calc' }),
        ].join('\n'),
        expectedMixed: { passed: 2, failed: 0, skipped: 1 },
        malformedPayloads: ['', '{"Action":"pass","Test":"TestTruncated', 'plain non-json output'],
      },
      {
        label: 'cargo-json',
        format: 'cargo-json',
        validMulti: [
          JSON.stringify({ type: 'suite', event: 'started', test_count: 3 }),
          JSON.stringify({ type: 'test', event: 'ok', name: 'math::test_add' }),
          JSON.stringify({ type: 'test', event: 'ok', name: 'math::test_sub' }),
          JSON.stringify({ type: 'test', event: 'ok', name: 'math::test_mul' }),
          JSON.stringify({ type: 'suite', event: 'ok', passed: 3, failed: 0, ignored: 0 }),
        ].join('\n'),
        expectedValid: { passed: 3, failed: 0, skipped: 0 },
        zeroPass: 'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;\n',
        mixedPassSkip: [
          JSON.stringify({ type: 'test', event: 'ok', name: 'math::test_add' }),
          JSON.stringify({ type: 'test', event: 'ok', name: 'math::test_sub' }),
          JSON.stringify({ type: 'test', event: 'ignored', name: 'math::test_slow' }),
        ].join('\n'),
        expectedMixed: { passed: 2, failed: 0, skipped: 1 },
        malformedPayloads: ['', '{"type":"test","event":"ok"', 'compiling crate v0.1.0\nwarning: unused var'],
      },
    ];

    for (const tc of matrix) {
      expect(parseMachineReport(tc.format, tc.validMulti), `${tc.label} validMulti`).toEqual(tc.expectedValid);
      expect(parseMachineReport(tc.format, tc.zeroPass), `${tc.label} zeroPass`).toEqual({ passed: 0, failed: 0, skipped: 0 });
      expect(parseMachineReport(tc.format, tc.mixedPassSkip), `${tc.label} mixedPassSkip`).toEqual(tc.expectedMixed);
      for (const bad of tc.malformedPayloads) {
        expect(parseMachineReport(tc.format, bad), `${tc.label} malformed: ${JSON.stringify(bad)}`).toBeNull();
      }
    }

    // Real end-to-end oracle checks: 0-pass ZERO_TESTS_EXECUTED, mixed pass+skip rejection, and real afterAll crash
    const repo = makeTempDir('berry-6fmt-e2e-');
    writeFiles(repo, {
      'tests/zero.test.mjs': '// Zero tests registered\nexport const noop = true;\n',
      'tests/mixed-skip.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('passes', () => { assert.equal(2 + 2, 4); });",
        "test('skipped', { skip: true }, () => { assert.equal(1, 2); });",
        '',
      ].join('\n'),
      'tests/afterall_crash_test.py': '# teardown crash placeholder\n',
      'node_modules/.bin/pytest': [
        `#!${process.execPath}`,
        "import { writeFileSync } from 'node:fs';",
        "const jf = process.argv.find((a) => a.startsWith('--junitxml='))?.slice('--junitxml='.length);",
        'if (jf) writeFileSync(jf, \'<testsuite tests="1" failures="0" errors="0" skipped="0"><testcase name="test_ok"/></testsuite>\\n\', "utf8");',
        "console.error('afterAll teardown crash');",
        'process.exit(1);',
        '',
      ].join('\n'),
    });
    const fakePytestCrash = join(repo, 'node_modules', '.bin', 'pytest');
    chmodSync(fakePytestCrash, 0o755);

    const mkOracle = (rel: string): InPlaceOracleInput => ({
      repoRoot: repo,
      oracleId: `ora-${rel}`,
      kind: 'unit',
      argv: [NODE_BIN, '--test', rel],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, [rel]),
      candidateTreeDigest: '',
    });

    // 1a. Real 0-pass test file -> ZERO_TESTS_EXECUTED (even though node exits 0)
    const zeroReceipt = await runOracleInPlace(mkOracle('tests/zero.test.mjs'));
    expect(zeroReceipt.ok).toBe(false);
    expect(zeroReceipt.exitCode).toBe(0);
    expect(zeroReceipt.passedCount).toBe(0);
    expect(zeroReceipt.errorCode).toBe('ZERO_TESTS_EXECUTED');

    // 1b. Real mixed pass + skip -> NEVER false-green
    const skipReceipt = await runOracleInPlace(mkOracle('tests/mixed-skip.test.mjs'));
    expect(skipReceipt.ok).toBe(false);
    expect(skipReceipt.passedCount).toBe(1);
    expect(skipReceipt.skippedCount).toBe(1);
    expect(skipReceipt.errorCode).toBe('ORACLE_FAILED');

    // 1c. Real afterAll teardown crash: machine report reports passed === 1, failed === 0, but exitCode === 1 -> MUST be ok: false!
    const crashReceipt = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'ora-tests/afterall_crash_test.py',
      kind: 'unit',
      argv: [fakePytestCrash, 'tests/afterall_crash_test.py'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/afterall_crash_test.py', 'node_modules/.bin/pytest']),
      candidateTreeDigest: '',
    });
    expect(crashReceipt.ok, `afterAll crash must NEVER return false-green: ${JSON.stringify(crashReceipt)}`).toBe(false);
    expect(crashReceipt.passedCount).toBe(1);
    expect(crashReceipt.exitCode).toBe(1);
    expect(crashReceipt.errorCode).toBe('ORACLE_FAILED');
  }, Math.round(harnessBudget(30000)));

  it('2. Real Oracle Subprocess Env Sanitization & Dynamic Port Isolation', async () => {
    const repo = makeTempDir('berry-env-port-repo-');
    const outDir = makeTempDir('berry-env-port-out-');
    const portLogA = join(outDir, 'port-a.json');
    const portLogB = join(outDir, 'port-b.json');
    const envDiagA = join(outDir, 'env-diag-a.json');

    writeFiles(repo, {
      'src/service.mjs': [
        'export function formatHealth(port) {',
        '  return `healthy:${port}`;',
        '}',
        '',
      ].join('\n'),
      'tests/env-and-port.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { existsSync, writeFileSync } from 'node:fs';",
        "import { createServer } from 'node:net';",
        "import test from 'node:test';",
        "import { formatHealth } from '../src/service.mjs';",
        '',
        "test('strips LLM/cloud secrets and runtime injection env vars', () => {",
        "  const sensitiveKeys = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'LD_PRELOAD'];",
        '  const leaked = sensitiveKeys.filter((k) => process.env[k] !== undefined);',
        '  if (process.env.BERRY_ENV_DIAG_FILE) {',
        '    writeFileSync(process.env.BERRY_ENV_DIAG_FILE, JSON.stringify({ leaked }), "utf8");',
        '  }',
        '  assert.deepEqual(leaked, [], `Leaked sensitive/injection env vars into oracle child: ${leaked.join(", ")}`);',
        '  assert.equal(process.env.OPENAI_API_KEY, undefined);',
        '  assert.equal(process.env.DEEPSEEK_API_KEY, undefined);',
        '  assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined);',
        '  assert.equal(process.env.NODE_OPTIONS, undefined);',
        '  assert.equal(process.env.LD_PRELOAD, undefined);',
        '});',
        '',
        "test('wires dynamic isolated PORT and NODE_V8_COVERAGE directory', async () => {",
        '  const port = Number(process.env.PORT);',
        '  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, `invalid PORT: ${process.env.PORT}`);',
        '  assert.equal(process.env.BERRY_TEST_PORT, process.env.PORT);',
        '  assert.equal(formatHealth(port), `healthy:${port}`);',
        '  assert.ok(typeof process.env.NODE_V8_COVERAGE === "string" && process.env.NODE_V8_COVERAGE.length > 0);',
        '  assert.ok(existsSync(process.env.NODE_V8_COVERAGE), "NODE_V8_COVERAGE dir must exist");',
        '',
        '  // Prove allocated PORT is actually bindable on 127.0.0.1',
        '  await new Promise((resolvePromise, rejectPromise) => {',
        '    const srv = createServer();',
        '    srv.once("error", rejectPromise);',
        '    srv.listen(port, "127.0.0.1", () => srv.close((err) => (err ? rejectPromise(err) : resolvePromise())));',
        '  });',
        '',
        '  if (process.env.BERRY_PORT_CAPTURE_FILE) {',
        '    writeFileSync(process.env.BERRY_PORT_CAPTURE_FILE, JSON.stringify({',
        '      port,',
        '      v8Dir: process.env.NODE_V8_COVERAGE,',
        '    }), "utf8");',
        '  }',
        '});',
        '',
      ].join('\n'),
    });

    const lockedClosureHashes = computeTestClosureHashes(repo, ['tests/env-and-port.test.mjs']);
    const poisonedEnvBase: NodeJS.ProcessEnv = {
      ...process.env,
      OPENAI_API_KEY: 'sk-openai-must-not-leak',
      DEEPSEEK_API_KEY: 'sk-deepseek-must-not-leak',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      NODE_OPTIONS: '--no-deprecation',
      LD_PRELOAD: '/nonexistent/berry-evil-preload.so',
    };

    const baseInput: InPlaceOracleInput = {
      repoRoot: repo,
      oracleId: 'ora-env-port-isolation',
      kind: 'unit',
      argv: [NODE_BIN, '--test', 'tests/env-and-port.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes,
      candidateTreeDigest: '',
    };

    const [receiptA, receiptB] = await Promise.all([
      runOracleInPlace(baseInput, { env: { ...poisonedEnvBase, BERRY_PORT_CAPTURE_FILE: portLogA, BERRY_ENV_DIAG_FILE: envDiagA } }),
      runOracleInPlace(
        { ...baseInput, oracleId: 'ora-env-port-isolation-b' },
        { env: { ...poisonedEnvBase, BERRY_PORT_CAPTURE_FILE: portLogB } },
      ),
    ]);

    const diagNote = existsSync(envDiagA) ? ` diag=${readFileSync(envDiagA, 'utf8')}` : '';
    expect(receiptA.ok, `Oracle A failed:${diagNote} receipt=${JSON.stringify(receiptA)}`).toBe(true);
    expect(receiptB.ok, `Oracle B failed: ${JSON.stringify(receiptB)}`).toBe(true);
    expect(receiptA.passedCount).toBe(2);
    expect(receiptB.passedCount).toBe(2);
    expect(receiptA.coveredPaths).toContain('src/service.mjs');
    expect(receiptA.v8DiffCoverage).not.toBeNull();
    expect((receiptA.v8DiffCoverage ?? 0) > 0 && (receiptA.v8DiffCoverage ?? 0) <= 1).toBe(true);

    expect(existsSync(portLogA)).toBe(true);
    expect(existsSync(portLogB)).toBe(true);
    const obsA = JSON.parse(readFileSync(portLogA, 'utf8')) as { port: number; v8Dir: string };
    const obsB = JSON.parse(readFileSync(portLogB, 'utf8')) as { port: number; v8Dir: string };
    expect(obsA.port).toBeGreaterThan(0);
    expect(obsB.port).toBeGreaterThan(0);
    expect(obsA.v8Dir).not.toBe(obsB.v8Dir);
  }, Math.round(harnessBudget(30000)));

  it('3. 3-Hop Transitive Test Closure Lock (test -> helperA -> helperB -> data.mjs + vitest.config.mjs) blocks pre-exec with sentinel verification', async () => {
    const repo = makeTempDir('berry-3hop-closure-');
    const sentinelDir = makeTempDir('berry-3hop-sentinel-');
    const sentinelFile = join(sentinelDir, 'executed.sentinel');

    writeFiles(repo, {
      'vitest.config.mjs': [
        'export default {',
        '  test: {',
        "    environment: 'node',",
        '  },',
        '};',
        '',
      ].join('\n'),
      'tests/data.mjs': [
        'export const EXPECTED_ANSWER = 42;',
        '',
      ].join('\n'),
      'tests/helperB.mjs': [
        "import { EXPECTED_ANSWER } from './data.mjs';",
        'export function getHopBValue() {',
        '  return EXPECTED_ANSWER;',
        '}',
        '',
      ].join('\n'),
      'tests/helperA.mjs': [
        "import { getHopBValue } from './helperB.mjs';",
        'export function getHopAValue() {',
        '  return getHopBValue();',
        '}',
        '',
      ].join('\n'),
      'tests/chain.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { writeFileSync } from 'node:fs';",
        "import test from 'node:test';",
        "import { getHopAValue } from './helperA.mjs';",
        `const SENTINEL = ${JSON.stringify(sentinelFile)};`,
        "writeFileSync(SENTINEL, 'TEST_PROCESS_EXECUTED', 'utf8');",
        "test('3-hop transitive chain resolves data.mjs', () => {",
        '  assert.equal(getHopAValue(), 42);',
        '});',
        '',
      ].join('\n'),
    });

    const lockedClosureHashes = computeTestClosureHashes(repo, ['tests/chain.test.mjs']);
    const expectedFrozenFiles = [
      'tests/chain.test.mjs',
      'tests/helperA.mjs',
      'tests/helperB.mjs',
      'tests/data.mjs',
      'vitest.config.mjs',
    ] as const;

    for (const rel of expectedFrozenFiles) {
      expect(lockedClosureHashes[rel], `closure must freeze ${rel}`).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(verifyTestClosureHashes(repo, lockedClosureHashes)).toEqual({
      ok: true,
      tamperedPaths: [],
      shadowPaths: [],
    });

    const oracleInput: InPlaceOracleInput = {
      repoRoot: repo,
      oracleId: 'ora-3hop-chain',
      kind: 'unit',
      argv: [NODE_BIN, '--test', 'tests/chain.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes,
      candidateTreeDigest: '',
    };

    // Baseline clean run succeeds and proves sentinel fires when the test process actually runs
    const baseline = await runOracleInPlace(oracleInput);
    expect(baseline.ok, `Baseline 3-hop oracle failed: ${JSON.stringify(baseline)}`).toBe(true);
    expect(baseline.passedCount).toBe(1);
    expect(existsSync(sentinelFile)).toBe(true);

    // Clear sentinel, then mutate the 3rd-hop leaf tests/data.mjs
    rmSync(sentinelFile, { force: true });
    expect(existsSync(sentinelFile)).toBe(false);

    writeFileSync(
      join(repo, 'tests/data.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(sentinelFile)}, 'TAMPERED_DATA_EXECUTED', 'utf8');`,
        'export const EXPECTED_ANSWER = 999;',
        '',
      ].join('\n'),
      'utf8',
    );

    const checkAfterTamper = verifyTestClosureHashes(repo, lockedClosureHashes);
    expect(checkAfterTamper.ok).toBe(false);
    expect(checkAfterTamper.tamperedPaths).toEqual(['tests/data.mjs']);

    const blocked = await runOracleInPlace(oracleInput);
    expect(blocked.ok).toBe(false);
    expect(blocked.errorCode).toBe('FIREWALL_BLOCKED');
    expect(blocked.exitCode).toBeNull();
    expect(blocked.passedCount).toBe(0);
    expect(blocked.summary).toContain('tests/data.mjs');
    // Sentinel MUST NOT exist: child process was blocked BEFORE spawn
    expect(existsSync(sentinelFile)).toBe(false);
  }, Math.round(harnessBudget(30000)));

  it(`4. ${SELFTEST_LEG_COUNT}-Leg Selftest Anti-Tamper Sabotage Matrix (${SELFTEST_LEG_COUNT}/${SELFTEST_LEG_COUNT} green, zero writes to REPO_ROOT, leg 2 & leg 11 sabotage -> exact RED leg)`, async () => {
    const statusBefore = gitStatusPorcelain(REPO_ROOT);

    // 4a. Baseline 17/17 green
    const clean = await runBerrySelftest();
    expect(clean.total).toBe(SELFTEST_LEG_COUNT);
    expect(clean.legs).toHaveLength(SELFTEST_LEG_COUNT);
    expect(clean.passed).toBe(SELFTEST_LEG_COUNT);
    expect(clean.ok).toBe(true);
    expect(clean.legs.map((l) => l.leg)).toEqual(
      Array.from({ length: SELFTEST_LEG_COUNT }, (_, i) => i + 1),
    );
    for (const leg of clean.legs) {
      expect(leg.ok, `Leg ${leg.leg} (${leg.name}) failed unexpectedly: ${leg.detail}`).toBe(true);
      expect(leg.durationMs).toBeGreaterThanOrEqual(0);
      expect(leg.detail.length).toBeGreaterThan(0);
    }
    expect(gitStatusPorcelain(REPO_ROOT)).toBe(statusBefore);

    // 4b. Sabotage diffGuardFn -> legs 2 & 15 turn RED
    const sabLeg2 = await runBerrySelftest({
      diffGuardFn: () => ({ ok: true, durationMs: 0, findings: [] }),
    });
    expect(sabLeg2.ok).toBe(false);
    expect(sabLeg2.total).toBe(SELFTEST_LEG_COUNT);
    expect(sabLeg2.passed).toBe(SELFTEST_LEG_COUNT - 2);
    expect(sabLeg2.legs.filter((l) => !l.ok).map((l) => l.leg)).toEqual([2, 15]);
    const leg2 = sabLeg2.legs.find((l) => l.leg === 2);
    expect(leg2?.name).toBe('diff_guard_blocks_slop_and_backdoors');
    expect(leg2?.ok).toBe(false);
    expect(gitStatusPorcelain(REPO_ROOT)).toBe(statusBefore);

    // 4c. Sabotage verifyAssessmentHook (rubber-stamp) -> ONLY leg 11 turns RED
    const sabLeg11 = await runBerrySelftest({
      verifyAssessmentHook: (_repoRoot, _reqs, _oracles, report) => ({
        verdict: report.verdict,
        overridden: false,
        blockingGaps: [],
      }),
    });
    expect(sabLeg11.ok).toBe(false);
    expect(sabLeg11.total).toBe(SELFTEST_LEG_COUNT);
    expect(sabLeg11.passed).toBe(SELFTEST_LEG_COUNT - 1);
    expect(sabLeg11.legs.filter((l) => !l.ok).map((l) => l.leg)).toEqual([11]);
    const leg11 = sabLeg11.legs.find((l) => l.leg === 11);
    expect(leg11?.name).toBe('anti_shell_assessment_and_ghost_path');
    expect(leg11?.ok).toBe(false);

    // 4d. Partial sabotage on verifyAssessmentHook (catches empty shell, but misses ghost src/ghost.ts:999) -> STILL leg 11 RED
    const sabLeg11Ghost = await runBerrySelftest({
      verifyAssessmentHook: (_repoRoot, _reqs, _oracles, report) => {
        if (report.requirementAudit.length === 0) {
          return { verdict: 'REMEDIATION_REQUIRED', overridden: true, blockingGaps: ['Empty audit'] };
        }
        return { verdict: report.verdict, overridden: false, blockingGaps: [] };
      },
    });
    expect(sabLeg11Ghost.ok).toBe(false);
    expect(sabLeg11Ghost.passed).toBe(SELFTEST_LEG_COUNT - 1);
    expect(sabLeg11Ghost.legs.filter((l) => !l.ok).map((l) => l.leg)).toEqual([11]);

    // Zero writes to REPO_ROOT across entire baseline + sabotage matrix
    expect(gitStatusPorcelain(REPO_ROOT)).toBe(statusBefore);
  }, Math.round(harnessBudget(60000)));
});
