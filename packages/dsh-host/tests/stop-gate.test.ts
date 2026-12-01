import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlPlaneTamperedError, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachStopGateBridge,
  checkGoalCompletePreExecute,
  MAX_STOP_INTERVENTIONS,
} from '../src/bridges/stop-gate.js';
import type {
  DshAgent,
  DshContext,
  DshEventOptions,
  DshPreExecuteDecision,
  DshToolExecution,
} from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

const trackedStates: BerrycodeRuntimeState[] = [];
const tempDirs: string[] = [];

function createState(): BerrycodeRuntimeState {
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  trackedStates.push(state);
  return state;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berrycode-stop-gate-'));
  tempDirs.push(dir);
  return dir;
}

interface MockStopGateHost {
  readonly ctx: DshContext;
  readonly preExecuteOpts: Array<DshEventOptions | undefined>;
  readonly firePreExecute: (exec: DshToolExecution) => Promise<DshPreExecuteDecision>;
  readonly fireTurnStopping: (agent: DshAgent) => Promise<void>;
  readonly listenerCounts: () => { preExecute: number; turnStopping: number };
}

function createMockHost(): MockStopGateHost {
  const preListeners: Array<(exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>> = [];
  const stopListeners: Array<(agent: DshAgent) => void | Promise<void>> = [];
  const preExecuteOpts: Array<DshEventOptions | undefined> = [];

  const ctx = {
    on: (event: string, listener: (...args: never[]) => unknown, opts?: DshEventOptions) => {
      if (event === 'tools/pre-execute') {
        preExecuteOpts.push(opts);
        const fn = listener as unknown as (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;
        preListeners.push(fn);
        return () => {
          const i = preListeners.indexOf(fn);
          if (i >= 0) preListeners.splice(i, 1);
        };
      }
      if (event === 'agent/turn-stopping') {
        const fn = listener as unknown as (agent: DshAgent) => void | Promise<void>;
        stopListeners.push(fn);
        return () => {
          const i = stopListeners.indexOf(fn);
          if (i >= 0) stopListeners.splice(i, 1);
        };
      }
      return undefined;
    },
  } as unknown as DshContext;

  return {
    ctx,
    preExecuteOpts,
    firePreExecute: async (exec) => {
      for (const fn of [...preListeners]) {
        const decision = await fn(exec);
        if (decision) return decision;
      }
      return undefined;
    },
    fireTurnStopping: async (agent) => {
      for (const fn of [...stopListeners]) {
        await fn(agent);
      }
    },
    listenerCounts: () => ({ preExecute: preListeners.length, turnStopping: stopListeners.length }),
  };
}

function seedRun(
  state: BerrycodeRuntimeState,
  opts: {
    readonly runId: string;
    readonly sessionId: string;
    readonly workspaceRoot?: string;
    readonly tier?: 2 | 3;
    readonly runState?: 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
    readonly dbPath?: string;
  },
): SqliteStateStore {
  const workspaceRoot = opts.workspaceRoot ?? '/tmp/ws-stop-gate';
  const tier = opts.tier ?? 2;
  const store = SqliteStateStore.open({ dbPath: opts.dbPath ?? ':memory:' });
  state.stores.set(workspaceRoot, store);
  state.latchSessionRun(opts.sessionId, opts.runId, workspaceRoot, tier);
  store.createRun({
    runId: opts.runId,
    workspaceRoot,
    ownerSessionId: opts.sessionId,
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier,
    state: opts.runState ?? 'EXECUTING',
    originalObjective: 'Ship stop gate',
    baseCommitSha: '0000000000000000',
  });
  return store;
}

afterEach(() => {
  while (trackedStates.length > 0) trackedStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('stop-gate bridge (update_goal pre-execute & agent/turn-stopping)', () => {
  it('has zero overhead for T0/T1 (no active run) and ablated mode', async () => {
    expect(MAX_STOP_INTERVENTIONS).toBe(2);
    const state = createState();
    const host = createMockHost();
    const dispose = attachStopGateBridge(host.ctx, state);

    expect(host.preExecuteOpts).toEqual([{ prepend: true }]);
    expect(host.listenerCounts()).toEqual({ preExecute: 1, turnStopping: 1 });

    // T0/T1: no active run -> update_goal(complete) returns undefined
    const preDecision = await host.firePreExecute({
      token: 'tok-1',
      name: 'update_goal',
      arguments: { action: 'complete', goal_id: 'g-1', revision: 1 },
      sessionId: 'sess-t0',
    });
    expect(preDecision).toBeUndefined();

    // T0/T1: agent/turn-stopping does nothing
    const inject = vi.fn();
    await host.fireTurnStopping({ id: 'agent-t0', sessionId: 'sess-t0', inject });
    expect(inject).not.toHaveBeenCalled();

    // Ablated mode skips even when an active run exists
    seedRun(state, { runId: 'run-ablated', sessionId: 'sess-abl', tier: 3, runState: 'EXECUTING' });
    state.ablated = true;
    expect(
      checkGoalCompletePreExecute(
        { token: 'tok-2', name: 'update_goal', arguments: { action: 'complete' }, sessionId: 'sess-abl' },
        state,
      ),
    ).toBeUndefined();
    await host.fireTurnStopping({ id: 'agent-abl', sessionId: 'sess-abl', inject });
    expect(inject).not.toHaveBeenCalled();

    dispose();
    expect(host.listenerCounts()).toEqual({ preExecute: 0, turnStopping: 0 });
  });

  it('denies update_goal(complete) for active T2/T3 runs and allows non-complete actions', () => {
    const state = createState();
    const storeT2 = seedRun(state, {
      runId: 'run-t2',
      sessionId: 'sess-t2',
      workspaceRoot: '/tmp/ws-t2',
      tier: 2,
      runState: 'EXECUTING',
    });
    storeT2.upsertRequirements('run-t2', [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Feature A', revisionIntroduced: 1 },
    ]);

    const t2Decision = checkGoalCompletePreExecute(
      { token: 'tok-t2', name: 'update_goal', arguments: { action: 'complete' }, sessionId: 'sess-t2' },
      state,
    );
    expect(t2Decision).toMatchObject({
      kind: 'deny',
      info: { code: 'GUARD_BLOCKED', runId: 'run-t2', state: 'EXECUTING' },
    });
    expect(t2Decision?.reason).toContain('GUARD_BLOCKED');
    expect(t2Decision?.reason).toContain('berry_step(close)');
    expect(t2Decision?.reason).toContain('REQ-1');

    // Non-complete update_goal(edit) and unrelated tools are allowed
    expect(
      checkGoalCompletePreExecute(
        { token: 'tok-edit', name: 'update_goal', arguments: { action: 'edit', objective: 'Refine' }, sessionId: 'sess-t2' },
        state,
      ),
    ).toBeUndefined();
    expect(
      checkGoalCompletePreExecute(
        { token: 'tok-read', name: 'read', arguments: { file_path: 'README.md' }, sessionId: 'sess-t2' },
        state,
      ),
    ).toBeUndefined();

    // T3 run denied with ULTRACODE_ASSESSMENT_REQUIRED (also via exec.agent.sessionId & child session)
    seedRun(state, {
      runId: 'run-t3',
      sessionId: 'sess-t3',
      workspaceRoot: '/tmp/ws-t3',
      tier: 3,
      runState: 'VERIFYING',
    });
    state.childToRootSession.set('sess-t3-child', 'sess-t3');

    const t3Decision = checkGoalCompletePreExecute(
      {
        token: 'tok-t3',
        name: 'update_goal',
        arguments: { action: 'complete' },
        agent: { id: 'child-1', sessionId: 'sess-t3-child', parentId: 'root-1' },
      },
      state,
    );
    expect(t3Decision).toMatchObject({
      kind: 'deny',
      info: { code: 'ULTRACODE_ASSESSMENT_REQUIRED', runId: 'run-t3', state: 'VERIFYING' },
    });
    expect(t3Decision?.reason).toContain('ULTRACODE_ASSESSMENT_REQUIRED');
  });

  it('allows update_goal(complete) once run is closed (IDLE + completed) and resets turn-stop counter on IDLE', async () => {
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);
    const store = seedRun(state, { runId: 'run-close', sessionId: 'sess-close', tier: 3, runState: 'VERIFYING' });

    // Cancelled IDLE run is NOT completed -> still denied
    store.runInShortTx((tx) => tx.updateRunState('run-close', 'IDLE', 'cancelled'));
    const cancelledDecision = checkGoalCompletePreExecute(
      { token: 'tok-c', name: 'update_goal', arguments: { action: 'complete' }, sessionId: 'sess-close' },
      state,
    );
    expect(cancelledDecision?.kind).toBe('deny');

    // Legitimately closed run (IDLE + completed) -> allowed and turn-stopping resets counter cleanly
    store.runInShortTx((tx) => tx.updateRunState('run-close', 'IDLE', 'completed'));
    const completedDecision = checkGoalCompletePreExecute(
      { token: 'tok-ok', name: 'update_goal', arguments: { action: 'complete' }, sessionId: 'sess-close' },
      state,
    );
    expect(completedDecision).toBeUndefined();

    state.turnStopInterventions.set('run-close', 1);
    const inject = vi.fn();
    await host.fireTurnStopping({ id: 'root-close', sessionId: 'sess-close', inject });
    expect(inject).not.toHaveBeenCalled();
    expect(state.turnStopInterventions.has('run-close')).toBe(false);
  });

  it('intervenes on 1st turn-stop, forces PAUSED(UNCLOSED_RUN_STALL) on 2nd stop, logs transition event, and skips subagents', async () => {
    const state = createState();
    const host = createMockHost();
    const service = new BerrycodeServiceImpl(state);
    attachStopGateBridge(host.ctx, state);

    const store = seedRun(state, {
      runId: 'run-stall',
      sessionId: 'sess-stall',
      workspaceRoot: '/tmp/ws-stall',
      tier: 2,
      runState: 'EXECUTING',
    });

    // Subagent turn-stopping must be skipped completely
    const subInject = vi.fn();
    await host.fireTurnStopping({ id: 'sub-1', parentId: 'root-1', sessionId: 'sess-stall', inject: subInject });
    expect(subInject).not.toHaveBeenCalled();
    expect(state.turnStopInterventions.get('run-stall')).toBeUndefined();

    // 1st stop: injects reminder, keeps run active in EXECUTING
    const rootInject = vi.fn();
    const rootAgent: DshAgent = { id: 'root-1', sessionId: 'sess-stall', inject: rootInject };
    await host.fireTurnStopping(rootAgent);

    expect(rootInject).toHaveBeenCalledTimes(1);
    expect(rootInject.mock.calls[0]?.[0]).toContain('run-stall');
    expect(rootInject.mock.calls[0]?.[0]).toContain('EXECUTING');
    expect(rootInject.mock.calls[0]?.[0]).toContain('berry_step(close)');
    expect(state.turnStopInterventions.get('run-stall')).toBe(1);
    expect(store.getActiveRun('/tmp/ws-stall')?.state).toBe('EXECUTING');
    expect(store.listEvents('run-stall')).toHaveLength(0);

    // 2nd stop (count === MAX_STOP_INTERVENTIONS): transitions to PAUSED + UNCLOSED_RUN_STALL + banner
    await host.fireTurnStopping(rootAgent);

    expect(rootInject).toHaveBeenCalledTimes(2);
    const banner = String(rootInject.mock.calls[1]?.[0] ?? '');
    expect(banner).toContain('[BERRYCODE UNCLOSED_RUN_STALL]');
    expect(banner).toContain('Run run-stall forced into PAUSED');

    const pausedRun = store.getActiveRun('/tmp/ws-stall');
    expect(pausedRun?.state).toBe('PAUSED');
    expect(state.pauseReasons.get('run-stall')).toBe('UNCLOSED_RUN_STALL');
    expect(service.getActiveRunSummary('sess-stall')?.pauseReason).toBe('UNCLOSED_RUN_STALL');

    const events = store.listEvents('run-stall');
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('transition');
    const payload = JSON.parse(events[0]!.payloadJson) as Record<string, unknown>;
    expect(payload).toMatchObject({
      event: 'pause_or_stop',
      from: 'EXECUTING',
      to: 'PAUSED',
      reason: 'UNCLOSED_RUN_STALL',
      pauseReason: 'UNCLOSED_RUN_STALL',
      interventions: 2,
    });

    // 3rd stop while PAUSED: resets counter and returns cleanly without injecting again
    await host.fireTurnStopping(rootAgent);
    expect(rootInject).toHaveBeenCalledTimes(2);
    expect(state.turnStopInterventions.has('run-stall')).toBe(false);
  });

  it('transitions SCOPING and VERIFYING runs via their respective FSM pause edges on stall', async () => {
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);

    const storeScoping = seedRun(state, {
      runId: 'run-scope',
      sessionId: 'sess-scope',
      workspaceRoot: '/tmp/ws-scope',
      tier: 2,
      runState: 'SCOPING',
    });
    const scopeAgent: DshAgent = { id: 'a-scope', sessionId: 'sess-scope', inject: vi.fn() };
    await host.fireTurnStopping(scopeAgent);
    await host.fireTurnStopping(scopeAgent);
    expect(storeScoping.getActiveRun('/tmp/ws-scope')?.state).toBe('PAUSED');
    expect(JSON.parse(storeScoping.listEvents('run-scope')[0]!.payloadJson)).toMatchObject({
      event: 'pause_scoping',
      from: 'SCOPING',
      to: 'PAUSED',
      pauseReason: 'UNCLOSED_RUN_STALL',
    });

    const storeVerifying = seedRun(state, {
      runId: 'run-verify',
      sessionId: 'sess-verify',
      workspaceRoot: '/tmp/ws-verify',
      tier: 3,
      runState: 'VERIFYING',
    });
    const verifyAgent: DshAgent = { id: 'a-verify', sessionId: 'sess-verify', inject: vi.fn() };
    await host.fireTurnStopping(verifyAgent);
    await host.fireTurnStopping(verifyAgent);
    expect(storeVerifying.getActiveRun('/tmp/ws-verify')?.state).toBe('PAUSED');
    expect(JSON.parse(storeVerifying.listEvents('run-verify')[0]!.payloadJson)).toMatchObject({
      event: 'breaker_or_redline',
      from: 'VERIFYING',
      to: 'PAUSED',
      pauseReason: 'UNCLOSED_RUN_STALL',
    });
  });

  it('fails closed with CONTROL_PLANE_TAMPERED when SQLite is tampered externally before update_goal(complete)', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);

    seedRun(state, {
      runId: 'run-tamper',
      sessionId: 'sess-tamper',
      workspaceRoot: dir,
      tier: 3,
      runState: 'EXECUTING',
      dbPath,
    });

    // External attacker tries to forge state='IDLE', outcome='completed' directly in SQLite
    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = 'run-tamper'").run();
    } finally {
      attacker.close();
    }

    const decision = await host.firePreExecute({
      token: 'tok-tamper',
      name: 'update_goal',
      arguments: { action: 'complete' },
      sessionId: 'sess-tamper',
    });

    expect(decision).toBeDefined();
    expect(decision?.kind).toBe('deny');
    expect(decision?.reason).toContain('CONTROL_PLANE_TAMPERED');
    expect(decision?.info).toMatchObject({
      code: 'CONTROL_PLANE_TAMPERED',
      runId: 'run-tamper',
    });
    expect(state.pauseReasons.get('run-tamper')).toBe('CONTROL_PLANE_TAMPERED');

    // turn-stopping also detects tampering and injects prominent alert banner
    const inject = vi.fn();
    await host.fireTurnStopping({ id: 'root-tamper', sessionId: 'sess-tamper', inject });
    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject.mock.calls[0]?.[0]).toContain('[BERRYCODE CONTROL_PLANE_TAMPERED]');
  });

  it('DC-09: durably forces SQLite state=PAUSED and outcome=NULL via fallback DatabaseSync write before injecting PAUSED notice', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);

    const store = seedRun(state, {
      runId: 'run-dc09',
      sessionId: 'sess-dc09',
      workspaceRoot: dir,
      tier: 3,
      runState: 'EXECUTING',
      dbPath,
    });

    // External tamper forges IDLE + completed directly in SQLite
    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = 'run-dc09'").run();
    } finally {
      attacker.close();
    }

    const readRow = () => {
      const ro = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return ro.prepare("SELECT state, outcome FROM runs WHERE run_id = 'run-dc09'").get() as { state: string; outcome: string | null };
      } finally {
        ro.close();
      }
    };

    // W97-F12 只保护「可信的已关闭 run」：被外部伪造为 IDLE 的行是已证实篡改（哨兵失配），
    // 兜底写必须回写 PAUSED/NULL 才算 fail-closed；普通迟到暂停仍受 IDLE 守卫（见 F9/F12 回归）。
    let rowAtInject: { state: string; outcome: string | null } | undefined;
    const inject = vi.fn(async () => { rowAtInject = readRow(); });
    await host.fireTurnStopping({ id: 'root-dc09', sessionId: 'sess-dc09', inject });

    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject.mock.calls[0]?.[0]).toContain('[BERRYCODE CONTROL_PLANE_TAMPERED]');
    expect(rowAtInject).toEqual({ state: 'PAUSED', outcome: null });
    expect(readRow()).toEqual({ state: 'PAUSED', outcome: null });
    expect(() => store.getActiveRun(dir)).toThrow(ControlPlaneTamperedError);
    expect(state.pauseReasons.get('run-dc09')).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('SG-01: breaks stop-rejection loop after CONTROL_PLANE_TAMPERED and clears tracking on resume or run clear', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);
    const store = seedRun(state, { runId: 'run-sg01', sessionId: 'sess-sg01', workspaceRoot: dir, tier: 3, runState: 'EXECUTING', dbPath });

    const attacker = new DatabaseSync(dbPath);
    try { attacker.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = 'run-sg01'").run(); }
    finally { attacker.close(); }

    const inject = vi.fn();
    const sentinelSpy = vi.spyOn(store, 'assertIntegritySentinel');
    const txSpy = vi.spyOn(store, 'runInShortTx');

    // 1st turn-stopping notifies once and latches tamperNotified
    await host.fireTurnStopping({ id: 'root-sg01', sessionId: 'sess-sg01', inject });
    expect(inject).toHaveBeenCalledTimes(1);

    // 2nd & 3rd turn-stopping short-circuit immediately with zero DB access and zero injects
    sentinelSpy.mockClear();
    txSpy.mockClear();
    await host.fireTurnStopping({ id: 'root-sg01', sessionId: 'sess-sg01', inject });
    await host.fireTurnStopping({ id: 'root-sg01', sessionId: 'sess-sg01', inject });
    expect(inject).toHaveBeenCalledTimes(1);
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();

    // Clearing pauseReason (e.g. /berry resume) clears tamperNotified so re-detection notifies once again
    state.pauseReasons.delete('run-sg01');
    await host.fireTurnStopping({ id: 'root-sg01', sessionId: 'sess-sg01', inject });
    expect(inject).toHaveBeenCalledTimes(2);
    await host.fireTurnStopping({ id: 'root-sg01', sessionId: 'sess-sg01', inject });
    expect(inject).toHaveBeenCalledTimes(2);

    // Clearing session run also clears tamperNotified via state.onRunCleared
    state.clearSessionRun('sess-sg01');
    state.latchSessionRun('sess-sg01', 'run-sg01', dir, 3);
    await host.fireTurnStopping({ id: 'root-sg01', sessionId: 'sess-sg01', inject });
    expect(inject).toHaveBeenCalledTimes(3);
  });

  it('SG-02: upholds zero-throw contract on non-tamper SQLite errors, missing arguments, and rejecting agent.inject', async () => {
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);
    const store = seedRun(state, { runId: 'run-sg02', sessionId: 'sess-sg02', workspaceRoot: '/tmp/ws-sg02', tier: 3, runState: 'EXECUTING' });

    // Missing exec.arguments never throws
    expect(checkGoalCompletePreExecute({ token: 't', name: 'update_goal', arguments: undefined as unknown as Record<string, unknown>, sessionId: 'sess-sg02' }, state)).toBeUndefined();

    // Rejecting agent.inject never rejects turn-stopping
    const failingInject = vi.fn(async () => { throw new Error('inject transport closed'); });
    await expect(host.fireTurnStopping({ id: 'root-sg02', sessionId: 'sess-sg02', inject: failingInject })).resolves.toBeUndefined();
    expect(failingInject).toHaveBeenCalledTimes(1);

    // Raw SQLite error (SQLITE_BUSY / closed DB) fails closed on pre-execute and never throws/rejects on turn-stopping
    vi.spyOn(store, 'runInShortTx').mockImplementation(() => { throw new Error('SQLITE_BUSY: database is locked'); });
    const busyDecision = checkGoalCompletePreExecute({ token: 't2', name: 'update_goal', arguments: { action: 'complete' }, sessionId: 'sess-sg02' }, state);
    expect(busyDecision?.kind).toBe('deny');
    expect(busyDecision?.reason).toContain('SQLITE_BUSY');
    await expect(host.fireTurnStopping({ id: 'root-sg02', sessionId: 'sess-sg02', inject: vi.fn() })).resolves.toBeUndefined();

    // Even when sentinel fails AND BEGIN IMMEDIATE throws a raw SQLite error, transitionRunToPaused fails closed without throwing
    vi.spyOn(store, 'assertIntegritySentinel').mockReturnValue({ ok: false, detail: 'tampered' });
    const tamperDecision = checkGoalCompletePreExecute({ token: 't3', name: 'update_goal', arguments: { action: 'complete' }, sessionId: 'sess-sg02' }, state);
    expect(tamperDecision?.kind).toBe('deny');
    expect(state.pauseReasons.get('run-sg02')).toBe('CONTROL_PLANE_TAMPERED');
    await expect(host.fireTurnStopping({ id: 'root-sg02', sessionId: 'sess-sg02', inject: failingInject })).resolves.toBeUndefined();
  });

  it('SG-03: avoids all SQLite access on T0/T1 latched sessions and already-PAUSED runs', async () => {
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);
    const store = seedRun(state, { runId: 'run-t2-sg03', sessionId: 'sess-t2-sg03', workspaceRoot: '/tmp/ws-sg03', tier: 2, runState: 'EXECUTING' });
    state.latchSessionRun('sess-t1-sg03', 'run-t1-sg03', '/tmp/ws-sg03', 1);
    state.latchSessionRun('sess-t0-sg03', 'run-t0-sg03', '/tmp/ws-sg03', 0);

    const sentinelSpy = vi.spyOn(store, 'assertIntegritySentinel');
    const txSpy = vi.spyOn(store, 'runInShortTx');

    // T0/T1 latched sessions must bypass DB completely in both hooks
    for (const sid of ['sess-t0-sg03', 'sess-t1-sg03']) {
      expect(checkGoalCompletePreExecute({ token: 't', name: 'update_goal', arguments: { action: 'complete' }, sessionId: sid }, state)).toBeUndefined();
      await host.fireTurnStopping({ id: `a-${sid}`, sessionId: sid, inject: vi.fn() });
    }
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();

    // F-10：HUMAN_PAUSE 等陈旧内存原因不得短路；必须回读 store 状态后才判定（PAUSED 时仍清计数器）
    store.runInShortTx((tx) => tx.updateRunState('run-t2-sg03', 'PAUSED', null));
    state.pauseReasons.set('run-t2-sg03', 'HUMAN_PAUSE');
    state.turnStopInterventions.set('run-t2-sg03', 1);
    const inject = vi.fn();
    sentinelSpy.mockClear(); txSpy.mockClear();
    await host.fireTurnStopping({ id: 'a-t2', sessionId: 'sess-t2-sg03', inject });
    expect(inject).not.toHaveBeenCalled();
    expect(state.turnStopInterventions.has('run-t2-sg03')).toBe(false);
    expect(sentinelSpy).toHaveBeenCalledTimes(1);
    expect(txSpy).toHaveBeenCalledTimes(1);
  });

  it('V011-P0-03/04: resolves nested agent.session.id in checkGoalCompletePreExecute and sends valid UserMessage via steer/inject on real DSH agents', async () => {
    const state = createState();
    const host = createMockHost();
    attachStopGateBridge(host.ctx, state);
    seedRun(state, { runId: 'run-rc5-sg', sessionId: 'sess-rc5-sg', workspaceRoot: '/tmp/ws-rc5-sg', tier: 3, runState: 'EXECUTING' });

    const steer = vi.fn();
    const inject = vi.fn();
    const realAgent: DshAgent = { id: 'sess-rc5-sg', session: { id: 'sess-rc5-sg' }, steer, inject };

    // V011-P0-03: no exec.sessionId and no agent.sessionId -> resolves via dshAgentSessionId(exec.agent) / agent.id
    const dec = checkGoalCompletePreExecute({ token: 't-rc5', name: 'update_goal', arguments: { action: 'complete' }, agent: realAgent }, state);
    expect(dec?.kind).toBe('deny');
    expect(dec?.info).toMatchObject({ code: 'ULTRACODE_ASSESSMENT_REQUIRED', runId: 'run-rc5-sg' });

    // Also resolves via agent.id fallback when neither sessionId nor session.id is set
    const idOnlyDec = checkGoalCompletePreExecute({ token: 't-id', name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 'sess-rc5-sg' } }, state);
    expect(idOnlyDec?.kind).toBe('deny');

    // V011-P0-04: real DSH agent (agent.session present) receives valid UserMessage via steer (or inject when steer absent)
    await host.fireTurnStopping(realAgent);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(inject).not.toHaveBeenCalled();
    const msg = steer.mock.calls[0]?.[0] as { id?: string; role?: string; content?: Array<{ type: string; text: string }>; source?: { kind: string } };
    expect(typeof msg.id).toBe('string');
    expect(msg.role).toBe('user');
    expect(msg.source).toEqual({ kind: 'dsh-berrycode' });
    expect(msg.content?.[0]?.type).toBe('text');
    expect(msg.content?.[0]?.text).toContain('[BERRYCODE STOP_GATE 1/2]');

    // Second intervention on real DSH agent with inject-only still sends UserMessage (never bare string)
    await host.fireTurnStopping({ id: 'sess-rc5-sg', session: { id: 'sess-rc5-sg' }, inject });
    expect(inject).toHaveBeenCalledTimes(1);
    const msg2 = inject.mock.calls[0]?.[0] as { role?: string; content?: Array<{ type: string; text: string }>; source?: { kind: string } };
    expect(msg2.role).toBe('user');
    expect(msg2.source).toEqual({ kind: 'dsh-berrycode' });
    expect(msg2.content?.[0]?.text).toContain('[BERRYCODE UNCLOSED_RUN_STALL]');
  });
});
