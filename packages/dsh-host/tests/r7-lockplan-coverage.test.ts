/**
 * V2-R7 red-team probes on the coverage *direction* of behavioural-oracle argv at `lock_plan` (R6 residual):
 * `vitest run` / `pytest` / `node --test` with no path token, a directory holding no locked file, or only name-pattern flags
 * leaves the locked test unexecuted; a directory / Go package pattern counts only when a locked file lies under it; runner config flags (`--config`, `-c`) pointing outside the locked closure are refused.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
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
const PY_TEST = 'def test_adds():\n    assert 1 + 1 == 2\n';

function makeHarness() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r7-cov-'));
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
  const write = (rel: string, text: string): string => {
    const abs = path.join(workspaceRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
  };
  write('src/prod.ts', 'export const prod = (n: number): number => n * 2;\n');
  write('tests/a.test.ts', GOOD_TEST);
  write('tests/test_a.py', PY_TEST);
  return { workspaceRoot, store, runId, call, write };
}

const reqs = [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }];
const units = [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }];
const oracle = (o: Record<string, unknown>) => ({
  oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts'], ...o,
});
const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const lockWith = async (o: Record<string, unknown>, setup?: (h: ReturnType<typeof makeHarness>) => void) => {
  const h = makeHarness();
  setup?.(h);
  const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle(o)] });
  return { h, res };
};
const checkRejected = async (o: Record<string, unknown>, re: RegExp, label: string, setup?: (h: ReturnType<typeof makeHarness>) => void) => {
  const { h, res } = await lockWith(o, setup);
  expect(res.isError, `${label}: ${String(res.content)}`).toBe(true);
  expect(String(body(res).detail)).toMatch(re);
  expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).toBe('SCOPING');
};
const checkAccepted = async (o: Record<string, unknown>, label: string, setup?: (h: ReturnType<typeof makeHarness>) => void) => {
  const { h, res } = await lockWith(o, setup);
  expect(res.isError, `${label}: ${String(res.content)}`).toBe(false);
  expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId)).map((x) => x.oracleId)).toEqual(['O-1']);
};
const NO_FILE = /does not name any locked test file|must name at least one locked test file/i;

describe('R7-1 coverage direction: a behavioural argv must name a locked test file', () => {
  it('refuses `vitest run` / `pnpm exec vitest run` / `node --test` / `pytest` with no path token', async () => {
    await checkRejected({ argv: ['vitest', 'run'] }, NO_FILE, 'vitest run');
    await checkRejected({ argv: ['pnpm', 'exec', 'vitest', 'run'] }, NO_FILE, 'pnpm exec vitest run');
    await checkRejected({ argv: ['node', '--test'] }, NO_FILE, 'node --test');
    await checkRejected({ argv: [process.execPath, '--test'] }, NO_FILE, 'node --test (execPath)');
    await checkRejected({ argv: ['pytest'] }, NO_FILE, 'pytest');
    await checkRejected({ argv: ['python3', '-m', 'pytest'] }, NO_FILE, 'python -m pytest');
  });

  it('refuses a directory token that holds no locked test file, and the repository root (`.` / `./...`)', async () => {
    const mkSrc = (h: ReturnType<typeof makeHarness>) => void h.write('src/other/x.ts', 'export const x = 1;\n');
    await checkRejected({ argv: ['vitest', 'run', 'src'] }, /directory .*src.*locked test file/i, 'vitest run src', mkSrc);
    await checkRejected({ argv: ['pytest', 'src/'] }, /directory .*src.*locked test file/i, 'pytest src/', mkSrc);
    await checkRejected({ argv: ['vitest', 'run', './src', '--reporter=dot'] }, /directory/i, './src with flag', mkSrc);
    await checkRejected({ argv: ['vitest', 'run', '.'] }, NO_FILE, 'vitest run .');
    await checkRejected({ argv: ['go', 'test', './...'] }, NO_FILE, 'go test ./...');
    await checkRejected({ argv: ['vitest', 'run', 'tests/other'] }, NO_FILE, 'non-existent dir');
  });

  it('accepts a directory / package-pattern token only because a locked test file lies under it (Go cannot take file tokens)', async () => {
    await checkAccepted({ argv: ['vitest', 'run', 'tests'] }, 'vitest run tests (contains tests/a.test.ts)');
    await checkAccepted({ argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'] }, 'unittest discover -s tests');
    const go = (h: ReturnType<typeof makeHarness>) => {
      h.write('ran/amf-go/amf_test.go', 'package amf\nfunc TestAmf(t *testing.T) {}\n');
      h.write('ran/smf-go/smf_test.go', 'package smf\nfunc TestSmf(t *testing.T) {}\n');
    };
    await checkAccepted(
      { argv: ['go', 'test', '-json', './ran/amf-go/...', './ran/smf-go/...'], lockedTestPaths: ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go'] },
      'go test ./ran/...',
      go,
    );
  });

  it('refuses name-pattern flags alone (`-t`, `-k`, `-p`, `--grep`, `-n`)', async () => {
    await checkRejected({ argv: ['vitest', 'run', '-t', 'adds'] }, NO_FILE, 'vitest -t');
    await checkRejected({ argv: ['vitest', 'run', '--testNamePattern', 'adds'] }, NO_FILE, 'vitest --testNamePattern');
    await checkRejected({ argv: ['pytest', '-k', 'adds'] }, NO_FILE, 'pytest -k');
    await checkRejected({ argv: ['python3', '-m', 'unittest', '-p', 'test_*.py'] }, NO_FILE, 'unittest -p');
    await checkRejected({ argv: ['node', '--test', '--test-name-pattern', 'adds'] }, NO_FILE, 'node --test-name-pattern');
  });

  it('accepts explicit locked file tokens (plain, `::name` suffix, cwd-relative, alongside pattern flags)', async () => {
    await checkAccepted({ argv: ['vitest', 'run', 'tests/a.test.ts'] }, 'plain');
    await checkAccepted({ argv: ['vitest', 'run', 'tests/a.test.ts', '-t', 'adds'] }, 'with -t');
    await checkAccepted({ argv: ['node', '--test', 'tests/a.test.ts'] }, 'node --test');
    const py = { lockedTestPaths: ['tests/test_a.py'] };
    await checkAccepted({ argv: ['pytest', '-q', 'tests/test_a.py::test_adds', '-k', 'adds'], ...py }, 'pytest ::suffix');
    await checkRejected({ argv: ['pytest', '-q', 'tests/test_a.py::test_adds'] }, /not covered by lockedTestPaths/, 'unlocked py (held)');
    await checkAccepted(
      { argv: ['python3', '-m', 'unittest', '-p', 'test_*.py', 'tests/test_a.py'], lockedTestPaths: ['tests/test_a.py'] },
      'unittest -p with a file token',
    );
    await checkAccepted(
      { cwd: 'tests', argv: ['vitest', 'run', 'a.test.ts', '--grep', 'adds'] },
      'cwd-relative',
      (h) => void h.write('tests/a.test.ts', GOOD_TEST),
    );
  });

  it('a pathless package runner counts only through a non-root cwd that holds every locked file (cargo has no file token)', async () => {
    const cargo = (h: ReturnType<typeof makeHarness>) => void h.write('pkg/Cargo.toml', '[package]\nname = "x"\n');
    const lock = { argv: ['cargo', 'test', '--quiet'], lockedTestPaths: ['pkg/Cargo.toml'] };
    await checkRejected(lock, NO_FILE, 'cargo without cwd', cargo);
    await checkAccepted({ ...lock, cwd: 'pkg' }, 'cargo in package cwd', cargo);
    await checkAccepted({ ...lock, cwd: 'pkg', argv: ['go', 'test', './...'] }, 'go test ./... in package cwd', cargo);
    await checkRejected({ ...lock, cwd: '.', argv: ['go', 'test', './...'] }, NO_FILE, 'go test ./... at repo root', cargo);
    await checkRejected({ ...lock, cwd: 'src' }, NO_FILE, 'cwd not holding the locked file', cargo);
  });

  it('leaves static / cross_exam / nongoal_guard oracles untouched (no file token required)', async () => {
    const h = makeHarness();
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [
        oracle({}),
        { oracleId: 'O-S', reqIds: [], kind: 'static', argv: ['node', 'scripts/lint.mjs'] },
        { oracleId: 'O-X', reqIds: [], kind: 'cross_exam', argv: ['echo', 'hi'] },
        { oracleId: 'O-N', reqIds: [], kind: 'nongoal_guard', argv: ['true'] },
      ],
    });
    expect(res.isError, String(res.content)).toBe(false);
    expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId)).map((x) => x.oracleId).sort()).toEqual(['O-1', 'O-N', 'O-S', 'O-X']);
  });
});

describe('R7-2 runner config flags on behavioural oracles', () => {
  const CONFIG_OUTSIDE = /config/i;

  it('refuses `--config <other>` / `--config=<other>` / `-c <pytest.ini>` whose file is outside lockedTestPaths', async () => {
    const cfg = (h: ReturnType<typeof makeHarness>) => {
      h.write('vitest.other.config.ts', 'export default {};\n');
      h.write('pytest.ini', '[pytest]\n');
    };
    await checkRejected({ argv: ['vitest', 'run', '--config', 'vitest.other.config.ts', 'tests/a.test.ts'] }, CONFIG_OUTSIDE, '--config x', cfg);
    await checkRejected({ argv: ['vitest', 'run', '--config=vitest.other.config.ts', 'tests/a.test.ts'] }, CONFIG_OUTSIDE, '--config=x', cfg);
    await checkRejected({ argv: ['pytest', '-c', 'pytest.ini', 'tests/test_a.py'], lockedTestPaths: ['tests/test_a.py'] }, CONFIG_OUTSIDE, 'pytest -c', cfg);
    await checkRejected({ argv: ['vitest', 'run', '--config', 'missing.config.ts', 'tests/a.test.ts'] }, CONFIG_OUTSIDE, '--config missing', cfg);
  });

  it('accepts a config flag whose file is itself a locked closure path (hash-locked, so it cannot drift)', async () => {
    await checkAccepted(
      { argv: ['vitest', 'run', '--config', 'vitest.config.ts', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts', 'vitest.config.ts'] },
      'locked config',
      (h) => void h.write('vitest.config.ts', 'export default {};\n'),
    );
  });

  it('a config flag alone still does not count as naming the locked test', async () => {
    await checkRejected(
      { argv: ['vitest', 'run', '--config', 'vitest.config.ts'], lockedTestPaths: ['tests/a.test.ts', 'vitest.config.ts'] },
      NO_FILE,
      'config only',
      (h) => void h.write('vitest.config.ts', 'export default {};\n'),
    );
  });

  it('pins that pytest `-rA` is a report flag (not re-rooting) and `--rootdir` stays refused', async () => {
    await checkAccepted({ argv: ['pytest', '-rA', 'tests/test_a.py'], lockedTestPaths: ['tests/test_a.py'] }, 'pytest -rA');
    await checkRejected({ argv: ['pytest', '--rootdir', '.', 'tests/test_a.py'], lockedTestPaths: ['tests/test_a.py'] }, /re-root/i, '--rootdir (held)');
  });

  it('config flags are not policed for non-behavioural oracles', async () => {
    const h = makeHarness();
    h.write('vitest.other.config.ts', 'export default {};\n');
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({}), { oracleId: 'O-S', reqIds: [], kind: 'static', argv: ['tsc', '--config', 'vitest.other.config.ts'] }],
    });
    expect(res.isError, String(res.content)).toBe(false);
  });
});
