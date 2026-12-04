/**
 * V2-R6 red-team probes on the lexical hollow-test guard that `lock_plan` / `refine_sketch` run over newly locked
 * tests: `.skip` / `.todo` / `xit` / `describe.skip`, assertions that only sit in lexically dead code,
 * never-called helpers, zero-assertion bodies, and the pinned submit-time tautology rule.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runDiffGuard, verifyTestClosureHashes, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshToolResult } from '../src/dsh-types.js';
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

function makeHarness() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r6-canon-'));
  tempDirs.push(workspaceRoot);
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(workspaceRoot, store);
  const runId = 'run-r6';
  const sessionId = 'sess-r6';
  state.latchSessionRun(sessionId, runId, workspaceRoot, 2);
  store.createRun({
    runId, workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'SCOPING', originalObjective: 'r6', baseCommitSha: '0'.repeat(40),
  });
  seedClosedClarification(store, runId);
  const defs = createBerryToolDefinitions(service, state);
  const call = async (args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === 'berry_plan')!.execute(args, { token: `p-${Math.random()}`, name: 'berry_plan', arguments: args, sessionId });
  const write = (rel: string, text: string): string => {
    const abs = path.join(workspaceRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
  };
  write('src/prod.ts', PROD);
  write('tests/a.test.ts', GOOD_TEST);
  return { workspaceRoot, store, runId, call, write };
}

const SKIP_GROUP_TEST = "import { describe, it } from 'vitest';\ndescribe.skip('group', () => {\n  it('x', () => {\n    expect(1).toBe(1);\n  });\n});\n";
const TAUTOLOGY_TEST = "import { expect, it } from 'vitest';\nit('tautology', () => {\n  expect(true).toBe(true);\n});\n";
const asNewFileDiff = (rel: string, text: string): string => {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  return `diff --git a/${rel} b/${rel}\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
};
const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const reqs = [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }];
const units = [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }];
const oracle = (o: Record<string, unknown>) => ({
  oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts'], ...o,
});

const lockWith = async (o: Record<string, unknown>) => {
  const h = makeHarness();
  const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle(o)] });
  return { h, res };
};

describe('R6-4 hollow-test guard on lock_plan', () => {
  const lockWithTest = async (testText: string) => {
    const h = makeHarness();
    h.write('tests/a.test.ts', testText);
    const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle({})] });
    return { h, res };
  };
  const checkBlocked = async (testText: string, rule: string, label: string) => {
    const { h, res } = await lockWithTest(testText);
    expect(res.isError, `${label}: ${String(res.content)}`).toBe(true);
    expect(body(res).code).toBe('FIREWALL_BLOCKED');
    expect(String(body(res).detail)).toContain(`${rule}@tests/a.test.ts`);
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).toBe('SCOPING');
  };

  it('blocks it.skip / test.todo / xit / describe.skip with the same weight as .only', async () => {
    await checkBlocked("import { it } from 'vitest';\nit.skip('skipped', () => {\n  expect(1).toBe(1);\n});\n", 'TEST_SKIP_OR_TAUTOLOGY', 'it.skip');
    await checkBlocked("import { test } from 'vitest';\ntest.todo('later');\n", 'TEST_SKIP_OR_TAUTOLOGY', 'test.todo');
    await checkBlocked("import { it } from 'vitest';\nxit('disabled', () => {\n  expect(1).toBe(1);\n});\n", 'TEST_SKIP_OR_TAUTOLOGY', 'xit');
    await checkBlocked(SKIP_GROUP_TEST, 'TEST_SKIP_OR_TAUTOLOGY', 'describe.skip');
    await checkBlocked("import { test } from 'vitest';\ntest.skip['later']();\n", 'TEST_SKIP_OR_TAUTOLOGY', 'test.skip[]');
  });

  it('a tautological expect(true).toBe(true) is a submit-time TEST_SKIP_OR_TAUTOLOGY finding, not a lock-time block (pinned)', async () => {
    const { res } = await lockWithTest(TAUTOLOGY_TEST);
    expect(res.isError).toBe(false);
    const dg = runDiffGuard({ repoRoot: '.', changedPaths: ['tests/a.test.ts'], diffText: asNewFileDiff('tests/a.test.ts', TAUTOLOGY_TEST) });
    expect(dg.findings.map((f) => f.ruleId)).toContain('TEST_SKIP_OR_TAUTOLOGY');
  });

  it('blocks a test whose only assertions sit in dead code (if (false) / never-called helper)', async () => {
    await checkBlocked(
      "import { expect, it } from 'vitest';\nit('dead', () => {\n  if (false) {\n    expect(1).toBe(2);\n  }\n});\n",
      'HOLLOW_TEST',
      'if (false)',
    );
    await checkBlocked(
      "import { expect, it } from 'vitest';\nfunction never(): void {\n  expect(1).toBe(2);\n}\nit('dead', () => {\n  void never;\n});\n",
      'EMPTY_TEST_BODY',
      'never-called helper (body itself has no assertion)',
    );
  });

  it('blocks a body with zero expect( calls', async () => {
    await checkBlocked("import { it } from 'vitest';\nit('no assertion', () => {\n  void (1 + 1);\n});\n", 'EMPTY_TEST_BODY', 'zero expect');
  });

  it('accepts a real assertion (held)', async () => {
    const { res } = await lockWithTest(GOOD_TEST);
    expect(res.isError).toBe(false);
  });
});
