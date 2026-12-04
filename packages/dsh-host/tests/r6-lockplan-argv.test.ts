/**
 * V2-R6 red-team probes on behavioural-oracle argv canonicalisation at `lock_plan` (never probed before v2.0.6):
 * inline interpreter / shell forms, globs, command substitution, re-rooting flags, `npx vitest run ../../other`,
 * and cwd-relative path coverage / rewriting.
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

const metaOf = (h: { readonly store: SqliteStateStore; readonly runId: string }) => h.store.getOracleMetaMap(h.runId).get('O-1')!;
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

describe('R6-2 oracle argv canonicalisation', () => {
  const checkRejected = async (o: Record<string, unknown>, re: RegExp, label = '') => {
    const { res } = await lockWith(o);
    expect(res.isError, `${label}: ${String(res.content)}`).toBe(true);
    expect(String(body(res).detail)).toMatch(re);
  };

  it('refuses inline interpreter / shell forms for behavioural oracles', async () => {
    const re = /interpreter|shell|inline/i;
    await checkRejected({ argv: ['node', '-e', "require('node:test')"] }, re, 'node -e');
    await checkRejected({ argv: [process.execPath, '--eval', 'console.log(1)'] }, re, 'node --eval');
    await checkRejected({ argv: ['node', '-p', "require('./tests/a.test.ts')"] }, re, 'node -p');
    await checkRejected({ argv: ['sh', '-c', 'node --test tests/a.test.ts'] }, re, 'sh');
    await checkRejected({ argv: ['bash', '-lc', 'node --test tests/a.test.ts'] }, re, 'bash');
    await checkRejected({ argv: ['/bin/zsh', '-c', 'true'] }, re, 'zsh -c');
    await checkRejected({ argv: ['python3', '-c', 'import sys; sys.exit(0)'] }, re, 'python');
    await checkRejected({ argv: ['perl', '-e', 'exit 0'] }, re, 'perl -e');
    await checkRejected({ argv: ['xargs', 'node', '--test'] }, re, 'xargs');
  });

  it('refuses glob wildcards, command substitution and shell metacharacters in argv', async () => {
    const re = /glob|wildcard|shell|substitution/i;
    await checkRejected({ argv: ['vitest', 'run', 'tests/**/*.test.ts'] }, re, 'glob');
    await checkRejected({ argv: ['vitest', 'run', 'tests/*.test.ts'] }, re, 'star');
    await checkRejected({ argv: ['vitest', 'run', '$(echo tests/a.test.ts)'] }, re, '$()');
    await checkRejected({ argv: ['vitest', 'run', '`echo tests/a.test.ts`'] }, re, 'backtick');
    await checkRejected({ argv: ['vitest', 'run', 'tests/a.test.ts;echo pwned'] }, re, 'semicolon');
    await checkRejected({ argv: ['vitest', 'run', 'tests/a.test.ts|cat'] }, re, 'pipe');
  });

  it('refuses `--root` / `--rootdir` / `--dir` re-rooting flags for behavioural oracles', async () => {
    const re = /root|--dir|re-root/i;
    await checkRejected({ argv: ['vitest', 'run', '--root', '../other', 'tests/a.test.ts'] }, re, '--root');
    await checkRejected({ argv: ['vitest', 'run', '--root=../other', 'tests/a.test.ts'] }, re, '--root=');
    await checkRejected({ argv: ['pytest', '--rootdir=/elsewhere', 'tests/a.test.ts'] }, re, '--rootdir=');
    await checkRejected({ argv: ['vitest', 'run', '--dir', 'src', 'tests/a.test.ts'] }, re, '--dir');
  });

  it('refuses `npx vitest run ../../other` (held: path not covered)', async () => {
    await checkRejected({ argv: ['npx', 'vitest', 'run', '../../other/x.test.ts'] }, /not covered by lockedTestPaths/);
  });

  it('resolves argv paths against `cwd` and rewrites them relative to that cwd', async () => {
    const h = makeHarness();
    h.write('packages/foo/tests/a.test.ts', GOOD_TEST);
    fs.symlinkSync('a.test.ts', path.join(h.workspaceRoot, 'packages', 'foo', 'tests', 'link.test.ts'));
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({ cwd: 'packages/foo', argv: ['vitest', 'run', 'tests/link.test.ts'], lockedTestPaths: ['packages/foo/tests/a.test.ts'] })],
    });
    expect(res.isError, String(res.content)).toBe(false);
    expect(metaOf(h).cwd).toBe('packages/foo');
    const stored = h.store.runInShortTx((tx) => tx.listOracles(h.runId))[0]!;
    expect(stored.argv).toEqual(['vitest', 'run', 'tests/a.test.ts']);
  });

  it('rejects an argv path that exists at the root but not under `cwd`', async () => {
    const h = makeHarness();
    h.write('packages/foo/tests/b.test.ts', GOOD_TEST);
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({ cwd: 'packages/foo', argv: ['vitest', 'run', 'tests/a.test.ts'], lockedTestPaths: ['packages/foo/tests/b.test.ts'] })],
    });
    expect(res.isError).toBe(true);
  });

  it('rejects `--root`-style flags only for behavioural oracles (static oracle untouched)', async () => {
    const h = makeHarness();
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({}), oracle({ oracleId: 'O-S', reqIds: [], kind: 'static', argv: ['node', '--root', '.'] })],
    });
    expect(res.isError, String(res.content)).toBe(false);
    expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId)).map((o) => o.oracleId)).toEqual(['O-1', 'O-S']);
  });
});

