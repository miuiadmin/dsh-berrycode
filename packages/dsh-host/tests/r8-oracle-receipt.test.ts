/**
 * R8 — oracle receipt reconciliation at `submit_unit` (R7 residual "runtime receipts not reconciled"). A behavioural oracle
 * whose receipt proves nothing ran fails `ORACLE_NOT_EXECUTED`; under a name filter (`-t` / `--testNamePattern` / `-k` /
 * `--grep` / `-n`) a receipt that executed fewer cases than the locked files lexically declare fails
 * `ORACLE_PARTIALLY_EXECUTED` (unless `coverageEnforcement: 'off'`). The unit is not done and no oracle is marked proven.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OracleExecutionReceipt } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshPluginConfig, DshToolResult } from '../src/dsh-types.js';
import { extractResultText } from '../src/bridges/firewall-helpers.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { cleanupHarness, setupActiveRun } from './r5-harness.js';

afterEach(cleanupHarness);

const TWO_CASES = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\ntest('one', () => assert.equal(add(1, 1), 2));\ntest('two', () => assert.equal(add(2, 2), 4));\n";

const mk = (oracleId: string, executed: number): OracleExecutionReceipt => ({
  oracleId, ok: true, exitCode: 0, durationMs: 1, passedCount: executed, failedCount: 0, skippedCount: 0,
  coveredPaths: [], v8DiffCoverage: 1, summary: `ok ${executed}`,
});

async function setup(opts: { argv: string[]; executed: number; cfg?: DshPluginConfig }) {
  const h = await setupActiveRun();
  fs.writeFileSync(path.join(h.repoRoot, 'tests', 'locked.test.ts'), TWO_CASES);
  fs.writeFileSync(path.join(h.repoRoot, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n');
  h.store.upsertOracles(h.runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: opts.argv, lockedTestPaths: ['tests/locked.test.ts'],
    lockedClosureHashes: {}, proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null,
  }]);
  h.store.updateRunFields(h.runId, { state: 'EXECUTING' });
  h.service.registerVerifier({ id: 'r8-v', verify: async (i) => mk(i.oracleId, opts.executed) });
  const defs = createBerryToolDefinitions(h.service, h.state, { config: opts.cfg });
  const step = (args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === 'berry_step')!.execute(args, { token: `s-${Math.random()}`, name: 'berry_step', arguments: args, sessionId: h.sessionId });
  const text = (r: DshToolResult): string => extractResultText(typeof r.content === 'string' ? [{ type: 'text', text: r.content }] : r.content);
  const unitStatus = (): string | undefined => h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'U-1')?.status;
  const proof = (): string | undefined => h.store.runInShortTx((tx) => tx.listOracles(h.runId)).find((o) => o.oracleId === 'ORA-1')?.proofStatus;
  return { step, text, unitStatus, proof };
}

describe('R8 receipt reconciliation at submit_unit', () => {
  it('PIN: a receipt proving every case ran still closes the unit (2 executed, 2 declared)', async () => {
    const h = await setup({ argv: ['node', '--test', 'tests/locked.test.ts'], executed: 2 });
    const res = await h.step({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] });
    expect(res.isError, h.text(res)).toBe(false);
    expect(h.unitStatus()).toBe('done');
    expect(h.proof()).toBe('proven');
  });

  it('RED: zero executed cases => ORACLE_NOT_EXECUTED, unit open, oracle not proven', async () => {
    const h = await setup({ argv: ['node', '--test', 'tests/locked.test.ts'], executed: 0 });
    const res = await h.step({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] });
    expect(res.isError).toBe(true);
    expect(h.text(res)).toMatch(/ORACLE_NOT_EXECUTED/);
    expect(h.unitStatus()).not.toBe('done');
    expect(h.proof()).not.toBe('proven');
  });

  it('RED: under a name filter, fewer executed than lexically declared cases => ORACLE_PARTIALLY_EXECUTED', async () => {
    const h = await setup({ argv: ['node', '--test', '-n', 'one', 'tests/locked.test.ts'], executed: 1 });
    const res = await h.step({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] });
    expect(res.isError).toBe(true);
    expect(h.text(res)).toMatch(/ORACLE_PARTIALLY_EXECUTED/);
    expect(h.unitStatus()).not.toBe('done');
    expect(h.proof()).not.toBe('proven');
  });

  it('without a name filter the count comparison is skipped (file-level execution is the R7 contract)', async () => {
    const h = await setup({ argv: ['node', '--test', 'tests/locked.test.ts'], executed: 1 });
    const res = await h.step({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] });
    expect(res.isError, h.text(res)).toBe(false);
    expect(h.unitStatus()).toBe('done');
  });

  it("coverageEnforcement 'off' exempts the partial verdict but never ORACLE_NOT_EXECUTED", async () => {
    const off = { coverageEnforcement: 'off' as const };
    const partial = await setup({ argv: ['node', '--test', '-k', 'one', 'tests/locked.test.ts'], executed: 1, cfg: off });
    const okRes = await partial.step({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] });
    expect(okRes.isError, partial.text(okRes)).toBe(false);
    const none = await setup({ argv: ['node', '--test', '-k', 'one', 'tests/locked.test.ts'], executed: 0, cfg: off });
    const bad = await none.step({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] });
    expect(none.text(bad)).toMatch(/ORACLE_NOT_EXECUTED/);
  });

  it('static oracles are not reconciled against test-case counts (unchanged path)', async () => {
    const h = await setupActiveRun();
    h.store.upsertOracles(h.runId, [{
      oracleId: 'ORA-S', reqIds: ['REQ-1'], kind: 'static', argv: [], lockedTestPaths: [], lockedClosureHashes: {},
      proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null,
    }]);
    h.store.upsertOracles(h.runId, [{
      oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/locked.test.ts'], lockedTestPaths: ['tests/locked.test.ts'],
      lockedClosureHashes: {}, proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null,
    }]);
    h.store.updateRunFields(h.runId, { state: 'EXECUTING' });
    fs.writeFileSync(path.join(h.repoRoot, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n');
    h.service.registerVerifier({ id: 'r8-v', verify: async (i) => (i.kind === 'static' ? mk(i.oracleId, 0) : mk(i.oracleId, 2)) });
    const defs = createBerryToolDefinitions(h.service, h.state);
    const res = await defs.find((d) => d.name === 'berry_step')!.execute(
      { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.mjs'] },
      { token: 's', name: 'berry_step', arguments: {}, sessionId: h.sessionId },
    );
    expect(res.isError, String(res.content)).toBe(false);
  });
});
