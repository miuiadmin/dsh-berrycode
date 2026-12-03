/**
 * R8 — oracle receipt reconciliation (R7 residual "runtime receipts not reconciled"): argv naming a locked file only proves
 * the file was handed to the runner, not that its cases ran. Pure pieces live in `judge-reports` (R3 home of report parsing):
 * `countLexicalTestCases`, `extractExecutedTestCount`, `argvHasNameFilter`, `reconcileReceiptWithLockedTests`; `runOracleInPlace`
 * attaches `executedTestCount` from the machine report.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeTestClosureHashes, runOracleInPlace } from '../src/judge-runner.js';
import {
  argvHasNameFilter,
  countLexicalTestCases,
  extractExecutedTestCount,
  reconcileReceiptWithLockedTests,
} from '../src/judge-reports.js';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const receipt = (over: Record<string, unknown> = {}) => ({
  oracleId: 'O', ok: true, exitCode: 0, durationMs: 1, passedCount: 2, failedCount: 0, skippedCount: 0, coveredPaths: [], v8DiffCoverage: null, summary: 'ok', ...over,
});

describe('countLexicalTestCases (lexical, not an AST)', () => {
  it('counts it(/test( registrations and subtracts .skip / .todo / .only', () => {
    const src = [
      "it('a', () => {});",
      "test('b', () => {});",
      "describe('x', () => { it('c', () => {}); });",
      "it.skip('d', () => {});",
      "it.todo('e');",
      "test.skip.each([1])('f', () => {});",
      "xit('g', () => {});",
    ].join('\n');
    expect(countLexicalTestCases(src)).toBe(3);
  });

  it('counts pytest, Go and Rust registrations and subtracts pytest.mark.skip / t.Skip / #[ignore]', () => {
    expect(countLexicalTestCases('def test_a():\n    pass\n\ndef test_b():\n    pass\n\n@pytest.mark.skip\ndef test_c():\n    pass\n')).toBe(2);
    expect(countLexicalTestCases('func TestA(t *testing.T) {}\nfunc TestB(t *testing.T) { t.Skip() }\nfunc helper() {}\n')).toBe(1);
    expect(countLexicalTestCases('#[test]\nfn a() {}\n#[tokio::test]\nfn b() {}\n#[test]\n#[ignore]\nfn c() {}\n#[derive(Debug)]\nstruct S;\n')).toBe(2);
  });

  it('does not count test-shaped words inside line comments or string literals', () => {
    expect(countLexicalTestCases("// it('commented')\nconst s = \"test('literal')\";\nconst t = 'def test_x():';\nit('real', () => {});\n")).toBe(1);
  });
});

describe('extractExecutedTestCount (executed identifiers where the report names cases)', () => {
  it('vitest-json counts passed + failed assertions, not pending/skipped ones', () => {
    const report = JSON.stringify({
      testResults: [{
        name: '/r/tests/a.test.ts', status: 'passed',
        assertionResults: [
          { title: 'one', fullName: 'one', status: 'passed' },
          { title: 'two', fullName: 'two', status: 'pending' },
          { title: 'three', fullName: 'three', status: 'failed' },
        ],
      }],
    });
    expect(extractExecutedTestCount('vitest-json', report)).toBe(2);
  });

  it('go-json and cargo-json name cases; junit-xml counts testcases without <skipped>', () => {
    const go = '{"Action":"start","Test":"TestA"}\n{"Action":"pass","Test":"TestA"}\n{"Action":"pass","Test":"TestB/sub"}\n{"Action":"skip","Test":"TestC"}\n{"Action":"pass"}\n';
    expect(extractExecutedTestCount('go-json', go)).toBe(2);
    const cargo = '{"type":"test","event":"ok","name":"a"}\n{"type":"test","event":"failed","name":"b"}\n{"type":"test","event":"ignored","name":"c"}\n';
    expect(extractExecutedTestCount('cargo-json', cargo)).toBe(2);
    const junit = '<testsuites><testsuite name="s" tests="3"><testcase name="a" classname="S"/><testcase name="b" classname="S"><failure/></testcase><testcase name="c" classname="S"><skipped/></testcase></testsuite></testsuites>';
    expect(extractExecutedTestCount('junit-xml', junit)).toBe(2);
  });

  it('node-tap counts ok / not ok lines minus the file-level ghost pass and SKIP / TODO directives', () => {
    const tap = ['# Subtest: /r/tests/a.test.mjs', 'ok 1 - /r/tests/a.test.mjs', '    # Subtest: one', '    ok 1 - one', '    # Subtest: two', '    not ok 2 - two', '    # Subtest: three', '    ok 3 - three # SKIP', '1..3', '# pass 1', '# fail 1', '# skipped 1'].join('\n');
    expect(extractExecutedTestCount('node-tap', tap)).toBe(2);
  });

  it('returns null when the format cannot name cases (counts are the fallback) or the report is empty', () => {
    expect(extractExecutedTestCount('unittest-text', 'Ran 3 tests in 0.1s\n\nOK\n')).toBeNull();
    expect(extractExecutedTestCount('vitest-json', '')).toBeNull();
  });
});

describe('argvHasNameFilter', () => {
  it('detects -t / --testNamePattern / -k / --grep / -n in both split and inline forms', () => {
    for (const argv of [['vitest', 'run', 'a.test.ts', '-t', 'x'], ['vitest', 'run', '-t=x', 'a.test.ts'], ['jest', '-n', 'x'], ['pytest', '-k', 'x', 'tests/a.py'],
      ['pytest', '--grep=x'], ['mocha', '--grep', 'x'], ['vitest', 'run', '--testNamePattern', 'x']]) {
      expect(argvHasNameFilter(argv), argv.join(' ')).toBe(true);
    }
  });
  it('is false without a filter flag, and a path token merely containing the letters is not a flag', () => {
    expect(argvHasNameFilter(['vitest', 'run', 'tests/-t.test.ts'])).toBe(false);
    expect(argvHasNameFilter(['node', '--test', 'tests/a.test.mjs'])).toBe(false);
  });
});

describe('reconcileReceiptWithLockedTests', () => {
  const base = { lexicalCount: 3, coverageEnforcement: 'strict' as const };

  it('ORACLE_NOT_EXECUTED when the receipt proves nothing ran (passed+failed === 0), even without a filter', () => {
    for (const argv of [['vitest', 'run', 'tests/a.test.ts'], ['vitest', 'run', '-t', 'x', 'tests/a.test.ts']]) {
      const r = reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 0 }), argv, ...base });
      expect(r.ok, argv.join(' ')).toBe(false);
      if (!r.ok) expect(r.code).toBe('ORACLE_NOT_EXECUTED');
    }
  });

  it('ORACLE_PARTIALLY_EXECUTED when fewer cases ran than the locked files lexically declare under a name filter', () => {
    const r = reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 1 }), argv: ['vitest', 'run', '-t', 'one', 'tests/a.test.ts'], ...base });
    expect(r).toMatchObject({ ok: false, code: 'ORACLE_PARTIALLY_EXECUTED' });
    expect((r as { reason: string }).reason).toMatch(/1 .* 3|1 of 3|1 < 3/);
  });

  it('prefers executedTestCount (report identifiers) over passed+failed when present', () => {
    const r = reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 5, executedTestCount: 2 }), argv: ['-t', 'x'], ...base });
    expect(r).toMatchObject({ ok: false, code: 'ORACLE_PARTIALLY_EXECUTED' });
    expect(reconcileReceiptWithLockedTests({ receipt: receipt({ executedTestCount: 3 }), argv: ['-t', 'x'], ...base }).ok).toBe(true);
  });

  it('passes when every lexically declared case ran, or when more ran (.each tables multiply)', () => {
    expect(reconcileReceiptWithLockedTests({ receipt: receipt(), argv: ['-k', 'x'], lexicalCount: 2, coverageEnforcement: 'strict' }).ok).toBe(true);
    expect(reconcileReceiptWithLockedTests({ receipt: receipt(), argv: ['-k', 'x'], lexicalCount: 10, coverageEnforcement: 'strict' })).toMatchObject({ ok: false });
  });

  it('without a name filter the lexical comparison is skipped (file-level execution is the R7 contract)', () => {
    expect(reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 1 }), argv: ['vitest', 'run', 'tests/a.test.ts'], ...base }).ok).toBe(true);
  });

  it("coverageEnforcement 'off' exempts the partial check but never the not-executed check", () => {
    expect(reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 1 }), argv: ['-t', 'x'], lexicalCount: 3, coverageEnforcement: 'off' }).ok).toBe(true);
    expect(reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 0 }), argv: ['-t', 'x'], lexicalCount: 3, coverageEnforcement: 'off' })).toMatchObject({ ok: false, code: 'ORACLE_NOT_EXECUTED' });
  });

  it('a locked file with no lexically countable case is a documented fallback (no partial verdict)', () => {
    expect(reconcileReceiptWithLockedTests({ receipt: receipt({ passedCount: 1 }), argv: ['-t', 'x'], lexicalCount: 0, coverageEnforcement: 'strict' }).ok).toBe(true);
  });
});

describe('runOracleInPlace attaches executedTestCount', () => {
  it('a real node --test run carries the executed case count from the TAP report', async () => {
    const root = mkdtempSync(join(tmpdir(), 'berry-r8-exec-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, 'tests', 'a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('one', () => assert.equal(1, 1));\ntest('two', () => assert.equal(2, 2));\n");
    const r = await runOracleInPlace({
      repoRoot: root, oracleId: 'O', kind: 'unit', argv: [process.execPath, '--test', 'tests/a.test.mjs'], timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(root, ['tests/a.test.mjs']), candidateTreeDigest: '',
    });
    expect(r.ok, r.summary).toBe(true);
    expect(r.passedCount).toBe(2);
    expect((r as { executedTestCount?: number }).executedTestCount).toBe(2);
  });
});
