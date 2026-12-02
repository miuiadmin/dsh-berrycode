import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OracleRecord } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshPluginConfig, DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { baselineFailureSignature, isBaselineAttributedFailure } from '../src/v2-oracle-baseline.js';

const cleanupPaths: string[] = [];
const cleanupStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) cleanupStates.pop()?.disposeAllStores();
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

const parseBody = (res: DshToolResult): Record<string, unknown> => JSON.parse(res.content as string) as Record<string, unknown>;

function makeExec(name: string, sessionId: string, args: Record<string, unknown>): DshToolExecution {
  return { token: `tok-${Math.random().toString(36).slice(2)}`, name, arguments: args, sessionId, agent: { id: `agent-${sessionId}`, sessionId } };
}

/**
 * Baseline repo: `src/f.mjs` has a pre-existing bug (x*3 instead of x*2) and the committed `reg.test.mjs` already fails on
 * it. `reg.test.mjs` also turns every `cases/*.json` into a test, so a unit adding a failing case changes the summary
 * (signature) without touching the oracle's import closure.
 */
const REG_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { existsSync, readdirSync, readFileSync } from 'node:fs';",
  "import { f } from './src/f.mjs';",
  "test('f doubles', () => { assert.equal(f(2), 4); });",
  "const dir = new URL('./cases/', import.meta.url);",
  'for (const name of existsSync(dir) ? readdirSync(dir) : []) {',
  '  test(name, () => { assert.equal(JSON.parse(readFileSync(new URL(name, dir), "utf8")).ok, true); });',
  '}',
  '',
].join('\n');
const NEW_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { g } from './src/g.mjs';\ntest('g', () => { assert.equal(g(), 1); });\n";

function initRepo(): { repoRoot: string; baseSha: string } {
  const repoRoot = mkdtempSync(join(tmpdir(), 'berry-baseline-attr-'));
  cleanupPaths.push(repoRoot);
  const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  writeFileSync(join(repoRoot, 'src', 'f.mjs'), 'export const f = (x) => x * 3;\n');
  writeFileSync(join(repoRoot, 'src', 'g.mjs'), 'export const g = () => 0;\n');
  writeFileSync(join(repoRoot, 'reg.test.mjs'), REG_TEST);
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repoRoot, baseSha: git(['rev-parse', 'HEAD']) };
}

type OracleSpec = { readonly oracleId: string; readonly test: string };

async function lockRun(config: DshPluginConfig, oracle: OracleSpec = { oracleId: 'O-REG', test: 'reg.test.mjs' }) {
  const { repoRoot, baseSha } = initRepo();
  if (oracle.test === 'new.test.mjs') writeFileSync(join(repoRoot, 'new.test.mjs'), NEW_TEST);
  const sessionId = 'sess-main';
  const runId = 'run-1';
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  cleanupStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(repoRoot, store);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'SCOPING', originalObjective: 'Baseline attribution', baseCommitSha: baseSha,
  });
  const defs = createBerryToolDefinitions(service, state, { runAnalyzers: false, config });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
    byName.get(tool)!.execute(args, makeExec(tool, sessionId, args));
  const lock = await call('berry_plan', {
    action: 'lock_plan',
    reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'x' }],
    units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**', 'cases/**'] }],
    oracles: [{ oracleId: oracle.oracleId, reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', oracle.test], lockedTestPaths: [oracle.test] }],
  });
  expect(lock.isError).toBe(false);
  const oracleRow = (): OracleRecord => store.runInShortTx((tx) => tx.listOracles(runId)).find((o) => o.oracleId === oracle.oracleId)!;
  const verificationEvents = () =>
    store.listEvents(runId).filter((e) => e.kind === 'verification').map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
  const submit = async (edits: Record<string, string>) => {
    for (const [rel, body] of Object.entries(edits)) {
      mkdirSync(join(repoRoot, rel, '..'), { recursive: true });
      writeFileSync(join(repoRoot, rel), body);
    }
    expect((await call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
    return call('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: Object.keys(edits) });
  };
  return { oracleRow, verificationEvents, submit };
}

const UNRELATED_EDIT = { 'src/g.mjs': 'export const g = () => 1;\n' };

describe('V2-R10 opt-in baseline attribution', () => {
  it('option off (default): nothing is captured and the pre-existing failure still fails the unit', async () => {
    const h = await lockRun({});
    expect(h.oracleRow().baselineFailureSig ?? null).toBeNull();
    const sub = await h.submit(UNRELATED_EDIT);
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });
    expect(parseBody(sub).baselineAttributed).toBeUndefined();
  });

  it('attributes an existing_regression oracle failing with the identical signature to the baseline', async () => {
    const h = await lockRun({ baselineAttribution: true });
    expect(h.oracleRow().baselineFailureSig).toMatch(/^baseline:[0-9a-f]{64}$/);
    const sub = await h.submit(UNRELATED_EDIT);
    const body = parseBody(sub);
    expect(sub.isError).toBe(false);
    expect(body).toMatchObject({ unitStatus: 'done', baselineAttributed: ['O-REG'] });
    // Not laundered: the oracle stays red for the assessor/closeout and the event records the attribution.
    expect(h.oracleRow().proofStatus).toBe('failed');
    expect(h.verificationEvents()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ oracleId: 'O-REG', ok: false, baselineAttributed: true }),
        expect.objectContaining({ phase: 'rung4_coverage', baselineAttributed: ['O-REG'] }),
      ]),
    );
  });

  it('does not attribute when the failure signature changed (unit added a new failing case)', async () => {
    const h = await lockRun({ baselineAttribution: true });
    expect(h.oracleRow().baselineFailureSig).toMatch(/^baseline:/);
    const sub = await h.submit({ ...UNRELATED_EDIT, 'cases/a.json': '{"ok":false}\n' });
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_FAILED', failedOracleId: 'O-REG' });
  });

  it('does not attribute when the unit changed a path in the oracle closure, even with the same signature', async () => {
    const h = await lockRun({ baselineAttribution: true });
    expect(h.oracleRow().baselineFailureSig).toMatch(/^baseline:/);
    const sub = await h.submit({ 'src/f.mjs': '// touched, still buggy\nexport const f = (x) => x * 3;\n' });
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_FAILED', failedOracleId: 'O-REG' });
  });

  it('never captures a new_behavioral (new TDD test) oracle, so its red is never attributed', async () => {
    const h = await lockRun({ baselineAttribution: true }, { oracleId: 'O-NEW', test: 'new.test.mjs' });
    expect(h.oracleRow().baselineFailureSig ?? null).toBeNull();
    const sub = await h.submit({ 'src/f.mjs': 'export const f = (x) => x * 2;\n' });
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_FAILED', failedOracleId: 'O-NEW' });
  });

  it('isBaselineAttributedFailure refuses when the option is off even if a signature was captured', () => {
    const receipt = {
      oracleId: 'O-REG', ok: false, exitCode: 1, durationMs: 1, passedCount: 0, failedCount: 1, skippedCount: 0,
      coveredPaths: [], v8DiffCoverage: null, summary: 'Oracle failed (exit=1, passed=0, failed=1)', errorCode: 'ORACLE_FAILED' as const,
    };
    const oracle: OracleRecord = {
      oracleId: 'O-REG', reqIds: ['REQ-1'], kind: 'unit', argv: ['node'], proofStatus: 'failed', dirtyEpoch: 0, provenEpoch: null,
      lastExitCode: 1, baselineFailureSig: baselineFailureSignature('run-1', 'O-REG', receipt),
    };
    const base = {
      runId: 'run-1', oracle, unitWave: 1, lockedTestPaths: ['reg.test.mjs'], closurePaths: ['src/f.mjs'],
      baseFiles: new Set(['reg.test.mjs', 'src/f.mjs']), changedPaths: ['src/g.mjs'], receipt,
      failCode: 'ORACLE_FAILED', failCat: 'DETERMINISTIC_CODE_DEFECT', chainFailed: false,
    };
    expect(isBaselineAttributedFailure({ ...base, config: { baselineAttribution: true } })).toBe(true);
    expect(isBaselineAttributedFailure({ ...base, config: {} })).toBe(false);
    expect(isBaselineAttributedFailure({ ...base, config: { baselineAttribution: false } })).toBe(false);
    expect(isBaselineAttributedFailure({ ...base, config: { baselineAttribution: true }, changedPaths: [] })).toBe(false);
  });
});
