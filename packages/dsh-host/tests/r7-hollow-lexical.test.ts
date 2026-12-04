/**
 * V2-R7 end-to-end pin: the extended lexical hollow-test probe (constant-false comparisons, `while (true) { break; … }`,
 * `.each` empty table / `.skip` / `.todo`, conditional registration) blocks at `lock_plan` and in the shared lock gate
 * (`validateLockPlanTestsWithDiffGuard`, also run by `refine_sketch`) with `HOLLOW_TEST`, while populated `.each`, `if (true)` registration and ordinary tests keep passing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { listBaseCommitFiles } from '../src/bridges/firewall-post-exec.js';
import { validateLockPlanTestsWithDiffGuard } from '../src/v2-tool-gates.js';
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
const HEAD = "import { describe, expect, it } from 'vitest';\n";

function makeHarness() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r7-hollow-'));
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
  const defs = createBerryToolDefinitions(service, state);
  const call = async (args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === 'berry_plan')!.execute(args, { token: `p-${Math.random()}`, name: 'berry_plan', arguments: args, sessionId });
  const write = (rel: string, text: string): void => {
    const abs = path.join(workspaceRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  write('src/prod.ts', 'export const prod = (n: number): number => n * 2;\n');
  write('tests/a.test.ts', GOOD_TEST);
  return { workspaceRoot, store, runId, call, write };
}

const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const reqs = [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }];
const units = [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }];
const oracle = (o: Record<string, unknown>) => ({
  oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts'], ...o,
});

describe('R7-4 hollow-test lexical blind spots at lock_plan / refine_sketch', () => {
  const lockWithTest = async (testText: string) => {
    const h = makeHarness();
    h.write('tests/a.test.ts', testText);
    const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle({})] });
    return { h, res };
  };
  const checkHollow = async (testText: string, label: string) => {
    const { h, res } = await lockWithTest(testText);
    expect(res.isError, `${label}: ${String(res.content)}`).toBe(true);
    expect(body(res).code).toBe('FIREWALL_BLOCKED');
    expect(String(body(res).detail)).toMatch(/HOLLOW_TEST@tests\/a\.test\.ts:\d+ Test "[^"]+" /);
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).toBe('SCOPING');
  };

  it('blocks constant-false comparisons and `while (true) { break; … }` bodies', async () => {
    await checkHollow(`${HEAD}it('num', () => {\n  if (1 === 2) {\n    expect(1).toBe(2);\n  }\n});\n`, '1 === 2');
    await checkHollow(`${HEAD}it('str', () => {\n  if ('a' === 'b') {\n    expect(1).toBe(2);\n  }\n});\n`, "'a' === 'b'");
    await checkHollow(`${HEAD}it('loop', () => {\n  while (true) {\n    break;\n    expect(1).toBe(2);\n  }\n});\n`, 'while true break');
  });

  it('blocks `.each` with an empty table or followed by `.skip` / `.todo`, and conditional registration', async () => {
    await checkHollow(`${HEAD}it.each([])('never', (n) => {\n  expect(n).toBe(1);\n});\n`, 'empty each');
    await checkHollow(`${HEAD}it.each([1, 2]).skip('off', (n) => {\n  expect(n).toBeGreaterThan(0);\n});\n`, 'each skip');
    await checkHollow(`${HEAD}if (process.env.CI) it('ci', () => {\n  expect(1).toBe(1);\n});\n`, 'braceless conditional');
    await checkHollow(`${HEAD}describe('g', () => {\n  if (hasFixture) {\n    it('fx', () => {\n      expect(1).toBe(1);\n    });\n  }\n});\n`, 'nested conditional');
  });

  it('accepts populated `.each` with live assertions, `if (true)` registration and ordinary tests', async () => {
    const { res } = await lockWithTest(
      `${HEAD}describe('g', () => {\n  it.each([1, 2])('adds %i', (n) => {\n    expect(n).toBeGreaterThan(0);\n  });\n  if (true) {\n    it('always', () => {\n      expect(1).toBe(1);\n    });\n  }\n});\n`,
    );
    expect(res.isError, String(res.content)).toBe(false);
  });

  it('the shared lock gate (used by lock_plan and refine_sketch) reports the hollow finding for a new test file', () => {
    const h = makeHarness();
    h.write('tests/b.test.ts', `${HEAD}it('cmp', () => {\n  if (1 === 2) {\n    expect(1).toBe(2);\n  }\n});\n`);
    const baseFiles = listBaseCommitFiles(h.workspaceRoot, '0'.repeat(40));
    const gate = validateLockPlanTestsWithDiffGuard(
      h.workspaceRoot,
      [oracle({ oracleId: 'O-2', argv: ['node', '--test', 'tests/b.test.ts'], lockedTestPaths: ['tests/b.test.ts'] }) as never],
      baseFiles,
    );
    expect(gate).toContain('HOLLOW_TEST@tests/b.test.ts');
    expect(gate).toContain('Test "cmp" only asserts inside dead code');
    const fine = validateLockPlanTestsWithDiffGuard(
      h.workspaceRoot,
      [oracle({ oracleId: 'O-2', argv: ['node', '--test', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts'] }) as never],
      baseFiles,
    );
    expect(fine).toBeNull();
  });
});
