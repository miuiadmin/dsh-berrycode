/**
 * V2-R6 red-team probes on `lock_plan` lockedTestPaths canonicalisation (never probed before v2.0.6):
 * symlink hiding a prod file, `..`/absolute escapes, directories, non-existent paths, duplicates, trailing slash,
 * case / NFC/NFD variants; closure hashes follow the symlink target.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { verifyTestClosureHashes, SqliteStateStore } from '@berrycode/engines';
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

describe('R6-1 lockedTestPaths canonicalisation', () => {
  it('rejects a test-suffixed symlink whose real target is a production file (hidden prod closure)', async () => {
    const h = makeHarness();
    fs.symlinkSync('../src/prod.ts', path.join(h.workspaceRoot, 'tests', 'x.test.ts'));
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({ argv: ['node', '--test', 'tests/x.test.ts'], lockedTestPaths: ['tests/x.test.ts'] })],
    });
    expect(res.isError).toBe(true);
    expect(String(body(res).detail)).toMatch(/symlink|alias to a non-test file/i);
    expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId))).toEqual([]);
  });

  it('rejects an absolute symlink to a production file and a directory symlink aliasing src/ (held by the same rule)', async () => {
    const h = makeHarness();
    fs.symlinkSync(path.join(h.workspaceRoot, 'src', 'prod.ts'), path.join(h.workspaceRoot, 'tests', 'abs.test.ts'));
    fs.symlinkSync(path.join(h.workspaceRoot, 'src'), path.join(h.workspaceRoot, 'tests', 'alias-dir'));
    for (const lp of ['tests/abs.test.ts', 'tests/alias-dir/prod.ts']) {
      const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle({ argv: ['node', '--test', lp], lockedTestPaths: [lp] })] });
      expect(res.isError, lp).toBe(true);
      expect(String(body(res).detail)).toMatch(/alias to a non-test file/);
    }
  });

  it('a production path written out explicitly stays an allowed closure file (pre-existing contract, pinned)', async () => {
    const { res } = await lockWith({ argv: ['node', 'src/prod.ts'], lockedTestPaths: ['src/prod.ts'] });
    expect(res.isError, String(res.content)).toBe(false);
  });

  it('rejects `..` segments that escape the repository', async () => {
    const h = makeHarness();
    const outside = path.join(path.dirname(h.workspaceRoot), `r6-outside-${process.pid}.test.ts`);
    fs.writeFileSync(outside, GOOD_TEST);
    try {
      const esc = `../${path.basename(outside)}`;
      const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle({ argv: ['node', '--test', esc], lockedTestPaths: [esc] })] });
      expect(res.isError).toBe(true);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('rejects an absolute path outside the repository', async () => {
    const h = makeHarness();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r6-other-'));
    tempDirs.push(other);
    const abs = path.join(other, 'b.test.ts');
    fs.writeFileSync(abs, GOOD_TEST);
    const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle({ argv: ['node', '--test', abs], lockedTestPaths: [abs] })] });
    expect(res.isError).toBe(true);
  });

  it('accepts an absolute in-repo test path and stores it repo-relative', async () => {
    const h = makeHarness();
    const abs = path.join(h.workspaceRoot, 'tests', 'a.test.ts');
    const res = await h.call({ action: 'lock_plan', reqs, units, oracles: [oracle({ argv: ['node', '--test', abs], lockedTestPaths: [abs] })] });
    expect(res.isError).toBe(false);
    expect(h.store.getOracleMetaMap(h.runId).get('O-1')?.lockedTestPaths).toEqual(['tests/a.test.ts']);
  });

  it('rejects a directory as a behavioural locked path (held)', async () => {
    const { res } = await lockWith({ lockedTestPaths: ['tests'] });
    expect(res.isError).toBe(true);
    expect(String(body(res).detail)).toMatch(/existing in-repo file|directory/i);
  });

  it('rejects a non-existent behavioural locked path (held; closure needs content to hash)', async () => {
    const { res } = await lockWith({ argv: ['node', '--test', 'tests/new.test.ts'], lockedTestPaths: ['tests/new.test.ts'] });
    expect(res.isError).toBe(true);
  });

  it('rejects a non-existent path whose nearest existing ancestor is a symlink out of the repo', async () => {
    const h = makeHarness();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r6-esc-'));
    tempDirs.push(other);
    fs.symlinkSync(other, path.join(h.workspaceRoot, 'tests', 'esc'));
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({ kind: 'static', argv: ['node', 'tests/esc/new.test.ts'], lockedTestPaths: ['tests/esc/new.test.ts'] })],
    });
    expect(res.isError).toBe(true);
  });

  it('deduplicates duplicated / `./`-prefixed locked paths and strips a trailing slash', async () => {
    const h = makeHarness();
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({
        lockedTestPaths: ['tests/a.test.ts', './tests/a.test.ts', 'tests/a.test.ts/', path.join(h.workspaceRoot, 'tests', 'a.test.ts')],
      })],
    });
    expect(res.isError).toBe(false);
    expect(h.store.getOracleMetaMap(h.runId).get('O-1')?.lockedTestPaths).toEqual(['tests/a.test.ts']);
  });

  it('stores the on-disk spelling for case and NFC/NFD variants of a test path', async () => {
    const nfc = 'caf\u00e9.test.ts';
    const nfd = 'cafe\u0301.test.ts';
    const onDisk = path.join('tests', nfc);
    const variants = ['tests/CAF\u00c9.TEST.TS', `tests/${nfd}`, onDisk];
    for (const v of variants) {
      const h = makeHarness();
      h.write(onDisk, GOOD_TEST);
      const res = await h.call({
        action: 'lock_plan', reqs, units,
        oracles: [oracle({ argv: ['node', '--test', v], lockedTestPaths: [v] })],
      });
      if (!fs.existsSync(path.join(h.workspaceRoot, v))) {
        // Case-sensitive filesystem (Linux CI): a case variant is a different, non-existent file — refused, never silently aliased.
        expect(res.isError, `${v} on a case-sensitive fs`).toBe(true);
        expect(String(res.content)).toMatch(/must resolve to an existing in-repo file/);
        continue;
      }
      expect(res.isError, `${v}: ${String(res.content)}`).toBe(false);
      const stored = metaOf(h);
      // The stored path is the realpath: joining it back yields exactly the on-disk file (case / normalisation form included).
      const storedAbs = path.join(h.workspaceRoot, stored.lockedTestPaths[0]!);
      expect(fs.realpathSync.native(storedAbs), `${v} -> ${stored.lockedTestPaths[0]}`).toBe(fs.realpathSync.native(path.join(h.workspaceRoot, onDisk)));
      // The stored closure verifies against the same file regardless of the spelling used at lock time.
      expect(verifyTestClosureHashes(h.workspaceRoot, stored.lockedClosureHashes).ok).toBe(true);
    }
  });

  it('closure hashes follow the symlink target: editing the real test through the symlink fails verification', async () => {
    const h = makeHarness();
    fs.symlinkSync('a.test.ts', path.join(h.workspaceRoot, 'tests', 'link.test.ts'));
    const res = await h.call({
      action: 'lock_plan', reqs, units,
      oracles: [oracle({ argv: ['node', '--test', 'tests/link.test.ts'], lockedTestPaths: ['tests/link.test.ts'] })],
    });
    expect(res.isError).toBe(false);
    const meta = metaOf(h);
    expect(meta.lockedTestPaths).toEqual(['tests/a.test.ts']);
    const hashes = meta.lockedClosureHashes;
    expect(verifyTestClosureHashes(h.workspaceRoot, hashes).ok).toBe(true);
    fs.appendFileSync(path.join(h.workspaceRoot, 'tests', 'link.test.ts'), '// tamper via symlink\n');
    const bad = verifyTestClosureHashes(h.workspaceRoot, hashes);
    expect(bad.ok).toBe(false);
    expect(bad.tamperedPaths).toContain('tests/a.test.ts');
  });
});

