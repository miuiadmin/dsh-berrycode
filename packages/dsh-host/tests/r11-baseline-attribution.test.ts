import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OracleExecutionReceipt, OracleRecord } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import {
  baselineFailureSignature,
  isBaselineAttributedFailure,
  type ReceiptWithFailedTests,
} from '../src/v2-oracle-baseline.js';
import { seedClosedClarification } from './clarification-fixture.js';

const cleanupPaths: string[] = [];
const cleanupStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) cleanupStates.pop()?.disposeAllStores();
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

const parseBody = (res: DshToolResult): Record<string, unknown> =>
  JSON.parse(res.content as string) as Record<string, unknown>;

function makeExec(name: string, sessionId: string, args: Record<string, unknown>): DshToolExecution {
  return {
    token: `tok-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
    sessionId,
    agent: { id: `agent-${sessionId}`, sessionId },
  };
}

type TestReceipt = OracleExecutionReceipt & ReceiptWithFailedTests;

function makeReceipt(overrides: Partial<TestReceipt> = {}): TestReceipt {
  return {
    oracleId: 'O-REG',
    ok: false,
    exitCode: 1,
    durationMs: 12,
    passedCount: 1,
    failedCount: 1,
    skippedCount: 0,
    coveredPaths: [],
    v8DiffCoverage: null,
    summary: 'Oracle failed (exit=1, passed=1, failed=1)',
    errorCode: 'ORACLE_FAILED',
    failedTestIds: ['tests/test_app.py::test_existing'],
    ...overrides,
  };
}

function makeOracle(receipt: TestReceipt, overrides: Partial<OracleRecord> = {}): OracleRecord {
  return {
    oracleId: 'O-REG',
    reqIds: ['REQ-1'],
    kind: 'unit',
    argv: ['python3', '-m', 'pytest', 'tests/test_app.py'],
    proofStatus: 'failed',
    dirtyEpoch: 0,
    provenEpoch: null,
    lastExitCode: 1,
    baselineFailureSig: baselineFailureSignature('run-1', 'O-REG', receipt),
    ...overrides,
  };
}

describe('R11 Item 1: fail-closed baseline attribution without coverage/ids and error-excerpt sensitivity', () => {
  it('(a) refuses attribution when coveredPaths is empty and closurePaths has zero production files while changedPaths touches production code', () => {
    const receipt = makeReceipt({ coveredPaths: [] });
    const baseInput = {
      config: { baselineAttribution: true },
      runId: 'run-1',
      oracle: makeOracle(receipt),
      unitWave: 1,
      lockedTestPaths: ['tests/test_app.py'],
      closurePaths: ['tests/test_app.py', 'pyproject.toml', 'tests/conftest.py'],
      baseFiles: new Set(['tests/test_app.py', 'pyproject.toml', 'tests/conftest.py', 'src/app.py']),
      receipt,
      failCode: 'ORACLE_FAILED',
      failCat: 'DETERMINISTIC_CODE_DEFECT',
      chainFailed: false,
    };

    // Editing production Python/Go/Rust/config files without coverage proof must NOT be attributed to baseline.
    expect(isBaselineAttributedFailure({ ...baseInput, changedPaths: ['src/app.py'] })).toBe(false);
    expect(isBaselineAttributedFailure({ ...baseInput, changedPaths: ['pkg/calc.go'] })).toBe(false);
    expect(isBaselineAttributedFailure({ ...baseInput, changedPaths: ['pyproject.toml'] })).toBe(false);
    expect(isBaselineAttributedFailure({ ...baseInput, changedPaths: ['data/settings.json'] })).toBe(false);

    // Pure doc/other-test edits cannot regress production code, so disjoint attribution remains allowed.
    expect(isBaselineAttributedFailure({ ...baseInput, changedPaths: ['README.md'] })).toBe(true);
    expect(isBaselineAttributedFailure({ ...baseInput, changedPaths: ['docs/guide.md', 'tests/test_other.py'] })).toBe(true);

    // When closurePaths includes a real non-test production file, disjoint production edits can still be attributed.
    expect(
      isBaselineAttributedFailure({
        ...baseInput,
        closurePaths: ['tests/test_app.py', 'src/f.mjs'],
        changedPaths: ['src/g.mjs'],
      }),
    ).toBe(true);
  });

  it('(b) refuses attribution when failedTestIds is undefined (e.g. unittest-text) or empty/blank', () => {
    const baseBase = {
      config: { baselineAttribution: true },
      runId: 'run-1',
      unitWave: 1,
      lockedTestPaths: ['tests/test_app.py'],
      closurePaths: ['tests/test_app.py', 'src/f.py'],
      baseFiles: new Set(['tests/test_app.py', 'src/f.py', 'src/app.py']),
      changedPaths: ['src/app.py'],
      failCode: 'ORACLE_FAILED',
      failCat: 'DETERMINISTIC_CODE_DEFECT',
      chainFailed: false,
    };

    const unittestReceipt = makeReceipt({ failedTestIds: undefined, coveredPaths: [] });
    expect(
      isBaselineAttributedFailure({
        ...baseBase,
        oracle: makeOracle(unittestReceipt),
        receipt: unittestReceipt,
      }),
    ).toBe(false);

    const unittestWithCov = makeReceipt({ failedTestIds: undefined, coveredPaths: ['src/f.py'] });
    expect(
      isBaselineAttributedFailure({
        ...baseBase,
        oracle: makeOracle(unittestWithCov),
        receipt: unittestWithCov,
      }),
    ).toBe(false);

    const blankIdsReceipt = makeReceipt({ failedTestIds: ['   ', ''], coveredPaths: ['src/f.py'] });
    expect(
      isBaselineAttributedFailure({
        ...baseBase,
        oracle: makeOracle(blankIdsReceipt),
        receipt: blankIdsReceipt,
      }),
    ).toBe(false);
  });

  it('(c) distinguishes different error excerpts/types on the same failing test while normalizing paths, lines, timestamps, durations', () => {
    const assertionSummary =
      'Oracle failed (exit=1, passed=1, failed=1): AssertionError: expected 4 got 6 at /tmp/ws-1/src/f.mjs:12:5 (12.4ms) 2026-12-03T10:00:00.123Z';
    const sameAssertionDifferentRun =
      'Oracle failed (exit=1, passed=1, failed=1): AssertionError: expected 4 got 6 at /tmp/ws-2/src/f.mjs:48:9 (87.9ms) 2026-12-03T11:22:33.999Z';
    const typeErrorSummary =
      'Oracle failed (exit=1, passed=1, failed=1): TypeError: cannot read properties of undefined at /tmp/ws-2/src/f.mjs:48:9 (87.9ms) 2026-12-03T11:22:33.999Z';

    const baseReceipt = makeReceipt({
      coveredPaths: ['src/f.mjs'],
      failedTestIds: ['reg.test.mjs::f doubles'],
      summary: assertionSummary,
    });
    const sameErrReceipt = makeReceipt({
      coveredPaths: ['src/f.mjs'],
      failedTestIds: ['reg.test.mjs::f doubles'],
      summary: sameAssertionDifferentRun,
    });
    const crashReceipt = makeReceipt({
      coveredPaths: ['src/f.mjs'],
      failedTestIds: ['reg.test.mjs::f doubles'],
      summary: typeErrorSummary,
    });

    expect(baselineFailureSignature('run-1', 'O-REG', baseReceipt)).toBe(
      baselineFailureSignature('run-1', 'O-REG', sameErrReceipt),
    );
    expect(baselineFailureSignature('run-1', 'O-REG', baseReceipt)).not.toBe(
      baselineFailureSignature('run-1', 'O-REG', crashReceipt),
    );

    const common = {
      config: { baselineAttribution: true },
      runId: 'run-1',
      oracle: makeOracle(baseReceipt),
      unitWave: 1,
      lockedTestPaths: ['reg.test.mjs'],
      closurePaths: ['src/f.mjs'],
      baseFiles: new Set(['reg.test.mjs', 'src/f.mjs']),
      changedPaths: ['src/g.mjs'],
      failCode: 'ORACLE_FAILED',
      failCat: 'DETERMINISTIC_CODE_DEFECT',
      chainFailed: false,
    };

    expect(isBaselineAttributedFailure({ ...common, receipt: sameErrReceipt })).toBe(true);
    expect(isBaselineAttributedFailure({ ...common, receipt: crashReceipt })).toBe(false);

    // Also checks optional detail / failureDigest excerpt fields when summary itself is generic.
    const baseDetail = makeReceipt({
      coveredPaths: ['src/f.py'],
      failedTestIds: ['tests/test_app.py::test_mul'],
      detail: 'File "src/app.py", line 10, in mul: AssertionError: 6 != 4 (0.002s)',
    });
    const sameDetail = makeReceipt({
      coveredPaths: ['src/f.py'],
      failedTestIds: ['tests/test_app.py::test_mul'],
      detail: 'File "src/app.py", line 25, in mul: AssertionError: 6 != 4 (0.041s)',
    });
    const changedDetail = makeReceipt({
      coveredPaths: ['src/f.py'],
      failedTestIds: ['tests/test_app.py::test_mul'],
      detail: 'File "src/app.py", line 25, in mul: TypeError: unsupported operand type(s) (0.041s)',
    });
    expect(baselineFailureSignature('run-1', 'O-REG', baseDetail)).toBe(
      baselineFailureSignature('run-1', 'O-REG', sameDetail),
    );
    expect(baselineFailureSignature('run-1', 'O-REG', baseDetail)).not.toBe(
      baselineFailureSignature('run-1', 'O-REG', changedDetail),
    );
  });

  it('e2e: python3 -m unittest regression (unittest-text, no failedTestIds/coverage) cannot launder a mutated failure in src/app.py', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'berry-r11-unittest-'));
    cleanupPaths.push(repoRoot);
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, encoding: 'utf8' }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'app.py'), 'def add(a, b):\n    return a - b\n\ndef mul(a, b):\n    return a * b\n');
    writeFileSync(
      join(repoRoot, 'tests', 'test_app.py'),
      [
        'import unittest',
        'from src.app import add, mul',
        'class TestApp(unittest.TestCase):',
        '    def test_add(self):',
        '        self.assertEqual(add(2, 3), 5)',
        '    def test_mul(self):',
        '        self.assertEqual(mul(2, 3), 6)',
        '',
      ].join('\n'),
    );
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const baseSha = git(['rev-parse', 'HEAD']);

    const sessionId = 'sess-py';
    const runId = 'run-py-1';
    const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(repoRoot, store);
    state.latchSessionRun(sessionId, runId, repoRoot, 2);
    store.createRun({
      runId,
      workspaceRoot: repoRoot,
      ownerSessionId: sessionId,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'SCOPING',
      originalObjective: 'Python unittest baseline attribution safety',
      baseCommitSha: baseSha,
    });
    seedClosedClarification(store, runId);
    const defs = createBerryToolDefinitions(service, state, {
      runAnalyzers: false,
      config: { baselineAttribution: true },
    });
    const byName = new Map(defs.map((d) => [d.name, d]));
    const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
      byName.get(tool)!.execute(args, makeExec(tool, sessionId, args));

    const lock = await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Fix add without breaking mul' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [
        {
          oracleId: 'O-PY',
          reqIds: ['REQ-1'],
          kind: 'unit',
          argv: ['python3', '-m', 'unittest', 'tests/test_app.py'],
          lockedTestPaths: ['tests/test_app.py'],
        },
      ],
    });
    expect(lock.isError, String(lock.content)).toBe(false);
    const oracleRow = store.runInShortTx((tx) => tx.listOracles(runId)).find((o) => o.oracleId === 'O-PY')!;
    // R11 also extracts `FAIL:` case IDs from unittest-text; attribution still fails closed on src/app.py mutation below.
    expect(oracleRow.baselineFailureSig).toMatch(/^baseline:[0-9a-f]{64}$/);

    // Unit fixes add() but breaks mul() — failure count stays 1, yet it is a brand-new regression.
    writeFileSync(join(repoRoot, 'src', 'app.py'), 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a - b\n');
    expect((await call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
    const sub = await call('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.py'] });
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_FAILED', failedOracleId: 'O-PY' });
    expect(parseBody(sub).baselineAttributed).toBeUndefined();
  });
});
