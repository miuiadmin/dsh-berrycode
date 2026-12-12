import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveExternalDbPath, SELFTEST_LEG_COUNT, SqliteStateStore } from '@berrycode/engines';
import { executeBerryCommand, parseBerryCommand, registerBerryCommands } from '../src/commands.js';
import type { DshAgent, DshCommandsService, DshContext } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

interface TestEnv {
  readonly root: string;
  readonly repo: string;
  readonly dshHome: string;
  readonly state: BerrycodeRuntimeState;
  readonly service: BerrycodeServiceImpl;
}

const activeEnvs: TestEnv[] = [];

let suiteRoot: string;

beforeAll(() => {
  suiteRoot = mkdtempSync(join(tmpdir(), 'berry-cmd-test-'));
  const repo = join(suiteRoot, 'seed');
  mkdirSync(repo);
  const git = (args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Test']);
  git(['config', 'user.email', 'berry@test.local']);
  writeFileSync(join(repo, 'README.md'), '# test repo\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
});

afterAll(() => {
  if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
});

function createTestEnv(): TestEnv {
  const root = mkdtempSync(join(suiteRoot, 'env-'));
  const repo = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  // Copy .git too: commands can change refs and the index without touching another env.
  cpSync(join(suiteRoot, 'seed'), repo, { recursive: true });
  mkdirSync(dshHome);

  const state = new BerrycodeRuntimeState();
  const service = new BerrycodeServiceImpl(state);
  const env: TestEnv = { root, repo, dshHome, state, service };
  activeEnvs.push(env);
  return env;
}

afterEach(() => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()!;
    env.state.disposeAllStores();
    rmSync(env.root, { recursive: true, force: true });
  }
});

describe('parseBerryCommand', () => {
  it('parses T2, T3 aliases, budget/hours flags, and all subcommands', () => {
    expect(parseBerryCommand('/berry build auth service')).toEqual({
      kind: 'start', tier: 2, objective: 'build auth service', budgetUsd: null, hours: null,
    });
    expect(parseBerryCommand('/ultracode ship v2 --budget 5 --hours 2')).toEqual({
      kind: 'start', tier: 3, objective: 'ship v2', budgetUsd: 5, hours: 2,
    });
    expect(parseBerryCommand('/berry marathon --budget=12.5 --hours=4.5 migrate db')).toEqual({
      kind: 'start', tier: 3, objective: 'migrate db', budgetUsd: 12.5, hours: 4.5,
    });
    expect(parseBerryCommand('/berry ultracode bad --budget -1')).toMatchObject({ kind: 'invalid' });
    expect(parseBerryCommand('/berry resume replan')).toEqual({ kind: 'resume', mode: 'replan' });
    expect(parseBerryCommand('/berry resume')).toEqual({ kind: 'resume', mode: 'exec' });
    expect(parseBerryCommand('/berry export --curia')).toEqual({ kind: 'export', format: 'curia' });
    expect(parseBerryCommand('/berry export --json')).toEqual({ kind: 'export', format: 'json' });
    expect(parseBerryCommand('/berry export')).toEqual({ kind: 'export', format: 'md' });
    expect(parseBerryCommand('/berry ablate on')).toEqual({ kind: 'ablate', mode: 'on' });
    expect(parseBerryCommand('/berry ablate')).toEqual({ kind: 'ablate', mode: 'toggle' });
    expect(parseBerryCommand('/berry rollback HEAD~1')).toEqual({ kind: 'rollback', ref: 'HEAD~1' });
    expect(parseBerryCommand('/berry retire-debt debt-123')).toEqual({ kind: 'retire_debt', noteId: 'debt-123' });
  });
});

describe('executeBerryCommand', () => {
  it('starts T2 run latching 2 tools and T3 ultracode run latching 3 tools with budget/hours and hook', async () => {
    const env1 = createTestEnv();
    const t2 = await executeBerryCommand(
      '/berry refactor payment parser',
      { sessionId: 'sess-t2', workspaceRoot: env1.repo },
      { state: env1.state, service: env1.service, config: { dshHome: env1.dshHome } },
    );
    expect(t2.ok).toBe(true);
    expect(t2.text).toContain('T2');
    expect(t2.text).toContain('SCOPING');
    expect(env1.state.getLatchedTools('sess-t2')).toEqual(['berry_plan', 'berry_step']);
    const store1 = env1.state.stores.get(env1.repo);
    expect(store1).toBeDefined();
    const run1 = store1!.getActiveRun(env1.repo);
    expect(run1?.tier).toBe(2);
    expect(run1?.state).toBe('SCOPING');

    const env2 = createTestEnv();
    const onStartUltracode = vi.fn();
    const t3 = await executeBerryCommand(
      '/ultracode deliver full oauth flow --budget 5 --hours 2',
      { sessionId: 'sess-t3', workspaceRoot: env2.repo },
      { state: env2.state, service: env2.service, config: { dshHome: env2.dshHome }, hooks: { onStartUltracode } },
    );
    expect(t3.ok).toBe(true);
    expect(t3.text).toContain('T3');
    expect(t3.text).toContain('budget=$5');
    expect(t3.text).toContain('hours=2h');
    expect(env2.state.getLatchedTools('sess-t3')).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    const run2 = env2.state.stores.get(env2.repo)!.getActiveRun(env2.repo);
    expect(run2?.tier).toBe(3);
    expect(run2?.maxBudgetUsd).toBe(5);
    expect(run2?.maxHours).toBe(2);
    expect(onStartUltracode).toHaveBeenCalledWith({
      runId: run2!.runId,
      objective: 'deliver full oauth flow',
      sessionId: 'sess-t3',
    });
  });

  it('returns 0-LLM /berry status without creating DB when IDLE, and reports req counts + RAM sentinel status', async () => {
    const env = createTestEnv();
    const idleRes = await executeBerryCommand(
      '/berry status',
      { sessionId: 'sess-s', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(idleRes.ok).toBe(true);
    expect(idleRes.text).toContain('IDLE');
    expect(existsSync(resolveExternalDbPath(join(env.repo, '.git'), env.dshHome).dbPath)).toBe(false);

    await executeBerryCommand(
      '/berry implement cache layer',
      { sessionId: 'sess-s', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    const store = env.state.stores.get(env.repo)!;
    const run = store.getActiveRun(env.repo)!;
    store.upsertRequirements(run.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'LRU cache', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'TTL expiry', revisionIntroduced: 1 },
    ]);
    store.upsertUnits(run.runId, [
      { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'LRU', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' },
    ]);
    store.upsertOracles(run.runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);

    const okStatus = await executeBerryCommand(
      '/berry status',
      { sessionId: 'sess-s', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(okStatus.ok).toBe(true);
    expect(okStatus.text).toContain('reqs=1/2');
    expect(okStatus.text).toContain('sentinel=OK');
    expect(okStatus.text).toContain('staleOracles=0');
    expect(okStatus.text).toContain('pauseReason=none');

    // External tamper triggers RAM sentinel warning in status
    const ext = new DatabaseSync(store.dbPath);
    try { ext.exec(`UPDATE runs SET spent_tokens = 999 WHERE run_id = '${run.runId}';`); } finally { ext.close(); }
    const tamperedStatus = await executeBerryCommand(
      '/berry status',
      { sessionId: 'sess-s', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(tamperedStatus.ok).toBe(true);
    expect(tamperedStatus.text).toContain('sentinel=TAMPERED');
    expect(tamperedStatus.text).toContain('CONTROL_PLANE_TAMPERED');
  });

  it('issues single-use human-exclusive amend token via /berry amend', async () => {
    const env = createTestEnv();
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    await executeBerryCommand('/berry add metrics', { sessionId: 'sess-a', workspaceRoot: env.repo }, deps);
    const runId = env.state.sessionToRun.get('sess-a')!.runId;

    const res = await executeBerryCommand('/berry amend include prometheus histogram', { sessionId: 'sess-a', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(true);
    expect(res.text).toContain("berry_plan(action='amend')");
    expect(env.state.hasHumanAmendToken(runId)).toBe(true);
    expect(env.state.pendingHumanAmendTokens.get(runId)?.note).toBe('include prometheus histogram');
    expect(env.state.consumeHumanAmendToken(runId)).toBe(true);
    expect(env.state.consumeHumanAmendToken(runId)).toBe(false);
  });

  it('transitions pause -> resume -> pause -> abort cleanly, supports resume replan & dead-PID takeover, and cancel from SCOPING', async () => {
    const env = createTestEnv();
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const ctx = { sessionId: 'sess-life', workspaceRoot: env.repo };

    await executeBerryCommand('/berry build cli', ctx, deps);
    const runId = env.state.sessionToRun.get('sess-life')!.runId;
    const store = env.state.stores.get(env.repo)!;

    // pause (SCOPING -> PAUSED)
    const p1 = await executeBerryCommand('/berry pause', ctx, deps);
    expect(p1.ok).toBe(true);
    expect(store.getActiveRun(env.repo)?.state).toBe('PAUSED');
    expect(env.service.getActiveRunSummary('sess-life')?.pauseReason).toBe('HUMAN_PAUSE');

    // W103：停在 SCOPING 的暂停只能回到 SCOPING（不得绕过 plan_locked 守卫进入 EXECUTING）
    const r1 = await executeBerryCommand('/berry resume', ctx, deps);
    expect(r1.ok).toBe(true);
    expect(store.getActiveRun(env.repo)?.state).toBe('SCOPING');
    expect(env.service.getActiveRunSummary('sess-life')?.pauseReason).toBeNull();

    // pause (EXECUTING -> PAUSED)
    const p2 = await executeBerryCommand('/berry pause', ctx, deps);
    expect(p2.ok).toBe(true);
    expect(store.getActiveRun(env.repo)?.state).toBe('PAUSED');

    // W113：PAUSED 上再点暂停是幂等的——桌面端按钮在投影刷新前重复点击会走到这里，
    // 修复前抛「PAUSED 不接受 pause_or_stop」这种看不懂的 FSM 报错。
    const again = await executeBerryCommand('/berry pause', ctx, deps);
    expect(again.ok).toBe(true);
    expect(again.text).toContain('already PAUSED');
    expect(store.getActiveRun(env.repo)?.state).toBe('PAUSED');

    // abort (PAUSED -> IDLE aborted) and clears latch
    const ab = await executeBerryCommand('/berry abort', ctx, deps);
    expect(ab.ok).toBe(true);
    expect(store.getActiveRun(env.repo)).toBeNull();
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.outcome).toBe('aborted');
    expect(env.state.getLatchedTools('sess-life')).toEqual([]);

    // cancel from SCOPING (SCOPING -> IDLE cancelled)
    await executeBerryCommand('/berry second goal', ctx, deps);
    const run2Id = env.state.sessionToRun.get('sess-life')!.runId;
    const cancelRes = await executeBerryCommand('/berry cancel', ctx, deps);
    expect(cancelRes.ok).toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun(run2Id))?.outcome).toBe('cancelled');
    expect(env.state.getLatchedTools('sess-life')).toEqual([]);

    // dead-PID takeover on /berry resume replan from a new session
    const envDead = createTestEnv();
    const deadStore = SqliteStateStore.open({
      gitCommonDir: join(envDead.repo, '.git'),
      dshHome: envDead.dshHome,
      isPidAlive: () => false,
    });
    envDead.state.stores.set(envDead.repo, deadStore);
    deadStore.createRun({
      runId: 'run-dead', workspaceRoot: envDead.repo, ownerSessionId: 'old-sess', ownerPid: 999999,
      leaseMs: 60_000, tier: 2, state: 'PAUSED', originalObjective: 'recover', baseCommitSha: 'a'.repeat(40),
    });
    const taken = await executeBerryCommand(
      '/berry resume replan',
      { sessionId: 'new-sess', workspaceRoot: envDead.repo },
      { state: envDead.state, service: envDead.service, config: { dshHome: envDead.dshHome } },
    );
    expect(taken.ok).toBe(true);
    expect(deadStore.getActiveRun(envDead.repo)?.ownerSessionId).toBe('new-sess');
    expect(deadStore.getActiveRun(envDead.repo)?.state).toBe('SCOPING');
    expect(envDead.state.getLatchedTools('new-sess')).toEqual(['berry_plan', 'berry_step']);
  });

  it('W115: a PAUSED run owned by a LIVE session can still be aborted from another session (pause-stuck escape hatch)', async () => {
    // 桌面端实测死结：暂停失败 → run 停在 PAUSED 且原会话进程仍活着 → 新会话 abort/起 run 全被
    // 「Workspace locked by session X (pid=, run=)」挡住。PAUSED 没有在推进的工作，fencing 不该拦人清理。
    const env = createTestEnv();
    const store = SqliteStateStore.open({ gitCommonDir: join(env.repo, '.git'), dshHome: env.dshHome });
    env.state.stores.set(env.repo, store);
    store.createRun({
      runId: 'run-live-paused', workspaceRoot: env.repo, ownerSessionId: 'live-sess', ownerPid: process.pid,
      leaseMs: 1_800_000, tier: 2, state: 'PAUSED', originalObjective: 'stuck', baseCommitSha: 'd'.repeat(40),
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const res = await executeBerryCommand('/berry abort', { sessionId: 'rescuer-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun('run-live-paused'))?.outcome).toBe('aborted');
    expect(store.getActiveRun(env.repo)).toBeNull();
  });

  it('W114: starting a run from a NEW session auto-supersedes a leftover PAUSED run instead of surfacing "Workspace locked"', async () => {
    // 桌面端实测：上一会话的 run 暂停失败/被 stall 卡在 PAUSED 后，用户开新会话重来只会撞
    // 「Workspace locked by session X (pid=, run=)」——必须能自己往下走。
    const env = createTestEnv();
    const store = SqliteStateStore.open({ gitCommonDir: join(env.repo, '.git'), dshHome: env.dshHome });
    env.state.stores.set(env.repo, store);
    store.createRun({
      runId: 'run-leftover', workspaceRoot: env.repo, ownerSessionId: 'old-sess', ownerPid: 999996,
      leaseMs: 60_000, tier: 2, state: 'PAUSED', originalObjective: 'previous attempt', baseCommitSha: 'c'.repeat(40),
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const res = await executeBerryCommand('/berry 重新开始', { sessionId: 'brand-new-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Started T2 run');
    expect(store.runInShortTx((tx) => tx.getRun('run-leftover'))?.outcome).toBe('aborted');
    expect(store.getActiveRun(env.repo)?.ownerSessionId).toBe('brand-new-sess');
  });

  it('W111: /berry abort and /berry pause recover a PAUSED run whose owner process is dead and lease expired (no workspace deadlock)', async () => {
    // 修复前的死锁：租约过期 + owner 死亡时，run 作用域写入被 fencing 拒绝，连 abort 都写不进去，
    // 工作区只能手工改库解锁（2026-12-02 桌面端实测）。
    const env = createTestEnv();
    const staleStore = SqliteStateStore.open({
      gitCommonDir: join(env.repo, '.git'),
      dshHome: env.dshHome,
      isPidAlive: () => false,
    });
    env.state.stores.set(env.repo, staleStore);
    staleStore.createRun({
      runId: 'run-stale', workspaceRoot: env.repo, ownerSessionId: 'dead-sess', ownerPid: 999998,
      leaseMs: 1, tier: 2, state: 'PAUSED', originalObjective: 'stale', baseCommitSha: 'b'.repeat(40),
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const res = await executeBerryCommand('/berry abort', { sessionId: 'recover-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(true);
    expect(staleStore.getActiveRun(env.repo)).toBeNull();
    expect(staleStore.runInShortTx((tx) => tx.getRun('run-stale'))?.outcome).toBe('aborted');
  });

  it('toggles ablate, runs rollback without moving HEAD, hooks assess/export/review, and runs selftest', async () => {
    const env = createTestEnv();
    const onAssess = vi.fn(async ({ runId }) => `A5 assessed ${runId}`);
    const onExport = vi.fn(async ({ format }) => `exported:${format}`);
    const onReview = vi.fn(async () => 'reviewed:ok');
    const deps = {
      state: env.state, service: env.service, config: { dshHome: env.dshHome },
      hooks: { onAssess, onExport, onReview },
    };
    const ctx = { sessionId: 'sess-misc', workspaceRoot: env.repo };

    // ablate on / off / toggle
    expect(env.state.ablated).toBe(false);
    expect((await executeBerryCommand('/berry ablate on', ctx, deps)).ok).toBe(true);
    expect(env.state.ablated).toBe(true);
    expect((await executeBerryCommand('/berry ablate off', ctx, deps)).ok).toBe(true);
    expect(env.state.ablated).toBe(false);
    expect((await executeBerryCommand('/berry ablate', ctx, deps)).ok).toBe(true);
    expect(env.state.ablated).toBe(true);
    await executeBerryCommand('/berry ablate off', ctx, deps);

    // start run, check assess/review/export hooks and default JSON export
    await executeBerryCommand('/berry add exporter', ctx, deps);
    expect((await executeBerryCommand('/berry assess', ctx, deps)).text).toContain('A5 assessed');
    expect((await executeBerryCommand('/berry review', ctx, deps)).text).toBe('reviewed:ok');
    expect((await executeBerryCommand('/berry export --curia', ctx, deps)).text).toBe('exported:curia');
    const defaultJson = await executeBerryCommand(
      '/berry export --json', ctx, { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(defaultJson.ok).toBe(true);
    expect(JSON.parse(defaultJson.text).run.currentObjective).toBe('add exporter');

    // rollback creates non-destructive crash ref without moving HEAD
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repo, encoding: 'utf8' }).trim();
    writeFileSync(join(env.repo, 'wip.txt'), 'unsaved work\n', 'utf8');
    const rb = await executeBerryCommand('/berry rollback HEAD', ctx, deps);
    expect(rb.ok).toBe(true);
    expect(rb.text).toContain('refs/berrycode/crash/');
    expect(rb.text).toContain('wipFiles=1');
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repo, encoding: 'utf8' }).trim();
    expect(headAfter).toBe(headBefore);

    // selftest (mocked failure + real 17-leg pass)
    const mockFail = await executeBerryCommand('/berry selftest', ctx, {
      state: env.state, service: env.service,
      hooks: {
        runSelftest: async () => ({
          ok: false, passed: SELFTEST_LEG_COUNT - 1, total: SELFTEST_LEG_COUNT, durationMs: 5,
          legs: [{ leg: 6, name: 'sqlite_ram_sentinel', ok: false, durationMs: 1, detail: 'tamper missed' }],
        }),
      },
    });
    expect(mockFail.ok).toBe(false);
    expect(mockFail.text).toContain(`FAIL (${SELFTEST_LEG_COUNT - 1}/${SELFTEST_LEG_COUNT})`);
    expect(mockFail.text).toContain('#6 sqlite_ram_sentinel');

    const realSelftest = await executeBerryCommand('/berry selftest', ctx, { state: env.state, service: env.service });
    expect(realSelftest.ok).toBe(true);
    expect(realSelftest.text).toContain(`PASS (${SELFTEST_LEG_COUNT}/${SELFTEST_LEG_COUNT})`);
  }, 20_000);

  it('AUD2-08/AUD2-14/AUD2-07: exports completed runs, reports cold SQLite coverage + debt in status, and restores rollback ref without moving HEAD', async () => {
    const env = createTestEnv();
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    await executeBerryCommand('/berry ship billing', { sessionId: 'sess-cov', workspaceRoot: env.repo }, deps);
    const store = env.state.stores.get(env.repo)!;
    const run = store.getActiveRun(env.repo)!;
    store.upsertRequirements(run.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Invoice calc', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'Tax calc', revisionIntroduced: 1 },
    ]);
    store.upsertUnits(run.runId, [
      { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Inv', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: '111' },
      { unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Tax', reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
    ]);
    store.upsertOracles(run.runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
      { oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest'], proofStatus: 'stale_by_ripple', dirtyEpoch: 1, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.upsertLedgerNote(env.repo, { noteId: 'debt-1', kind: 'debt', scopePath: 'src/a.ts', title: 'd1', summary: 'fix later', status: 'active' });
    store.upsertLedgerNote(env.repo, { noteId: 'debt-2', kind: 'debt', scopePath: 'src/b.ts', title: 'd2', summary: 'upgrade soon', status: 'upgrade_due' });
    store.upsertLedgerNote(env.repo, { noteId: 'debt-3', kind: 'debt', scopePath: 'src/c.ts', title: 'd3', summary: 'done', status: 'retired' });

    // Cold restart status (unlatched session -> summary is null, reads SQLite directly)
    const coldStatus = await executeBerryCommand('/berry status', { sessionId: 'sess-cold', workspaceRoot: env.repo }, deps);
    expect(coldStatus.ok).toBe(true);
    expect(coldStatus.text).toContain('reqs=1/2');
    expect(coldStatus.text).toContain('staleOracles=1');
    expect(coldStatus.text).toContain('debt=2');

    // AUD2-08: complete run (IDLE/completed) and clear latch -> /berry export still succeeds
    store.runInShortTx((tx) => tx.updateRunState(run.runId, 'IDLE', 'completed'));
    env.state.clearSessionRun('sess-cov');
    expect(store.getActiveRun(env.repo)).toBeNull();
    const expJson = await executeBerryCommand('/berry export --json', { sessionId: 'sess-cold', workspaceRoot: env.repo }, deps);
    expect(expJson.ok).toBe(true);
    expect(JSON.parse(expJson.text).run).toMatchObject({ runId: run.runId, state: 'IDLE', outcome: 'completed' });
    const onExport = vi.fn(async ({ runId, format }) => `${runId}:${format}`);
    const expHook = await executeBerryCommand('/berry export --curia', { sessionId: 'sess-cold', workspaceRoot: env.repo }, { ...deps, hooks: { onExport } });
    expect(expHook.ok).toBe(true);
    expect(expHook.text).toBe(`${run.runId}:curia`);

    // AUD2-07: invalid/flag rollback ref fails; valid ref restores tracked content without moving HEAD
    expect((await executeBerryCommand('/berry rollback nonexistent-ref', { sessionId: 'sess-cold', workspaceRoot: env.repo }, deps)).code).toBe('GUARD_BLOCKED');
    expect((await executeBerryCommand('/berry rollback --all', { sessionId: 'sess-cold', workspaceRoot: env.repo }, deps)).code).toBe('GUARD_BLOCKED');
    writeFileSync(join(env.repo, 'README.md'), '# v2 content\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: env.repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'v2'], { cwd: env.repo, stdio: 'pipe' });
    const headV2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repo, encoding: 'utf8' }).trim();
    writeFileSync(join(env.repo, 'wip-keep.txt'), 'keep me\n', 'utf8');
    const rbPrev = await executeBerryCommand('/berry rollback HEAD~1', { sessionId: 'sess-cold', workspaceRoot: env.repo }, deps);
    expect(rbPrev.ok).toBe(true);
    expect(rbPrev.text).toContain('targetRef=HEAD~1');
    expect(rbPrev.text).toContain('restoredSha=');
    expect(readFileSync(join(env.repo, 'README.md'), 'utf8')).toBe('# test repo\n');
    expect(readFileSync(join(env.repo, 'wip-keep.txt'), 'utf8')).toBe('keep me\n');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repo, encoding: 'utf8' }).trim()).toBe(headV2);
  });

  it('DC-07: settles crashed SCOPING/EXECUTING/VERIFYING runs before resume, latches only on success, and surfaces onResume summary', async () => {
    // 1. Crashed EXECUTING (dead PID) -> settles to PAUSED then transitions to EXECUTING + surfaces onResume string
    const envCrash = createTestEnv();
    const storeCrash = SqliteStateStore.open({ gitCommonDir: join(envCrash.repo, '.git'), dshHome: envCrash.dshHome, isPidAlive: () => false });
    envCrash.state.stores.set(envCrash.repo, storeCrash);
    storeCrash.createRun({
      runId: 'run-crashed-exec', workspaceRoot: envCrash.repo, ownerSessionId: 'old-sess', ownerPid: 999999,
      leaseMs: 60_000, tier: 3, state: 'EXECUTING', originalObjective: 'crash recovery', baseCommitSha: 'b'.repeat(40),
    });
    const onResume = vi.fn(async () => 'RecoveryBriefing: crashRef=none | A4=PASS');
    const resumed = await executeBerryCommand(
      '/berry resume',
      { sessionId: 'new-sess', workspaceRoot: envCrash.repo },
      { state: envCrash.state, service: envCrash.service, config: { dshHome: envCrash.dshHome }, hooks: { onResume } },
    );
    expect(resumed.ok).toBe(true);
    expect(resumed.text).toContain('EXECUTING -> PAUSED -> EXECUTING');
    expect(resumed.text).toContain('RecoveryBriefing: crashRef=none | A4=PASS');
    expect(storeCrash.getActiveRun(envCrash.repo)?.state).toBe('EXECUTING');
    expect(envCrash.state.getLatchedTools('new-sess')).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    const events = storeCrash.listEvents('run-crashed-exec').map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
    expect(events.some((e) => e.from === 'EXECUTING' && e.to === 'PAUSED' && e.recovery === 'RECOVERY')).toBe(true);
    expect(events.some((e) => e.from === 'PAUSED' && e.to === 'EXECUTING' && e.event === 'resume_exec')).toBe(true);

    // 2. Crashed VERIFYING (expired lease, same session) -> resume replan -> SCOPING
    const envVer = createTestEnv();
    const storeVer = SqliteStateStore.open({ gitCommonDir: join(envVer.repo, '.git'), dshHome: envVer.dshHome });
    envVer.state.stores.set(envVer.repo, storeVer);
    storeVer.createRun({
      runId: 'run-exp-ver', workspaceRoot: envVer.repo, ownerSessionId: 'same-sess', ownerPid: process.pid,
      leaseMs: -1000, tier: 2, state: 'VERIFYING', originalObjective: 'verifying crash', baseCommitSha: 'c'.repeat(40),
    });
    const resVer = await executeBerryCommand(
      '/berry resume replan',
      { sessionId: 'same-sess', workspaceRoot: envVer.repo },
      { state: envVer.state, service: envVer.service, config: { dshHome: envVer.dshHome } },
    );
    expect(resVer.ok).toBe(true);
    expect(storeVer.getActiveRun(envVer.repo)?.state).toBe('SCOPING');

    // 3. Non-crashed live EXECUTING run (same session, alive PID, valid lease) -> INVALID_TRANSITION and does NOT latch
    const envLive = createTestEnv();
    const storeLive = SqliteStateStore.open({ gitCommonDir: join(envLive.repo, '.git'), dshHome: envLive.dshHome });
    envLive.state.stores.set(envLive.repo, storeLive);
    storeLive.createRun({
      runId: 'run-live', workspaceRoot: envLive.repo, ownerSessionId: 'live-sess', ownerPid: process.pid,
      leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'still alive', baseCommitSha: 'd'.repeat(40),
    });
    const liveRes = await executeBerryCommand(
      '/berry resume',
      { sessionId: 'live-sess', workspaceRoot: envLive.repo },
      { state: envLive.state, service: envLive.service, config: { dshHome: envLive.dshHome } },
    );
    expect(liveRes.ok).toBe(false);
    expect(liveRes.code).toBe('INVALID_TRANSITION');
    expect(envLive.state.sessionToRun.has('live-sess')).toBe(false);
  });
});

describe('registerBerryCommands', () => {
  it('registers /berry, /ultracode and /superctx when commands service exists and skips gracefully when absent', async () => {
    const env = createTestEnv();
    const registered = new Map<string, Parameters<DshCommandsService['register']>[0]>();
    const unregisterSpy = vi.fn();
    const commandsService: DshCommandsService = {
      register: (def) => {
        registered.set(def.name, def);
        return () => { registered.delete(def.name); unregisterSpy(def.name); };
      },
    };
    const ctxWithCmds = {
      get: (name: string) => (name === 'commands' ? commandsService : undefined),
      inject: (_deps: readonly string[], cb: (c: DshContext) => void) => { cb(ctxWithCmds); },
    } as unknown as DshContext;

    const dispose = registerBerryCommands(ctxWithCmds, env.service, env.state, { dshHome: env.dshHome });
    expect([...registered.keys()].sort()).toEqual(['berry', 'superctx', 'ultracode']);

    const reply = vi.fn();
    const out = await registered.get('ultracode')!.execute(
      { sessionId: 'sess-reg', workspaceRoot: env.repo, reply },
      'build sdk --budget 8 --hours 3',
    );
    expect(out).toContain('T3');
    expect(reply).toHaveBeenCalledWith(out);
    expect(env.state.getLatchedTools('sess-reg')).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    dispose();
    expect(registered.size).toBe(0);
    expect(unregisterSpy).toHaveBeenCalledTimes(3);

    // Graceful skip when commands service is absent
    const ctxWithoutCmds = {
      get: () => undefined,
      inject: (_deps: readonly string[], cb: (c: DshContext) => void) => { cb(ctxWithoutCmds); },
    } as unknown as DshContext;
    const noopDispose = registerBerryCommands(ctxWithoutCmds, env.service, env.state);
    expect(() => noopDispose()).not.toThrow();
  });

  it('AUD2-04: forwards agent from execute & handler into onStartUltracode, onAssess, onReview, onResume, and onAbort', async () => {
    const env = createTestEnv();
    const registered = new Map<string, Parameters<DshCommandsService['register']>[0]>();
    const commandsService: DshCommandsService = {
      register: (def) => { registered.set(def.name, def); return () => { registered.delete(def.name); }; },
    };
    const ctx = {
      get: (name: string) => (name === 'commands' ? commandsService : undefined),
      inject: (_deps: readonly string[], cb: (c: DshContext) => void) => { cb(ctx); },
    } as unknown as DshContext;
    const hooks = {
      onStartUltracode: vi.fn(),
      onAssess: vi.fn(async () => 'assessed'),
      onReview: vi.fn(async () => 'reviewed'),
      onResume: vi.fn(async () => 'resumed-briefing'),
      onCancel: vi.fn(),
      onAbort: vi.fn(),
    };
    registerBerryCommands(ctx, env.service, env.state, { dshHome: env.dshHome }, hooks);
    const agent: DshAgent = { id: 'ag-1', sessionId: 'sess-ag', workspaceRoot: env.repo };
    const berry = registered.get('berry')!;
    const ultra = registered.get('ultracode')!;

    await ultra.execute({ agent }, 'ship agent forwarding');
    expect(hooks.onStartUltracode).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ag', agent }));
    await berry.handler!({ agent, input: 'assess' });
    expect(hooks.onAssess).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ag', agent }));
    await berry.execute({ agent }, 'review');
    expect(hooks.onReview).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ag', agent }));
    await berry.execute({ agent }, 'pause');
    await berry.handler!({ agent, args: 'resume' });
    expect(hooks.onResume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ag', agent }));
    await berry.execute({ agent }, 'pause');
    await berry.handler!({ agent, input: 'abort' });
    expect(hooks.onAbort).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ag', agent }));
    await ultra.execute({ agent }, 'ship cancel hook forwarding');
    await berry.handler!({ agent, input: 'cancel' });
    expect(hooks.onCancel).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-ag', agent }));
  });

  it('W10-02: /berry retire-debt <noteId> validates note existence and issues a single-use human debt-retire token', async () => {
    const env = createTestEnv();
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const ctx = { sessionId: 'sess-debt', workspaceRoot: env.repo };
    expect((await executeBerryCommand('/ultracode manage debt', ctx, deps)).ok).toBe(true);
    const binding = env.state.sessionToRun.get('sess-debt')!;
    const store = env.state.stores.get(env.repo)!;
    expect((await executeBerryCommand('/berry retire-debt', ctx, deps)).ok).toBe(false);
    expect((await executeBerryCommand('/berry retire-debt debt-missing', ctx, deps)).ok).toBe(false);
    store.upsertLedgerNote(env.repo, { noteId: 'flake-cmd1', kind: 'debt', scopePath: 'src/a.ts', title: 'Flake', summary: 'Isolated', ceiling: '3', dueAt: null, maxFileLoc: null, upgradePlan: 'Fix', status: 'active' });
    const issued = await executeBerryCommand('/berry retire-debt flake-cmd1', ctx, deps);
    expect(issued.ok).toBe(true);
    expect(env.state.consumeHumanDebtRetireToken(binding.runId, 'flake-cmd1')).toBe(true);
    expect(env.state.consumeHumanDebtRetireToken(binding.runId, 'flake-cmd1')).toBe(false);
  });
});
