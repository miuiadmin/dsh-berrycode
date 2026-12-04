/**
 * Plan §3.2 五态全链路物理强制矩阵 — cells drivable from `index.ts` registered bridges and the host guard helpers:
 *  - IDLE: `agent/pre-step` short-circuits in O(1) with zero DB access (no store opened / no tx).
 *  - SCOPING: only new test-suffix files are writable; `lock_plan` runs the diff-guard over locked tests.
 *  - EXECUTING: without a claimed unit lease every write is denied (`noLease`).
 *  - PAUSED: `runs.pause_reason` survives a store reopen and the pre-step gate re-reads it for the diagnostic reminder.
 * Cells owned by r4-w1/w2 (SCOPING/VERIFYING background writers, VERIFYING close blocking) are intentionally not tested here.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DshAgent, DshContext, DshPreStepDecision, DshPreStepPayload, DshToolResult, DshUserMessage } from '../src/dsh-types.js';
import { evaluateToolPreExecute, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import {
  attachPreStepGateBridge,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  executeBerryCommand,
} from '../src/index.js';
import { seedClosedClarification } from './clarification-fixture.js';

type PreStep = (p: DshPreStepPayload, n: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;

const temps: string[] = [];
const states: BerrycodeRuntimeState[] = [];
afterEach(() => {
  while (states.length > 0) states.pop()?.disposeAllStores();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function initRepo(prefix: string): { repo: string; dshHome: string; baseSha: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  const repo = join(dir, 'repo');
  const dshHome = join(dir, 'dsh');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const v = 1;\n');
  writeFileSync(join(repo, 'src/legacy.test.ts'), 'export {};\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repo, dshHome, baseSha: git(['rev-parse', 'HEAD']) };
}

function mockCtx(): { ctx: DshContext; listeners: Map<string, Array<(...args: unknown[]) => unknown>> } {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const ctx = {
    on: (ev: string, fn: (...a: unknown[]) => unknown) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      return () => {};
    },
    get: () => undefined,
  } as unknown as DshContext;
  return { ctx, listeners };
}

const userMsg = (text: string): DshUserMessage => ({
  id: `m-${text.length}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
});
const enter = async (): Promise<DshPreStepDecision> => ({ kind: 'enter', messages: [] });

describe('§3.2 IDLE — O(1) short-circuit', () => {
  it('passes the pre-step through with no binding, no store and no tx, and no injected messages', async () => {
    const { repo, dshHome } = initRepo('berry-r4-idle-');
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const service = new BerrycodeServiceImpl(state);
    const { ctx, listeners } = mockCtx();
    const notices: string[] = [];
    attachPreStepGateBridge(ctx, { state, service, config: { dshHome }, notifyHuman: (_c, _a, _s, t) => notices.push(t) });
    const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
    const agent: DshAgent = { id: 'root-idle', sessionId: 's-idle', workspaceRoot: repo };
    const next = vi.fn(enter);
    expect(await preStep({ agent, messages: [userMsg('hello')], turn: 1, step: 1 }, next)).toEqual({ kind: 'enter', messages: [] });
    expect(await preStep({ agent, messages: [userMsg('hello again')], turn: 2, step: 3 }, next)).toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(2);
    expect(state.stores.size).toBe(0);
    expect(state.sessionToRun.size).toBe(0);
    expect(notices).toEqual([]);
  });

  it('passes through when the bound run has already closed to IDLE (no capsule, no reminder)', async () => {
    const { repo, dshHome } = initRepo('berry-r4-idle-bound-');
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const service = new BerrycodeServiceImpl(state);
    await executeBerryCommand('/berry build feature', { sessionId: 's-idle-bound', workspaceRoot: repo }, { state, service, config: { dshHome } });
    const binding = state.sessionToRun.get('s-idle-bound')!;
    const store = state.stores.get(binding.workspaceRoot)!;
    store.updateRunFields(binding.runId, { state: 'IDLE' });
    const { ctx, listeners } = mockCtx();
    const notices: string[] = [];
    attachPreStepGateBridge(ctx, { state, service, config: { dshHome }, notifyHuman: (_c, _a, _s, t) => notices.push(t) });
    const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
    const agent: DshAgent = { id: 'root-idle-bound', sessionId: 's-idle-bound', workspaceRoot: repo };
    const next = vi.fn(enter);
    expect(await preStep({ agent, messages: [userMsg('carry on')], turn: 1, step: 1 }, next)).toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([]);
  });
});

describe('§3.2 EXECUTING — no lease, no write', () => {
  function executingStore(withLease: boolean) {
    const { repo, dshHome, baseSha } = initRepo('berry-r4-exec-');
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome });
    state.stores.set(repo, store);
    store.createRun({
      runId: 'run-exec', workspaceRoot: repo, ownerSessionId: 's-exec', ownerPid: process.pid, leaseMs: 60_000, tier: 2,
      state: 'EXECUTING', originalObjective: 'Ship', baseCommitSha: baseSha,
    });
    if (withLease) {
      store.upsertUnits('run-exec', [{
        unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T', reqIds: [], dependsOn: [],
        allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null,
      }]);
      store.updateRunFields('run-exec', { activeUnitId: 'U-1' });
    }
    state.latchSessionRun('s-exec', 'run-exec', repo, 2);
    const deps: FirewallBridgeDeps = { state, dshHome };
    const write = (token: string) =>
      evaluateToolPreExecute({ token, name: 'write', arguments: { file_path: 'src/app.ts' }, sessionId: 's-exec', cwd: repo }, deps);
    return { write };
  }

  it('denies a production write with the no-lease reason while EXECUTING has no active unit, and allows it under a lease', async () => {
    const noLease = executingStore(false);
    const denied = await noLease.write('t-nolease');
    expect(denied?.kind).toBe('deny');
    expect(denied?.reason).toContain('R2_OUT_OF_LEASE');
    expect(denied?.info?.code).toBe('FIREWALL_BLOCKED');

    const leased = executingStore(true);
    expect(await leased.write('t-lease')).toBeUndefined();
  });
});

describe('§3.2 PAUSED — pause_reason persists', () => {
  it('pause_reason survives closing and reopening the store and drives the pre-step diagnostic reminder', async () => {
    const { repo, dshHome } = initRepo('berry-r4-paused-');
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const service = new BerrycodeServiceImpl(state);
    await executeBerryCommand('/berry build feature', { sessionId: 's-paused', workspaceRoot: repo }, { state, service, config: { dshHome } });
    const runId = state.sessionToRun.get('s-paused')!.runId;
    await executeBerryCommand('/berry pause', { sessionId: 's-paused', workspaceRoot: repo }, { state, service, config: { dshHome } });
    const first = state.stores.get(repo)!;
    expect(first.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({ state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });

    // Reopen from disk with a fresh store instance and a fresh runtime state (new process simulation).
    first.close();
    state.stores.delete(repo);
    const reopened = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome });
    const state2 = new BerrycodeRuntimeState();
    states.push(state2);
    state2.stores.set(repo, reopened);
    expect(reopened.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({ state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });

    state2.latchSessionRun('s-paused', runId, repo, 2);
    const service2 = new BerrycodeServiceImpl(state2);
    const { ctx, listeners } = mockCtx();
    attachPreStepGateBridge(ctx, { state: state2, service: service2, config: { dshHome }, notifyHuman: () => {} });
    const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
    const agent: DshAgent = { id: 'root-paused', sessionId: 's-paused', workspaceRoot: repo };
    // Diagnostic turn: step 1 keeps read-only tools, step 2 gets the reminder naming the persisted reason.
    expect(await preStep({ agent, messages: [userMsg('what happened?')], turn: 5, step: 1 }, enter)).toEqual({ kind: 'enter', messages: [] });
    const step2 = await preStep({ agent, messages: [userMsg('what happened?')], turn: 5, step: 2 }, enter);
    expect(step2.kind).toBe('enter');
    const text = JSON.stringify(step2.kind === 'enter' ? step2.messages : []);
    expect(text).toContain('[BERRYCODE PAUSED (HUMAN_PAUSE)]');
    expect(text).toContain(runId);
    expect(text).toContain('/berry resume');
  });
});

describe('§3.2 SCOPING — test allowlist + diff-guard', () => {
  it('allows only a brand-new test file and denies production/config writes while SCOPING', async () => {
    const { repo, dshHome, baseSha } = initRepo('berry-r4-scoping-');
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome });
    state.stores.set(repo, store);
    store.createRun({
      runId: 'run-scope', workspaceRoot: repo, ownerSessionId: 's-scope', ownerPid: process.pid, leaseMs: 60_000, tier: 2,
      state: 'SCOPING', originalObjective: 'Scope', baseCommitSha: baseSha,
    });
    state.latchSessionRun('s-scope', 'run-scope', repo, 2);
    const deps: FirewallBridgeDeps = { state, dshHome };
    const guard = (token: string, args: Record<string, unknown>) =>
      evaluateToolPreExecute({ token, name: 'write', arguments: args, sessionId: 's-scope', cwd: repo }, deps);
    expect(await guard('t-new-test', { file_path: 'tests/new.test.ts' })).toBeUndefined();
    for (const [token, args] of [
      ['t-src', { file_path: 'src/app.ts' }],
      ['t-config', { file_path: 'package.json' }],
      ['t-existing-test', { file_path: 'src/legacy.test.ts' }],
    ] as const) {
      const decision = await guard(token, args);
      expect(decision?.kind).toBe('deny');
      expect(decision?.reason).toContain('SCOPING');
    }
  });

  it('lock_plan runs the diff-guard over locked tests and rejects a focused test', async () => {
    const { repo } = initRepo('berry-r4-scope-lock-');
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const service = new BerrycodeServiceImpl(state);
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(repo, store);
    store.createRun({
      runId: 'run-lock', workspaceRoot: repo, ownerSessionId: 's-lock', ownerPid: process.pid, leaseMs: 60_000, tier: 2,
      state: 'SCOPING', originalObjective: 'Lock', baseCommitSha: '0'.repeat(40),
    });
    seedClosedClarification(store, 'run-lock');
    state.latchSessionRun('s-lock', 'run-lock', repo, 2);
    mkdirSync(join(repo, 'tests'));
    writeFileSync(join(repo, 'tests/a.test.ts'), "import { it } from 'vitest';\nit.only('x', () => {});\n");
    const defs = createBerryToolDefinitions(service, state);
    const res: DshToolResult = await defs.find((d) => d.name === 'berry_plan')!.execute(
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }],
        units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
        oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.ts'], lockedTestPaths: ['tests/a.test.ts'] }],
      },
      { token: 't-lock', name: 'berry_plan', arguments: {}, sessionId: 's-lock' },
    );
    expect(res.isError).toBe(true);
    const body = JSON.parse(String(res.content)) as Record<string, unknown>;
    expect(body.code).toBe('FIREWALL_BLOCKED');
    expect(String(body.detail)).toContain('FOCUSED_TEST@tests/a.test.ts');
    expect(store.runInShortTx((tx) => tx.getRun('run-lock'))?.state).toBe('SCOPING');
  });
});
