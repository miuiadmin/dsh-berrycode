import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PENDING_GIT_HEAD_RESTORE_ACTION,
  PENDING_GIT_UNDO_ACTION,
  PENDING_GIT_UNDO_EVENT,
  PENDING_GIT_UNDO_RESOLVED_ACTION,
  SqliteStateStore,
} from '@berrycode/engines';
import { executeBerryCommand } from '../src/commands.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions, type ToolHostHooks } from '../src/tools.js';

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
  suiteRoot = mkdtempSync(join(tmpdir(), 'berry-r9-test-'));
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

afterEach(() => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()!;
    env.state.disposeAllStores();
    rmSync(env.root, { recursive: true, force: true });
  }
});

function createEnv(): TestEnv {
  const root = mkdtempSync(join(suiteRoot, 'env-'));
  const repo = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  cpSync(join(suiteRoot, 'seed'), repo, { recursive: true });
  mkdirSync(dshHome);
  const state = new BerrycodeRuntimeState();
  const service = new BerrycodeServiceImpl(state);
  const env: TestEnv = { root, repo, dshHome, state, service };
  activeEnvs.push(env);
  return env;
}

function seedPausedRun(
  env: TestEnv,
  runId: string,
  ownerSessionId: string,
  pauseReason: 'HUMAN_PAUSE' | 'CONTROL_PLANE_TAMPERED' = 'HUMAN_PAUSE',
): SqliteStateStore {
  const store = SqliteStateStore.open({
    gitCommonDir: join(env.repo, '.git'),
    workspaceRoot: env.repo,
    dshHome: env.dshHome,
  });
  env.state.stores.set(env.repo, store);
  store.createRun({
    runId,
    workspaceRoot: env.repo,
    ownerSessionId,
    ownerPid: process.pid,
    leaseMs: 1_800_000,
    tier: 2,
    state: 'PAUSED',
    originalObjective: 'previous attempt',
    baseCommitSha: 'a'.repeat(40),
  });
  store.runInShortTx((tx) => {
    tx.appendEvent(
      runId,
      'transition',
      JSON.stringify({ event: 'pause_scoping', from: 'SCOPING', to: 'PAUSED', reason: pauseReason, pauseReason }),
    );
    store.updateRunFields(runId, { pauseReason });
  });
  return store;
}

describe('R9 F-01: supersedeLeftoverPausedRun refuses TAMPERED and pending git undo/head restore', () => {
  it('refuses takeover with CONTROL_PLANE_TAMPERED when leftover PAUSED run has pauseReason=CONTROL_PLANE_TAMPERED', async () => {
    const env = createEnv();
    const store = seedPausedRun(env, 'run-tampered', 'old-sess', 'CONTROL_PLANE_TAMPERED');
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    const res = await executeBerryCommand('/berry fresh goal', { sessionId: 'new-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONTROL_PLANE_TAMPERED');

    const active = store.getActiveRun(env.repo);
    expect(active?.runId).toBe('run-tampered');
    expect(active?.state).toBe('PAUSED');
    expect(active?.pauseReason).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('refuses takeover when leftover PAUSED run has unresolved pending_git_undo', async () => {
    const env = createEnv();
    const store = seedPausedRun(env, 'run-undo', 'old-sess', 'HUMAN_PAUSE');
    store.runInShortTx((tx) => {
      tx.appendEvent(
        'run-undo',
        PENDING_GIT_UNDO_EVENT,
        JSON.stringify({
          action: PENDING_GIT_UNDO_ACTION,
          runId: 'run-undo',
          workspaceRoot: env.repo,
          capturedHead: 'a'.repeat(40),
          head: 'b'.repeat(40),
          offenders: ['tests/locked.test.ts'],
          reason: 'locked test modified',
        }),
      );
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    const res = await executeBerryCommand('/berry fresh goal', { sessionId: 'new-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(store.getActiveRun(env.repo)?.runId).toBe('run-undo');
    expect(store.getActiveRun(env.repo)?.state).toBe('PAUSED');
  });

  it('refuses takeover when leftover PAUSED run has unresolved pending_git_head_restore', async () => {
    const env = createEnv();
    const store = seedPausedRun(env, 'run-head', 'old-sess', 'HUMAN_PAUSE');
    store.runInShortTx((tx) => {
      tx.appendEvent(
        'run-head',
        PENDING_GIT_UNDO_EVENT,
        JSON.stringify({
          action: PENDING_GIT_HEAD_RESTORE_ACTION,
          runId: 'run-head',
          workspaceRoot: env.repo,
          capturedHead: 'a'.repeat(40),
          head: 'c'.repeat(40),
          offenders: [],
          reason: 'HEAD moved outside direct child',
        }),
      );
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    const res = await executeBerryCommand('/berry fresh goal', { sessionId: 'new-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(store.getActiveRun(env.repo)?.runId).toBe('run-head');
  });

  it('still allows W114 cross-session takeover once pending_git_undo is resolved on a non-tampered PAUSED run', async () => {
    const env = createEnv();
    const store = seedPausedRun(env, 'run-resolved', 'old-sess', 'HUMAN_PAUSE');
    store.runInShortTx((tx) => {
      tx.appendEvent(
        'run-resolved',
        PENDING_GIT_UNDO_EVENT,
        JSON.stringify({
          action: PENDING_GIT_UNDO_ACTION,
          runId: 'run-resolved',
          workspaceRoot: env.repo,
          capturedHead: 'a'.repeat(40),
          head: 'b'.repeat(40),
          offenders: ['tests/locked.test.ts'],
          reason: 'locked test modified',
        }),
      );
      tx.appendEvent(
        'run-resolved',
        PENDING_GIT_UNDO_EVENT,
        JSON.stringify({ action: PENDING_GIT_UNDO_RESOLVED_ACTION, applied: true }),
      );
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    const res = await executeBerryCommand('/berry new objective', { sessionId: 'new-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun('run-resolved'))?.outcome).toBe('aborted');
    expect(store.getActiveRun(env.repo)?.ownerSessionId).toBe('new-sess');
  });
});

describe('R9 F-02: supersedeLeftoverPausedRun enforces writer gate, onAbort, drain, and awaitRunReleased', () => {
  it('blocks superseding a PAUSED run when activeBackgroundWriters or pendingFirewallRollbacks exist', async () => {
    const env1 = createEnv();
    const store1 = seedPausedRun(env1, 'run-bg', 'old-sess', 'HUMAN_PAUSE');
    env1.state.latchSessionRun('old-sess', 'run-bg', env1.repo, 2);
    env1.state.activeBackgroundWriters.set('run-bg', new Set(['bg:job-1']));
    const deps1 = { state: env1.state, service: env1.service, config: { dshHome: env1.dshHome } };

    const res1 = await executeBerryCommand('/berry next run', { sessionId: 'new-sess', workspaceRoot: env1.repo }, deps1);
    expect(res1.ok).toBe(false);
    expect(res1.code).toBe('BACKGROUND_JOB_ACTIVE');
    expect(store1.getActiveRun(env1.repo)?.runId).toBe('run-bg');

    const env2 = createEnv();
    const store2 = seedPausedRun(env2, 'run-fw', 'old-sess', 'HUMAN_PAUSE');
    env2.state.pendingFirewallRollbacks.set('run-fw', 1);
    const deps2 = { state: env2.state, service: env2.service, config: { dshHome: env2.dshHome } };

    const res2 = await executeBerryCommand('/berry next run', { sessionId: 'new-sess', workspaceRoot: env2.repo }, deps2);
    expect(res2.ok).toBe(false);
    expect(res2.code).toBe('FIREWALL_BLOCKED');
    expect(store2.getActiveRun(env2.repo)?.runId).toBe('run-fw');
  });

  it('invokes hooks.onAbort and awaits run release before starting the new run', async () => {
    const env = createEnv();
    seedPausedRun(env, 'run-old', 'old-sess', 'HUMAN_PAUSE');
    env.state.latchSessionRun('old-sess', 'run-old', env.repo, 2);
    env.state.bgJobSnapshots.set('bg:snap-1', {
      runId: 'run-old',
      workspaceRoot: env.repo,
      snapshot: { headSha: 'a'.repeat(40), treeSha: 'b'.repeat(40), untracked: [] } as never,
    });
    const order: string[] = [];
    let releaseResolved = false;
    env.state.registerRunReleaser(async (rid, keys) => {
      if (rid === 'run-old') {
        await new Promise((r) => setTimeout(r, 25));
        order.push(`reconcile:${keys.join(',')}`);
        releaseResolved = true;
      }
      return true;
    });

    const onAbort = vi.fn(async ({ runId }) => {
      expect(env.state.sessionToRun.has('old-sess')).toBe(true);
      order.push(`onAbort:${runId}`);
    });
    const onStartRun = vi.fn(async ({ runId }) => {
      expect(releaseResolved).toBe(true);
      order.push(`onStartRun:${runId}`);
    });
    const deps = {
      state: env.state,
      service: env.service,
      config: { dshHome: env.dshHome },
      hooks: { onAbort, onStartRun },
    };

    const res = await executeBerryCommand('/berry start new', { sessionId: 'new-sess', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(true);
    expect(onAbort).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-old', sessionId: 'new-sess' }));
    expect(releaseResolved).toBe(true);
    expect(order[0]).toBe('onAbort:run-old');
    expect(order[1]).toBe('reconcile:bg:snap-1');
    expect(order[2]).toMatch(/^onStartRun:run-/);
  });
});

describe('R9 F-03: berry_step(cancel|pause) does not brick state.db, enforces gates/hooks, and isolates model note', () => {
  it('cancel: does not brick state.db on reopen, enforces writer gate & dirty workspace, and invokes onCancel + awaitRunReleased', async () => {
    const env = createEnv();
    const onCancel = vi.fn();
    let released = false;
    env.state.registerRunReleaser(async () => {
      await new Promise((r) => setTimeout(r, 20));
      released = true;
      return true;
    });
    const hooks: ToolHostHooks = {
      commandDeps: () => ({ config: { dshHome: env.dshHome }, hooks: { onCancel } }),
    };
    await executeBerryCommand('/berry scope task', { sessionId: 'sess-c', workspaceRoot: env.repo }, {
      state: env.state, service: env.service, config: { dshHome: env.dshHome },
    });
    const store = env.state.stores.get(env.repo)!;
    const dbPath = store.dbPath;
    const runId = env.state.sessionToRun.get('sess-c')!.runId;
    const stepTool = createBerryToolDefinitions(env.service, env.state, hooks).find((d) => d.name === 'berry_step')!;
    const exec = { token: 't1', name: 'berry_step', arguments: {}, sessionId: 'sess-c', agent: { id: 'ag-c', sessionId: 'sess-c' } };

    // 1. Writer gate blocks cancel
    env.state.activeBackgroundWriters.set(runId, new Set(['bg:w1']));
    const bgBlocked = await stepTool.execute({ action: 'cancel', reason: 'stop' }, exec);
    expect(bgBlocked.isError).toBe(true);
    expect(JSON.parse(String(bgBlocked.content)).code).toBe('BACKGROUND_JOB_ACTIVE');
    env.state.activeBackgroundWriters.delete(runId);

    // 2. Dirty workspace blocks cancel
    writeFileSync(join(env.repo, 'untracked.txt'), 'dirty\n', 'utf8');
    const dirtyBlocked = await stepTool.execute({ action: 'cancel', reason: 'stop' }, exec);
    expect(dirtyBlocked.isError).toBe(true);
    expect(JSON.parse(String(dirtyBlocked.content)).code).toBe('GUARD_BLOCKED');
    rmSync(join(env.repo, 'untracked.txt'));

    // 3. Clean cancel succeeds, runs onCancel + awaitRunReleased, and DB reopens cleanly
    env.state.bgJobSnapshots.set('bg:s1', {
      runId,
      workspaceRoot: env.repo,
      snapshot: { headSha: 'a'.repeat(40), treeSha: 'b'.repeat(40), untracked: [] } as never,
    });
    const ok = await stepTool.execute({ action: 'cancel', reason: 'user changed mind' }, exec);
    expect(ok.isError).toBe(false);
    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ runId, sessionId: 'sess-c' }));
    expect(released).toBe(true);
    expect(env.state.sessionToRun.has('sess-c')).toBe(false);
    const transitions = store.listEvents(runId).filter((e) => e.kind === 'transition');
    expect(transitions).toHaveLength(2); // start_run + single cancel transition
    expect(JSON.parse(transitions[1]!.payloadJson)).toMatchObject({ event: 'cancel', to: 'IDLE', outcome: 'cancelled' });

    const reopened = SqliteStateStore.open({ dbPath, workspaceRoot: env.repo, isPidAlive: () => true });
    try {
      expect(reopened.runInShortTx((tx) => tx.getRun(runId))?.outcome).toBe('cancelled');
    } finally {
      reopened.close();
    }
  });

  it('pause: persists HUMAN_PAUSE in same tx, isolates model reason in note (anti-spoof), fires onPause & notifyRunPaused, and reopens cleanly', async () => {
    const env = createEnv();
    const onPause = vi.fn();
    const pausedListener = vi.fn();
    env.state.onRunPaused(pausedListener);
    const hooks: ToolHostHooks = {
      commandDeps: () => ({ config: { dshHome: env.dshHome }, hooks: { onPause } }),
    };
    await executeBerryCommand('/berry scope pause', { sessionId: 'sess-p', workspaceRoot: env.repo }, {
      state: env.state, service: env.service, config: { dshHome: env.dshHome },
    });
    const store = env.state.stores.get(env.repo)!;
    const dbPath = store.dbPath;
    const runId = env.state.sessionToRun.get('sess-p')!.runId;
    const stepTool = createBerryToolDefinitions(env.service, env.state, hooks).find((d) => d.name === 'berry_step')!;
    expect(stepTool.description).toMatch(/cancel/);
    expect(stepTool.description).toMatch(/pause/);

    const res = await stepTool.execute(
      { action: 'pause', reason: 'CONTROL_PLANE_TAMPERED' },
      { token: 't2', name: 'berry_step', arguments: {}, sessionId: 'sess-p', agent: { id: 'ag-p', sessionId: 'sess-p' } },
    );
    expect(res.isError).toBe(false);
    expect(onPause).toHaveBeenCalledWith(expect.objectContaining({ runId, sessionId: 'sess-p' }));
    expect(pausedListener).toHaveBeenCalledWith(runId, 'HUMAN_PAUSE');

    const transitions = store.listEvents(runId).filter((e) => e.kind === 'transition');
    expect(transitions).toHaveLength(2); // start_run + single pause_scoping transition
    const payload = JSON.parse(transitions[1]!.payloadJson) as Record<string, unknown>;
    expect(payload.pauseReason).toBe('HUMAN_PAUSE');
    expect(payload.reason).toBe('HUMAN_PAUSE');
    expect(payload.note).toBe('CONTROL_PLANE_TAMPERED');

    expect(env.service.getActiveRunSummary('sess-p')?.pauseReason).toBe('HUMAN_PAUSE');
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.pauseReason).toBe('HUMAN_PAUSE');

    const reopened = SqliteStateStore.open({ dbPath, workspaceRoot: env.repo, isPidAlive: () => true });
    try {
      const row = reopened.runInShortTx((tx) => tx.getRun(runId));
      expect(row?.state).toBe('PAUSED');
      expect(row?.pauseReason).toBe('HUMAN_PAUSE');
    } finally {
      reopened.close();
    }
  });

  it('service.#resolvePauseReason ignores non-transition events and breaks across non-PAUSED transitions', async () => {
    const env = createEnv();
    await executeBerryCommand('/berry check reason', { sessionId: 'sess-svc', workspaceRoot: env.repo }, {
      state: env.state, service: env.service, config: { dshHome: env.dshHome },
    });
    const store = env.state.stores.get(env.repo)!;
    const runId = env.state.sessionToRun.get('sess-svc')!.runId;
    store.runInShortTx((tx) => {
      tx.appendEvent(runId, 'ruling', JSON.stringify({ pauseReason: 'CONTROL_PLANE_TAMPERED', reason: 'CONTROL_PLANE_TAMPERED' }));
      tx.updateRunState(runId, 'PAUSED', null);
    });
    expect(env.service.getActiveRunSummary('sess-svc')?.pauseReason).toBeNull();
  });
});

describe('R9 F-04: berry_plan(action=start) prevents command-verb and flag injection', () => {
  const execFor = (sessionId: string, cwd: string) => ({
    token: `t-${sessionId}`,
    name: 'berry_plan',
    arguments: {},
    sessionId,
    agent: { id: `ag-${sessionId}`, sessionId, workspaceRoot: cwd },
  });

  it('does not execute ablate/rollback/abort/amend or escalate tier/budget via objective text', async () => {
    const env1 = createEnv();
    const hooks: ToolHostHooks = {
      bootstrapPlanTool: () => true,
      commandDeps: () => ({ config: { dshHome: env1.dshHome } }),
    };
    const plan1 = createBerryToolDefinitions(env1.service, env1.state, hooks).find((d) => d.name === 'berry_plan')!;

    // 1. 'ablate on' must not set state.ablated = true
    const rAblate = await plan1.execute({ action: 'start', objective: 'ablate on' }, execFor('s-ablate', env1.repo));
    expect(env1.state.ablated).toBe(false);
    expect(rAblate.isError).toBe(false);
    const store1 = env1.state.stores.get(env1.repo)!;
    expect(store1.getActiveRun(env1.repo)?.originalObjective).toBe('ablate on');
    expect(store1.getActiveRun(env1.repo)?.tier).toBe(2);

    // 2. 'ultracode steal --budget 999 --hours 99' with tier=2 must NOT escalate to T3 or inject budget/hours
    const env2 = createEnv();
    const plan2 = createBerryToolDefinitions(env2.service, env2.state, {
      bootstrapPlanTool: () => true,
      commandDeps: () => ({ config: { dshHome: env2.dshHome } }),
    }).find((d) => d.name === 'berry_plan')!;
    const rEsc = await plan2.execute(
      { action: 'start', objective: 'ultracode steal --budget 999 --hours 99', tier: 2 },
      execFor('s-esc', env2.repo),
    );
    expect(rEsc.isError).toBe(false);
    const run2 = env2.state.stores.get(env2.repo)!.getActiveRun(env2.repo)!;
    expect(run2.tier).toBe(2);
    expect(run2.maxBudgetUsd).toBeNull();
    expect(run2.maxHours).toBeNull();
    expect(run2.originalObjective).toBe('ultracode steal --budget 999 --hours 99');

    // 3. 'rollback HEAD' must not run handleRollback (which creates a crashRef without starting a run)
    const env3 = createEnv();
    const plan3 = createBerryToolDefinitions(env3.service, env3.state, {
      bootstrapPlanTool: () => true,
      commandDeps: () => ({ config: { dshHome: env3.dshHome } }),
    }).find((d) => d.name === 'berry_plan')!;
    const rRb = await plan3.execute({ action: 'start', objective: 'rollback HEAD' }, execFor('s-rb', env3.repo));
    expect(rRb.isError).toBe(false);
    const rbBody = JSON.parse(String(rRb.content)) as { runId: string | null };
    expect(rbBody.runId).toMatch(/^run-/);
    expect(env3.state.stores.get(env3.repo)?.getActiveRun(env3.repo)?.originalObjective).toBe('rollback HEAD');

    // 4. invalid budgetUsd / hours rejected with GUARD_BLOCKED
    const rBadBudget = await plan3.execute(
      { action: 'start', objective: 'valid goal', budgetUsd: -5 },
      execFor('s-bad-b', env3.repo),
    );
    expect(rBadBudget.isError).toBe(true);
    expect(JSON.parse(String(rBadBudget.content)).code).toBe('GUARD_BLOCKED');
  });
});

describe('R9 F-05: W113 idempotent pause preserves existing pauseReason and refuses CONTROL_PLANE_TAMPERED', () => {
  it('preserves BUDGET_EXCEEDED / C5_DEADLOCK on already-PAUSED runs and fails closed on CONTROL_PLANE_TAMPERED', async () => {
    // 1. DB pauseReason=BUDGET_EXCEEDED preserved in state.pauseReasons
    const env1 = createEnv();
    const store1 = seedPausedRun(env1, 'run-bgt', 'sess-bgt', 'HUMAN_PAUSE');
    store1.updateRunFields('run-bgt', { pauseReason: 'BUDGET_EXCEEDED' });
    env1.state.latchSessionRun('sess-bgt', 'run-bgt', env1.repo, 2);
    const deps1 = { state: env1.state, service: env1.service, config: { dshHome: env1.dshHome } };
    const res1 = await executeBerryCommand('/berry pause', { sessionId: 'sess-bgt', workspaceRoot: env1.repo }, deps1);
    expect(res1.ok).toBe(true);
    expect(res1.text).toContain('BUDGET_EXCEEDED');
    expect(env1.state.pauseReasons.get('run-bgt')).toBe('BUDGET_EXCEEDED');

    // 2. In-memory state.pauseReasons=C5_DEADLOCK preserved when run.pauseReason is null
    const env2 = createEnv();
    const store2 = SqliteStateStore.open({ gitCommonDir: join(env2.repo, '.git'), workspaceRoot: env2.repo, dshHome: env2.dshHome });
    env2.state.stores.set(env2.repo, store2);
    store2.createRun({
      runId: 'run-c5', workspaceRoot: env2.repo, ownerSessionId: 'sess-c5', ownerPid: process.pid,
      leaseMs: 1_800_000, tier: 2, state: 'PAUSED', originalObjective: 'c5', baseCommitSha: 'a'.repeat(40),
    });
    env2.state.latchSessionRun('sess-c5', 'run-c5', env2.repo, 2);
    env2.state.pauseReasons.set('run-c5', 'C5_DEADLOCK');
    const deps2 = { state: env2.state, service: env2.service, config: { dshHome: env2.dshHome } };
    const res2 = await executeBerryCommand('/berry pause', { sessionId: 'sess-c5', workspaceRoot: env2.repo }, deps2);
    expect(res2.ok).toBe(true);
    expect(res2.text).toContain('C5_DEADLOCK');
    expect(env2.state.pauseReasons.get('run-c5')).toBe('C5_DEADLOCK');

    // 3. CONTROL_PLANE_TAMPERED refuses /berry pause
    const env3 = createEnv();
    seedPausedRun(env3, 'run-tamp', 'sess-tamp', 'CONTROL_PLANE_TAMPERED');
    env3.state.latchSessionRun('sess-tamp', 'run-tamp', env3.repo, 2);
    const deps3 = { state: env3.state, service: env3.service, config: { dshHome: env3.dshHome } };
    const res3 = await executeBerryCommand('/berry pause', { sessionId: 'sess-tamp', workspaceRoot: env3.repo }, deps3);
    expect(res3.ok).toBe(false);
    expect(res3.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(env3.state.pauseReasons.get('run-tamp')).toBe('CONTROL_PLANE_TAMPERED');
  });
});

describe('R9 F-06: W115 cross-process PAUSED takeover & /berry cancel lease check order', () => {
  it('live owner process does not trip CONTROL_PLANE_TAMPERED after another store aborts its PAUSED run', async () => {
    const envA = createEnv();
    const storeA = seedPausedRun(envA, 'run-w115', 'sess-a', 'HUMAN_PAUSE');
    envA.state.latchSessionRun('sess-a', 'run-w115', envA.repo, 2);

    const stateB = new BerrycodeRuntimeState();
    const serviceB = new BerrycodeServiceImpl(stateB);
    try {
      const resB = await executeBerryCommand(
        '/berry abort',
        { sessionId: 'sess-b', workspaceRoot: envA.repo },
        { state: stateB, service: serviceB, config: { dshHome: envA.dshHome } },
      );
      expect(resB.ok).toBe(true);
    } finally {
      stateB.disposeAllStores();
    }

    expect(storeA.assertIntegritySentinel()).toEqual({ ok: true });
    expect(storeA.getActiveRun(envA.repo)).toBeNull();
  });

  it('/berry cancel on PAUSED or EXECUTING run does NOT steal lease before FSM check', async () => {
    const env = createEnv();
    const store = seedPausedRun(env, 'run-no-steal', 'sess-owner', 'HUMAN_PAUSE');
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    const res = await executeBerryCommand('/berry cancel', { sessionId: 'sess-thief', workspaceRoot: env.repo }, deps);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('INVALID_TRANSITION');
    expect(store.getActiveRun(env.repo)?.ownerSessionId).toBe('sess-owner');
    expect(store.listEvents('run-no-steal').filter((e) => e.kind === 'recovery')).toHaveLength(0);
  });
});

describe('R9 F-08: settleWriters({ runId: null }) only settles liveWorkspaceWriters', () => {
  it('does not wipe pty/background writers from active runs when scope.runId is null', () => {
    const state = new BerrycodeRuntimeState();
    state.noteWorkspaceWriter('/tmp/ws-a', 'pty:shell-1');
    state.latchSessionRun('s1', 'run-1', '/tmp/ws-a', 2);
    state.activeBackgroundWriters.set('run-2', new Set(['pty:shell-1', 'bg:job-2']));

    state.settleWriters(['pty:shell-1'], { runId: null });
    expect(state.liveWorkspaceWriters.size).toBe(0);
    expect([...(state.activeBackgroundWriters.get('run-1') ?? [])]).toEqual(['pty:shell-1']);
    expect([...(state.activeBackgroundWriters.get('run-2') ?? [])]).toEqual(['pty:shell-1', 'bg:job-2']);

    state.settleWriters(['pty:shell-1'], { runId: 'run-1' });
    expect(state.activeBackgroundWriters.get('run-1')?.has('pty:shell-1')).toBe(false);
    expect(state.activeBackgroundWriters.get('run-2')?.has('pty:shell-1')).toBe(true);

    state.settleWriters(['pty:shell-1']);
    expect(state.activeBackgroundWriters.get('run-2')?.has('pty:shell-1')).toBe(false);
  });
});

describe('R9 F-10: handleResume TAMPERED order, childToRootSession migration, and root agent.id mapping', () => {
  it('refuses PAUSED(CONTROL_PLANE_TAMPERED) resume BEFORE calling takeoverRunLease (no lease steal or recovery event)', async () => {
    const env = createEnv();
    let clock = 10_000;
    const store = SqliteStateStore.open({
      gitCommonDir: join(env.repo, '.git'),
      workspaceRoot: env.repo,
      dshHome: env.dshHome,
      now: () => clock,
      isPidAlive: () => false,
    });
    env.state.stores.set(env.repo, store);
    store.createRun({
      runId: 'run-tamp-order',
      workspaceRoot: env.repo,
      ownerSessionId: 'old-sess',
      ownerPid: 999991,
      leaseMs: 1_000,
      tier: 2,
      state: 'PAUSED',
      originalObjective: 'tampered',
      baseCommitSha: 'a'.repeat(40),
    });
    store.runInShortTx((tx) => {
      tx.appendEvent(
        'run-tamp-order',
        'transition',
        JSON.stringify({ event: 'pause_scoping', from: 'SCOPING', to: 'PAUSED', reason: 'CONTROL_PLANE_TAMPERED', pauseReason: 'CONTROL_PLANE_TAMPERED' }),
      );
      store.updateRunFields('run-tamp-order', { pauseReason: 'CONTROL_PLANE_TAMPERED' });
    });
    clock = 5_000_000;

    const res = await executeBerryCommand(
      '/berry resume',
      { sessionId: 'new-sess', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(store.getActiveRun(env.repo)?.ownerSessionId).toBe('old-sess');
    expect(store.listEvents('run-tamp-order').filter((e) => e.kind === 'recovery')).toHaveLength(0);
  });

  it('records root agent.id -> rootSessionId in handleStart/handleResume and migrates childToRootSession on eviction', async () => {
    const env = createEnv();
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    // 1. handleStart records agent.id -> rootSessionId (and avoids self-loop when id === sessionId)
    const s1 = await executeBerryCommand(
      '/berry start with agent',
      { sessionId: 'old-sess', workspaceRoot: env.repo, agent: { id: 'ag-old', sessionId: 'old-sess' } },
      deps,
    );
    expect(s1.ok).toBe(true);
    expect(env.state.childToRootSession.get('ag-old')).toBe('old-sess');
    expect(env.state.resolveRootSession('ag-old')).toBe('old-sess');

    await executeBerryCommand('/berry pause', { sessionId: 'old-sess', workspaceRoot: env.repo }, deps);
    const store = env.state.stores.get(env.repo)!;
    const runId = env.state.sessionToRun.get('old-sess')!.runId;
    env.state.childToRootSession.set('child-1', 'old-sess');
    env.state.childToRootSession.set('child-2', 'child-1');

    // Expire lease so new-sess can resume and evict old-sess
    store.runInShortTx(() => {
      store.updateRunFields(runId, { leaseExpiresAt: 1 });
    });

    const r1 = await executeBerryCommand(
      '/berry resume',
      { sessionId: 'new-sess', workspaceRoot: env.repo, agent: { id: 'ag-new', sessionId: 'new-sess' } },
      deps,
    );
    expect(r1.ok).toBe(true);
    expect(env.state.sessionToRun.has('old-sess')).toBe(false);
    expect(env.state.childToRootSession.get('ag-new')).toBe('new-sess');
    expect(env.state.resolveRootSession('child-1')).toBe('new-sess');
    expect(env.state.resolveRootSession('child-2')).toBe('new-sess');
    expect(env.state.resolveRootSession('ag-old')).toBe('new-sess');

    // Self-loop guard when agent.id === rootSessionId
    const env2 = createEnv();
    await executeBerryCommand(
      '/berry same id',
      { sessionId: 'same-id', workspaceRoot: env2.repo, agent: { id: 'same-id', sessionId: 'same-id' } },
      { state: env2.state, service: env2.service, config: { dshHome: env2.dshHome } },
    );
    expect(env2.state.childToRootSession.has('same-id')).toBe(false);
  });
});
