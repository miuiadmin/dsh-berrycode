/**
 * R7 — `allowedWriteGlobs` self-widening at `lock_plan` / `refine_sketch`.
 *
 * Spec check: `.agents/plans/2026-12-02-architecture-v2-plan.md` V2-R04 requires only a NON-EMPTY write scope for
 * every non-retired `task` (`EMPTY_ALLOWED_WRITE_GLOBS`); `docs/ULTRACODE_SPEC.md` does not constrain lease scope
 * and `docs/ARCHITECTURE.md` R2 describes the lease as the write boundary, never as "minimal". In R7, repo-wide globs
 * were not rejected — they surfaced as a non-blocking `scopeWarning` so the model and the human
 * can see that the lease is effectively repo-wide (minus locked / forbidden / governance paths).
 *
 * R8 (lead's product decision): repo-wide globs are now BLOCKING (`REPO_WIDE_WRITE_SCOPE`) unless config
 * `allowRepoWideLeases: true` — see `r8-repo-wide-lease.test.ts`. This file pins the opt-in path (warning still emitted when
 * the flag is on) and keeps the broad-but-scoped `src/**` case on the default config.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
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

const WIDE_ALLOWED: DshPluginConfig = { allowRepoWideLeases: true };

function makeHarness(config: DshPluginConfig = WIDE_ALLOWED) {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r7-scope-'));
  tempDirs.push(workspaceRoot);
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(workspaceRoot, store);
  const runId = 'run-r7';
  const sessionId = 'sess-r7';
  state.latchSessionRun(sessionId, runId, workspaceRoot, 2);
  store.createRun({
    runId, workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'SCOPING', originalObjective: 'r7', baseCommitSha: '0'.repeat(40),
  });
  seedClosedClarification(store, runId);
  const defs = createBerryToolDefinitions(service, state, { config });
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

// `.` / `./` match no path under globMatches (dead lease, not widening) and are therefore not flagged.
const REPO_WIDE = ['**', '/*', '*', './**'];

describe('R7 lease self-widening — repo-wide allowedWriteGlobs', () => {
  for (const g of REPO_WIDE) {
    it(`[allowRepoWideLeases] lock_plan with allowedWriteGlobs [${JSON.stringify(g)}] locks but reports the scopeWarning`, async () => {
      const h = makeHarness();
      const res = await h.call({ action: 'lock_plan', reqs, units: [task([g])], oracles: [oracle] });
      expect(res.isError, JSON.stringify(body(res))).toBe(false);
      const b = body(res);
      expect(b.scopeWarning).toEqual({
        code: 'REPO_WIDE_WRITE_SCOPE',
        unitIds: ['U-1'],
        globs: [g],
        detail: expect.stringMatching(/repo-wide/i) as string,
      });
      // Semantics unchanged: the lease really is repo-wide at execution time.
      const u = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((x) => x.unitId === 'U-1')!;
      expect(u.allowedWriteGlobs).toEqual([g]);
    });
  }

  it("an empty glob '' is already rejected by the pre-existing EMPTY_ALLOWED_WRITE_GLOBS rule (pinned, not re-defined)", async () => {
    const h = makeHarness();
    const res = await h.call({ action: 'lock_plan', reqs, units: [task([''])], oracles: [oracle] });
    expect(res.isError).toBe(true);
    expect(String(body(res).detail)).toMatch(/EMPTY_ALLOWED_WRITE_GLOBS/);
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId))).toEqual([]);
  });

  it('a specific scope (src/**, a single file) produces no scopeWarning on the default config and the key is absent', async () => {
    for (const globs of [['src/**'], ['src/prod.ts', 'tests/a.test.ts'], ['packages/engines/src/*.ts']]) {
      const h = makeHarness({});
      const res = await h.call({ action: 'lock_plan', reqs, units: [{ ...task(globs), unitId: `U-${globs.length}` }], oracles: [oracle] });
      expect(res.isError, globs.join(',')).toBe(false);
      expect('scopeWarning' in body(res)).toBe(false);
    }
  });

  it('[allowRepoWideLeases] refine_sketch widened to ** reports the same scopeWarning without blocking', async () => {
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
    expect('scopeWarning' in body(lock)).toBe(false);
    h.store.updateRunFields(h.runId, { state: 'SCOPING' });
    const res = await h.call({ action: 'refine_sketch', sliceId: 'S-2', tasks: [{ ...task(['**']), unitId: 'T-2', parentId: 'S-2', reqIds: ['REQ-2'] }], oracles: [] });
    expect(res.isError, String(body(res).detail)).toBe(false);
    expect(body(res).scopeWarning).toMatchObject({ code: 'REPO_WIDE_WRITE_SCOPE', unitIds: ['T-2'], globs: ['**'] });
  });

  it('mixed scope lists only flag the repo-wide entries (specific entries are never listed as widening)', async () => {
    const h = makeHarness();
    const res = await h.call({ action: 'lock_plan', reqs, units: [task(['src/**', '**/README.md', '*'])], oracles: [oracle] });
    expect(res.isError).toBe(false);
    expect(body(res).scopeWarning).toMatchObject({ unitIds: ['U-1'], globs: ['*'] });
  });
});
