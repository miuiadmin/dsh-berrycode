import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OracleExecutionReceipt, OracleRecord } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { harnessBudget } from '../../../examples/perf-budget.mjs';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { baselineFailureSignature, isBaselineAttributedFailure } from '../src/v2-oracle-baseline.js';
import { seedClosedClarification } from './clarification-fixture.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');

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

function setupRepoAndLock(
  files: Record<string, string>,
  argv: readonly string[],
  oracleId: string,
) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'berry-r12-e2e-'));
  cleanupPaths.push(repoRoot);
  const git = (args: readonly string[]) => execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(repoRoot, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);

  const sessionId = 'sess-r12';
  const runId = 'run-r12';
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
    originalObjective: 'R12 failureDigest anti-laundering',
    baseCommitSha: baseSha,
  });

  seedClosedClarification(store, runId);
  const defs = createBerryToolDefinitions(service, state, {
    runAnalyzers: false,
    config: { baselineAttribution: true, runBuildBeforeTest: false },
  });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
    byName.get(tool)!.execute(args, makeExec(tool, sessionId, args));

  const lockPromise = call('berry_plan', {
    action: 'lock_plan',
    reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Prevent baseline laundering when failure type mutates' }],
    units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**', 'data/**'] }],
    oracles: [{ oracleId, reqIds: ['REQ-1'], kind: 'unit', argv: [...argv], lockedTestPaths: ['reg.test.mjs'] }],
  });

  return { repoRoot, store, runId, call, lockPromise };
}

describe('R12: E2E baseline attribution uses failureDigest to block error-type laundering', () => {
  it('unit: baselineFailureSignature & isBaselineAttributedFailure distinguish failureDigest on identical summary and failedTestIds', () => {
    const baseReceipt: OracleExecutionReceipt = {
      oracleId: 'O-REG',
      ok: false,
      exitCode: 1,
      durationMs: 10,
      passedCount: 0,
      failedCount: 1,
      skippedCount: 0,
      coveredPaths: ['src/app.mjs'],
      v8DiffCoverage: null,
      summary: 'Oracle failed (exit=1, passed=0, failed=1)',
      errorCode: 'ORACLE_FAILED',
      failedTestIds: ['reg.test.mjs::computes'],
      failureDigest: 'a'.repeat(64),
    };
    const mutatedReceipt: OracleExecutionReceipt = {
      ...baseReceipt,
      failureDigest: 'b'.repeat(64),
    };

    expect(baselineFailureSignature('run-1', 'O-REG', baseReceipt)).not.toBe(
      baselineFailureSignature('run-1', 'O-REG', mutatedReceipt),
    );

    const oracle: OracleRecord = {
      oracleId: 'O-REG',
      reqIds: ['REQ-1'],
      kind: 'unit',
      argv: ['node', '--test', 'reg.test.mjs'],
      proofStatus: 'failed',
      dirtyEpoch: 0,
      provenEpoch: null,
      lastExitCode: 1,
      baselineFailureSig: baselineFailureSignature('run-1', 'O-REG', baseReceipt),
    };
    const common = {
      config: { baselineAttribution: true },
      runId: 'run-1',
      oracle,
      unitWave: 1,
      lockedTestPaths: ['reg.test.mjs'],
      closurePaths: ['reg.test.mjs', 'src/app.mjs'],
      baseFiles: new Set(['reg.test.mjs', 'src/app.mjs', 'data/config.json']),
      changedPaths: ['data/config.json'],
      failCode: 'ORACLE_FAILED',
      failCat: 'DETERMINISTIC_CODE_DEFECT',
      chainFailed: false,
    };

    expect(isBaselineAttributedFailure({ ...common, receipt: baseReceipt })).toBe(true);
    expect(isBaselineAttributedFailure({ ...common, receipt: mutatedReceipt })).toBe(false);
  });

  it(
    'e2e (node --test): lock_plan -> claim_unit -> edit data/config.json -> submit_unit blocks AssertionError->TypeError laundering, allows harmless line shift',
    async () => {
      const h = setupRepoAndLock(
        {
          'data/config.json': JSON.stringify({ mode: 'assertA' }),
          'src/app.mjs': [
            "import { readFileSync } from 'node:fs';",
            'function pathA() {',
            '  return 6;',
            '}',
            '// line shift spacer 1',
            '// line shift spacer 2',
            '// line shift spacer 3',
            'function pathB() {',
            '  return 6;',
            '}',
            'export function compute() {',
            "  const cfg = JSON.parse(readFileSync(new URL('../data/config.json', import.meta.url), 'utf8'));",
            "  if (cfg.mode === 'assertB') return pathB();",
          "  if (cfg.mode === 'typeError') {",
            '    const obj = null;',
            '    return obj.prop;',
            '  }',
            '  return pathA();',
            '}',
            '',
          ].join('\n'),
          'reg.test.mjs': [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            "import { compute } from './src/app.mjs';",
            "test('computes expected value', () => {",
            '  assert.equal(compute(), 4);',
            '});',
            '',
          ].join('\n'),
        },
        ['node', '--test', 'reg.test.mjs'],
        'O-NODE-REG',
      );

      const lockRes = await h.lockPromise;
      expect(lockRes.isError, String(lockRes.content)).toBe(false);

      // 1. Mutate data/config.json so the exact same failing test throws TypeError instead of AssertionError -> NOT attributed!
      expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
      writeFileSync(join(h.repoRoot, 'data/config.json'), JSON.stringify({ mode: 'typeError' }));
      const crashSubmit = await h.call('berry_step', {
        action: 'submit_unit',
        unitId: 'U-1',
        changedPaths: ['data/config.json'],
      });
      expect(parseBody(crashSubmit)).toMatchObject({
        ok: false,
        code: 'ORACLE_FAILED',
        failedOracleId: 'O-NODE-REG',
      });

      // 2. Identical AssertionError from a shifted line path -> IS attributed!
      writeFileSync(join(h.repoRoot, 'data/config.json'), JSON.stringify({ mode: 'assertB' }));
      const shiftSubmit = await h.call('berry_step', {
        action: 'submit_unit',
        unitId: 'U-1',
        changedPaths: ['data/config.json'],
      });
      expect(shiftSubmit.isError, String(shiftSubmit.content)).toBe(false);
      expect(parseBody(shiftSubmit)).toMatchObject({
        unitStatus: 'done',
        baselineAttributed: ['O-NODE-REG'],
      });
    },
    harnessBudget(20_000),
  );

  it(
    'e2e (vitest): lock_plan -> claim_unit -> edit data/config.json -> submit_unit blocks AssertionError->TypeError laundering, allows harmless line shift',
    async () => {
      expect(existsSync(VITEST_BIN)).toBe(true);
      const h = setupRepoAndLock(
        {
          '.gitignore': 'node_modules/\n',
          'package.json': JSON.stringify({ name: 'r12-vitest-e2e', private: true, type: 'module' }),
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
            'function pathA() {',
            '  return 6;',
            '}',
            '// line shift spacer 1',
            '// line shift spacer 2',
            '// line shift spacer 3',
            'function pathB() {',
            '  return 6;',
            '}',
            'export function compute() {',
            "  const cfg = JSON.parse(readFileSync(new URL('../data/config.json', import.meta.url), 'utf8'));",
            "  if (cfg.mode === 'assertB') return pathB();",
            "  if (cfg.mode === 'typeError') {",
            '    const obj = null;',
            '    return obj.prop;',
            '  }',
            '  return pathA();',
            '}',
            '',
          ].join('\n'),
          'reg.test.mjs': [
            "import { compute } from './src/app.mjs';",
            "describe('reg', () => {",
            "  it('computes expected value', () => {",
            '    expect(compute()).toBe(4);',
            '  });',
            '});',
            '',
          ].join('\n'),
        },
        [VITEST_BIN, 'run', 'reg.test.mjs'],
        'O-VITEST-REG',
      );

      const lockRes = await h.lockPromise;
      expect(lockRes.isError, String(lockRes.content)).toBe(false);

      // 1. AssertionError -> TypeError via data/config.json -> must NOT be attributed!
      expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
      writeFileSync(join(h.repoRoot, 'data/config.json'), JSON.stringify({ mode: 'typeError' }));
      const crashSubmit = await h.call('berry_step', {
        action: 'submit_unit',
        unitId: 'U-1',
        changedPaths: ['data/config.json'],
      });
      expect(parseBody(crashSubmit)).toMatchObject({
        ok: false,
        code: 'ORACLE_FAILED',
        failedOracleId: 'O-VITEST-REG',
      });

      // 2. Identical AssertionError from shifted line -> IS attributed!
      writeFileSync(join(h.repoRoot, 'data/config.json'), JSON.stringify({ mode: 'assertB' }));
      const shiftSubmit = await h.call('berry_step', {
        action: 'submit_unit',
        unitId: 'U-1',
        changedPaths: ['data/config.json'],
      });
      expect(shiftSubmit.isError, String(shiftSubmit.content)).toBe(false);
      expect(parseBody(shiftSubmit)).toMatchObject({
        unitStatus: 'done',
        baselineAttributed: ['O-VITEST-REG'],
      });
    },
    harnessBudget(25_000),
  );
});
