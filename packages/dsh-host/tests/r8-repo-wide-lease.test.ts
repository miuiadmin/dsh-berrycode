/**
 * R8 — repo-wide leases become blocking at `lock_plan` / `refine_sketch` (lead's product decision, closing the R7
 * non-blocking `scopeWarning` residual). A unit whose `allowedWriteGlobs` carries a bare repo-wide glob
 * (double-star, slash-star, bare star, dot-slash-double-star, double-star-slash-star) is rejected with
 * `REPO_WIDE_WRITE_SCOPE` unless config `allowRepoWideLeases: true` (new default false). Broad-but-scoped globs
 * (`src/**`) are untouched; fixtures are never "fixed" by enabling the flag.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { DEFAULT_ALLOW_REPO_WIDE_LEASES } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshPluginConfig, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { seedClosedClarification } from './clarification-fixture.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const GOOD_TEST = "import { expect, it } from 'vitest';\nit('adds', () => {\n  expect(1 + 1).toBe(2);\n});\n";
const PROD = 'export const prod = (n: number): number => n * 2;\n';

function makeHarness(config?: DshPluginConfig) {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r8-lease-'));
  tempDirs.push(workspaceRoot);
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(workspaceRoot, store);
  const runId = 'run-r8';
  const sessionId = 'sess-r8';
  state.latchSessionRun(sessionId, runId, workspaceRoot, 2);
  store.createRun({
    runId, workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'SCOPING', originalObjective: 'r8', baseCommitSha: '0'.repeat(40),
  });
  seedClosedClarification(store, runId);
  const hooks = { runAnalyzers: false, ...(config ? { config } : {}) };
  const defs = createBerryToolDefinitions(service, state, hooks);
  const call = async (args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === 'berry_plan')!.execute(args, { token: `p-${Math.random()}`, name: 'berry_plan', arguments: args, sessionId });
  for (const [rel, text] of [['src/prod.ts', PROD], ['tests/a.test.ts', GOOD_TEST]] as const) {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, rel), text);
  }
  return { workspaceRoot, store, runId, call };
}

const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const reqs = [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }];
const oracle = { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts'] };
const task = (allowedWriteGlobs: string[]) => ({ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs });

const REPO_WIDE = ['**', '/*', '*', './**', '**/*', './**/*'];
const SCOPED = ['src/**', 'src/prod.ts', 'packages/engines/src/*.ts', '**/README.md', 'src/*/*.ts'];

describe('R8 repo-wide leases are blocking by default', () => {
  it('the config default is false', () => {
    expect(DEFAULT_ALLOW_REPO_WIDE_LEASES).toBe(false);
  });

  for (const g of REPO_WIDE) {
    it(`lock_plan with allowedWriteGlobs [${JSON.stringify(g)}] is rejected with REPO_WIDE_WRITE_SCOPE and persists nothing`, async () => {
      const h = makeHarness();
      const res = await h.call({ action: 'lock_plan', reqs, units: [task([g])], oracles: [oracle] });
      expect(res.isError, JSON.stringify(body(res))).toBe(true);
      const b = body(res);
      expect(b.ok).toBe(false);
      expect(b.code).toBe('REPO_WIDE_WRITE_SCOPE');
      expect(String(b.detail)).toMatch(/repo-wide/);
      expect(String(b.detail)).toContain('allowRepoWideLeases');
      expect(b.unitIds).toEqual(['U-1']);
      expect(b.globs).toEqual([g]);
      expect('scopeWarning' in b).toBe(false);
      expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId))).toEqual([]);
      expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId))).toEqual([]);
      expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).toBe('SCOPING');
    });
  }

  it('a repo-wide glob next to scoped globs is still rejected (the whole lease is repo-wide)', async () => {
    const h = makeHarness();
    const res = await h.call({ action: 'lock_plan', reqs, units: [task(['src/**', '*'])], oracles: [oracle] });
    expect(res.isError).toBe(true);
    expect(body(res)).toMatchObject({ code: 'REPO_WIDE_WRITE_SCOPE', unitIds: ['U-1'], globs: ['*'] });
  });

  it('a repo-wide unit among scoped units rejects the whole lock_plan and persists none of them', async () => {
    const h = makeHarness();
    const units = [
      { ...task(['src/**']), unitId: 'U-OK' },
      { ...task(['**']), unitId: 'U-WIDE' },
    ];
    const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle] });
    expect(res.isError).toBe(true);
    expect(body(res)).toMatchObject({ code: 'REPO_WIDE_WRITE_SCOPE', unitIds: ['U-WIDE'], globs: ['**'] });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId))).toEqual([]);
  });

  for (const g of SCOPED) {
    it(`lock_plan with scoped glob [${g}] locks and reports no warning (PIN: broad-but-scoped stays non-blocking)`, async () => {
      const h = makeHarness();
      const res = await h.call({ action: 'lock_plan', reqs, units: [task([g])], oracles: [oracle] });
      expect(res.isError, JSON.stringify(body(res))).toBe(false);
      expect('scopeWarning' in body(res)).toBe(false);
      expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).not.toBe('SCOPING');
    });
  }

  it('allowRepoWideLeases: true restores the R7 behaviour: lock succeeds with the non-blocking scopeWarning', async () => {
    const h = makeHarness({ allowRepoWideLeases: true });
    const res = await h.call({ action: 'lock_plan', reqs, units: [task(['**'])], oracles: [oracle] });
    expect(res.isError, String(body(res).detail)).toBe(false);
    expect(body(res).scopeWarning).toEqual({
      code: 'REPO_WIDE_WRITE_SCOPE',
      unitIds: ['U-1'],
      globs: ['**'],
      detail: expect.stringMatching(/repo-wide/i) as string,
    });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((x) => x.unitId === 'U-1')?.allowedWriteGlobs).toEqual(['**']);
  });

  it('allowRepoWideLeases: false is explicit and still rejects', async () => {
    const h = makeHarness({ allowRepoWideLeases: false });
    const res = await h.call({ action: 'lock_plan', reqs, units: [task(['./**'])], oracles: [oracle] });
    expect(res.isError).toBe(true);
    expect(body(res).code).toBe('REPO_WIDE_WRITE_SCOPE');
  });

  it('refine_sketch rejects a repo-wide task with the same code and leaves the sketch refusable', async () => {
    const h = makeHarness();
    const reqs2 = [...reqs, { reqId: 'REQ-2', kind: 'REQ', statement: 'S2' }];
    const units = [
      { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: 'Slice 1', reqIds: ['REQ-1'] },
      { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, title: 'T1', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
      { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: 'Slice 2', reqIds: ['REQ-2'] },
    ];
    const oracles = [{ ...oracle, reqIds: ['REQ-1', 'REQ-2'] }];
    const lock = await h.call({ action: 'lock_plan', reqs: reqs2, units, oracles });
    expect(lock.isError, String(body(lock).detail)).toBe(false);
    h.store.updateRunFields(h.runId, { state: 'SCOPING' });
    const res = await h.call({
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ ...task(['**/*']), unitId: 'T-2', parentId: 'S-2', reqIds: ['REQ-2'] }], oracles: [],
    });
    expect(res.isError).toBe(true);
    expect(body(res)).toMatchObject({ code: 'REPO_WIDE_WRITE_SCOPE', unitIds: ['T-2'], globs: ['**/*'] });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).map((u) => u.unitId).sort()).toEqual(['S-1', 'S-2', 'U-1']);
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-2')?.isSketch).toBe(true);

    // The same refine with a scoped lease still works afterwards (the sketch was not consumed).
    const ok = await h.call({
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ ...task(['src/**']), unitId: 'T-2', parentId: 'S-2', reqIds: ['REQ-2'] }], oracles: [],
    });
    expect(ok.isError, String(body(ok).detail)).toBe(false);
  });

  it('a sketch slice carrying a repo-wide glob is rejected at lock_plan too (it would be refined into tasks verbatim)', async () => {
    const h = makeHarness();
    const units = [
      { ...task(['src/**']), unitId: 'U-1' },
      { unitId: 'S-W', kind: 'slice', seq: 2, isSketch: true, title: 'Wide', reqIds: ['REQ-1'], allowedWriteGlobs: ['**'] },
    ];
    const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle] });
    expect(res.isError).toBe(true);
    expect(body(res)).toMatchObject({ code: 'REPO_WIDE_WRITE_SCOPE', unitIds: ['S-W'], globs: ['**'] });
  });
});
