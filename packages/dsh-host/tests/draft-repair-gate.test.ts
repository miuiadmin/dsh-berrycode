import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateToolPreExecute, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const DRAFT = 'tests/draft.test.ts';
const testSrc = (asserts: readonly string[]) =>
  `import { expect, test } from 'vitest';\ntest('draft', () => {\n${asserts.map((a) => `  ${a}\n`).join('')}});\n`;

function setupDraftRun(redReceiptSha: string | null = null) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-draft-repair-'));
  tempDirs.push(base);
  const repoRoot = fs.realpathSync(base);
  const dshHome = path.join(repoRoot, '..', `${path.basename(repoRoot)}-dsh`);
  const homeDir = path.join(repoRoot, '..', `${path.basename(repoRoot)}-home`);
  tempDirs.push(dshHome, homeDir);
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'src'));
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  const git = (argv: string[]) => execFileSync('git', argv, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(repoRoot, 'tests'));
  fs.writeFileSync(path.join(repoRoot, DRAFT), testSrc(['expect(1 + 1).toBe(2);']));

  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-draft-1';
  const sessionId = 'sess-draft-1';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'EXECUTING', originalObjective: 'draft repair', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'r', revisionIntroduced: 1 }]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'u', reqIds: ['REQ-1'],
    dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'O-DRAFT', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', DRAFT], lockedTestPaths: [DRAFT],
    lockedClosureHashes: { [DRAFT]: 'x' }, redReceiptSha, proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const deps: FirewallBridgeDeps = { state, service, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };
  let n = 0;
  const write = async (content: string) => {
    n += 1;
    const exec = { token: `tok-${n}`, callId: `call-${n}`, name: 'write', arguments: { file_path: DRAFT, content }, sessionId, cwd: repoRoot };
    const decision = await evaluateToolPreExecute(exec, deps);
    if (decision === undefined) fs.writeFileSync(path.join(repoRoot, DRAFT), content);
    return decision;
  };
  const repairEvents = () =>
    store.listEvents(runId).filter((e) => e.kind === 'checkpoint' && JSON.parse(e.payloadJson).action === 'draft_test_repair');
  return { write, repairEvents };
}

describe('V2-R05 bounded monotonic draft-test repair before red', () => {
  it('blocks a weakening repair of a pre-red draft test', async () => {
    const h = setupDraftRun();
    const res = await h.write(testSrc(['expect(1 + 1).toBeDefined();']));
    expect(res?.reason).toContain('R4_DRAFT_REPAIR');
    expect(h.repairEvents()).toHaveLength(0);
  });

  it('allows two strengthening repairs, persists them as checkpoint events, then blocks the third', async () => {
    const h = setupDraftRun();
    expect(await h.write(testSrc(['expect(1 + 1).toBe(2);', 'expect(2 + 2).toBe(4);']))).toBeUndefined();
    expect(await h.write(testSrc(['expect(1 + 1).toBe(2);', 'expect(2 + 2).toBe(4);', 'expect(3 + 3).toBe(6);']))).toBeUndefined();
    expect(h.repairEvents()).toHaveLength(2);
    const third = await h.write(testSrc(['expect(1 + 1).toBe(2);', 'expect(2 + 2).toBe(4);', 'expect(3 + 3).toBe(6);', 'expect(4).toBe(4);']));
    expect(third?.reason).toContain('repair limit (2) exhausted');
  });

  it('hard-freezes the test once red is recorded', async () => {
    const h = setupDraftRun('red:abc');
    const res = await h.write(testSrc(['expect(1 + 1).toBe(2);', 'expect(2 + 2).toBe(4);']));
    expect(res?.reason).toContain('R4_LOCKED_TEST');
  });
});
