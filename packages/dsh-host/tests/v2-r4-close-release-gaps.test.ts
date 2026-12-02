/**
 * V2-R4 (R3 residuals 3/4/5): close / cancel / abort must not proceed past in-flight background writers or a pending
 * rollback, a settled event must stay scoped to its emitting run, and cancel failures must keep the writer registered.
 *
 * Red-team defects pinned here:
 * - `#releaseUnreferencedRunState` dropped the run's writer registration BEFORE the F4 releaser ran, so the releaser's
 *   "writers still registered" half was vacuous and `/berry cancel|abort` never cancelled the jobs (the hook looked the
 *   writers up after they had been deleted).
 * - `/berry cancel` transitioned to IDLE with writers in flight (close/submit_unit were gated, cancel was not).
 * - `job/settled` keys were derived from the event alone and `settleWriters` removed them from EVERY run.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PreDispatchSnapshot } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshAgent, DshContext, DshToolExecution } from '../src/dsh-types.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  cancelRunBackgroundWriters,
  executeBerryCommand,
  handleJobSettledEvent,
  type CommandDeps,
} from '../src/index.js';
import { createBerryToolDefinitions } from '../src/tools.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function initRepo(): { repo: string; dshHome: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r4-close-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repo, dshHome: join(dir, 'dsh') };
}

const snapshot = (): PreDispatchSnapshot => ({ denyAllWrites: false } as never);

function registerWriter(state: BerrycodeRuntimeState, runId: string, workspaceRoot: string, key: string, snap: PreDispatchSnapshot | null = snapshot()): void {
  if (snap) state.bgJobSnapshots.set(key, { runId, workspaceRoot, snapshot: snap });
  state.activeBackgroundWriters.set(runId, new Set([...(state.activeBackgroundWriters.get(runId) ?? []), key]));
}

async function setup(sessionId = 's-r4') {
  const { repo, dshHome } = initRepo();
  const state = new BerrycodeRuntimeState();
  const service = new BerrycodeServiceImpl(state);
  const deps: CommandDeps = { state, service, config: { dshHome } };
  const exec = (text: string) => executeBerryCommand(text, { sessionId, workspaceRoot: repo }, deps);
  await exec('/berry build feature');
  const binding = state.sessionToRun.get(sessionId)!;
  const store = state.stores.get(binding.workspaceRoot)!;
  const row = () =>
    store.runInShortTx((tx) => {
      const r = tx.getRun(binding.runId)!;
      return { state: r.state, pauseReason: r.pauseReason ?? null };
    });
  return { repo, state, service, deps, exec, binding, store, row, sessionId };
}

/**
 * The firewall bridge's releaser shape (`settleBackgroundJobs` + the F4 callback): snapshot keys are reconciled, keys
 * without a snapshot are plain writers that settle immediately; then no leftover snapshot AND no registered writer.
 */
function firewallShapedReleaser(state: BerrycodeRuntimeState): (runId: string, keys: readonly string[]) => Promise<boolean> {
  return async (rid, keys) => {
    for (const k of keys) {
      if (state.bgJobSnapshots.has(k)) state.bgJobSnapshots.delete(k);
      state.settleWriters([k]);
    }
    const leftovers = [...state.bgJobSnapshots.values()].some((v) => v.runId === rid);
    return !leftovers && (state.activeBackgroundWriters.get(rid)?.size ?? 0) === 0;
  };
}

describe('§3.2 release: the run releaser sees the writers that are still registered', () => {
  it('hands snapshot keys AND snapshot-less writer ids to the releaser while they are still registered', async () => {
    const h = await setup();
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:1');
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'pty:7', null);
    const seen: { keys: readonly string[]; writers: number }[] = [];
    h.state.registerRunReleaser(async (rid, keys) => {
      seen.push({ keys, writers: h.state.activeBackgroundWriters.get(rid)?.size ?? 0 });
      h.state.settleWriters(keys);
      return true;
    });
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    expect(seen).toEqual([{ keys: ['bg:1', 'pty:7'], writers: 2 }]);
    expect(h.state.activeBackgroundWriters.has(h.binding.runId)).toBe(false);
    expect(h.row().pauseReason).toBeNull();
  });

  it('a writer that outlives the reconcile (job still running) is unreconciled -> PAUSED(CONTROL_PLANE_TAMPERED)', async () => {
    const h = await setup();
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:1');
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:2');
    // The reconcile settles bg:1 (has a snapshot) but bg:2 is still running and never settles.
    h.state.registerRunReleaser(async (rid, keys) => {
      h.state.bgJobSnapshots.delete('bg:1');
      h.state.settleWriters(keys.filter((k) => k === 'bg:1'));
      const leftovers = [...h.state.bgJobSnapshots.values()].some((v) => v.runId === rid);
      return !leftovers && (h.state.activeBackgroundWriters.get(rid)?.size ?? 0) === 0;
    });
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    expect(h.row()).toEqual({ state: 'PAUSED', pauseReason: 'CONTROL_PLANE_TAMPERED' });
    expect(() => SqliteStateStore.open({ dbPath: h.store.dbPath, readOnly: true }).close()).not.toThrow();
  });

  it('releases cleanly when the reconcile settles every snapshot and writer', async () => {
    const h = await setup();
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:1');
    h.state.registerRunReleaser(firewallShapedReleaser(h.state));
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    expect(h.row().state).toBe('SCOPING');
    expect(h.row().pauseReason).toBeNull();
    expect(h.state.activeBackgroundWriters.has(h.binding.runId)).toBe(false);
  });
});

describe('§3.2 /berry cancel|abort with in-flight writers', () => {
  it('cancel is refused with BACKGROUND_JOB_ACTIVE while a writer is registered; run and session stay intact', async () => {
    const h = await setup();
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:1');
    const res = await h.exec('/berry cancel');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('BACKGROUND_JOB_ACTIVE');
    expect(h.row().state).toBe('SCOPING');
    expect(h.state.sessionToRun.get(h.sessionId)?.runId).toBe(h.binding.runId);
    expect([...(h.state.activeBackgroundWriters.get(h.binding.runId) ?? [])]).toEqual(['bg:1']);
  });

  it('cancel is refused with FIREWALL_BLOCKED while a firewall rollback is pending', async () => {
    const h = await setup();
    h.state.pendingFirewallRollbacks.set(h.binding.runId, 1);
    const res = await h.exec('/berry cancel');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('FIREWALL_BLOCKED');
    expect(h.row().state).toBe('SCOPING');
  });

  it('abort still proceeds: the hook sees the registered writers (so jobs get cancelled) and the reconcile finishes before the command returns', async () => {
    const h = await setup();
    await h.exec('/berry pause');
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:1');
    const order: string[] = [];
    let writersAtHook: string[] = [];
    h.state.registerRunReleaser(async (rid, keys) => {
      order.push('releaser');
      const ok = await firewallShapedReleaser(h.state)(rid, keys);
      h.state.settleWriters(keys);
      return ok;
    });
    const deps: CommandDeps = {
      ...h.deps,
      hooks: {
        onAbort: async () => {
          order.push('abort-hook');
          writersAtHook = [...(h.state.activeBackgroundWriters.get(h.binding.runId) ?? [])];
          // The cancelled job reports job/settled before the hook returns.
          h.state.settleWriters(['bg:1']);
        },
      },
    };
    const res = await executeBerryCommand('/berry abort', { sessionId: h.sessionId, workspaceRoot: h.repo }, deps);
    expect(res.ok).toBe(true);
    expect(writersAtHook).toEqual(['bg:1']);
    expect(order).toEqual(['abort-hook', 'releaser']);
    expect(h.row().state).toBe('IDLE');
    // The command awaited the reconcile: nothing is left pending and the snapshots are gone.
    await h.state.awaitRunReleased(h.binding.runId);
    expect([...h.state.bgJobSnapshots.values()].some((v) => v.runId === h.binding.runId)).toBe(false);
    expect(h.state.activeBackgroundWriters.has(h.binding.runId)).toBe(false);
  });
});

describe('§3.2 pin: berry_step close is blocked by an in-flight writer or a pending rollback', () => {
  function toolHarness() {
    const { repo, dshHome } = initRepo();
    const sessionId = 's-close';
    const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    const service = new BerrycodeServiceImpl(state);
    const store = SqliteStateStore.open({ dbPath: join(dshHome, 'state.db'), workspaceRoot: repo });
    state.stores.set(repo, store);
    state.latchSessionRun(sessionId, 'run-close', repo, 2);
    store.createRun({
      runId: 'run-close',
      workspaceRoot: repo,
      ownerSessionId: sessionId,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'VERIFYING',
      originalObjective: 'close gate',
      baseCommitSha: '0'.repeat(40),
    });
    store.runInShortTx((tx) =>
      tx.appendEvent('run-close', 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'VERIFYING' })),
    );
    const exec = (args: Record<string, unknown>): DshToolExecution => ({
      token: 't',
      callId: 't',
      name: 'berry_step',
      arguments: args,
      sessionId,
      agent: { id: 'a', sessionId },
    });
    const defs = createBerryToolDefinitions(service, state);
    const close = defs.find((d) => d.name === 'berry_step')!;
    return { state, store, call: (args: Record<string, unknown>) => close.execute(args, exec(args)) };
  }

  it('BACKGROUND_JOB_ACTIVE with a registered writer, FIREWALL_BLOCKED with a pending rollback; the run stays VERIFYING', async () => {
    const h = toolHarness();
    registerWriter(h.state, 'run-close', '/ws', 'bg:1');
    const blocked = JSON.parse((await h.call({ action: 'close', finalSummary: 'x' })).content as string) as { ok: boolean; code: string };
    expect(blocked).toMatchObject({ ok: false, code: 'BACKGROUND_JOB_ACTIVE' });
    h.state.activeBackgroundWriters.delete('run-close');
    h.state.pendingFirewallRollbacks.set('run-close', 1);
    const pending = JSON.parse((await h.call({ action: 'close', finalSummary: 'x' })).content as string) as { ok: boolean; code: string };
    expect(pending).toMatchObject({ ok: false, code: 'FIREWALL_BLOCKED' });
    const row = new DatabaseSync(h.store.dbPath, { readOnly: true }).prepare("SELECT state FROM runs WHERE run_id='run-close'").get() as { state: string };
    expect(row.state).toBe('VERIFYING');
    h.state.disposeAllStores();
  });
});

describe('V2-R4 item 4: a job/settled event is scoped to the emitting run/session', () => {
  interface Rig {
    readonly h: Awaited<ReturnType<typeof setup>>;
    readonly sA: string;
    readonly sB: string;
    readonly runB: string;
    readonly reconcileCalls: string[];
    readonly settled: (sessionId: string | undefined, jobId: string) => void;
  }

  async function twoRunRig(): Promise<Rig> {
    const h = await setup('s-a');
    const sB = 's-b';
    const wsB = join(h.repo, '..', 'ws-b');
    mkdirSync(wsB, { recursive: true });
    for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'T'], ['config', 'user.email', 't@x.local']]) {
      execFileSync('git', args, { cwd: wsB, stdio: 'ignore' });
    }
    await executeBerryCommand('/berry build other', { sessionId: sB, workspaceRoot: wsB }, h.deps);
    const runB = h.state.sessionToRun.get(sB)!.runId;
    const engine = new GitWorkspaceEngine();
    // Real pre-dispatch snapshots so the own-job reconcile below runs the real post-dispatch diff on a clean tree.
    const snapA = await engine.capturePreDispatchSnapshot(h.binding.workspaceRoot, []);
    const snapB = await engine.capturePreDispatchSnapshot(wsB, []);
    registerWriter(h.state, h.binding.runId, h.binding.workspaceRoot, 'bg:job-a', snapA);
    registerWriter(h.state, runB, wsB, 'bg:job-b', snapB);
    const reconcileCalls: string[] = [];
    const reconcile = engine.reconcilePostDispatch.bind(engine);
    const gitEngine = {
      ...engine,
      reconcilePostDispatch: (input: Parameters<typeof reconcile>[0]) => {
        reconcileCalls.push(input.repoRoot);
        return reconcile(input);
      },
    } as unknown as GitWorkspaceEngine;
    const helpers = { state: h.state, service: h.service, gitEngine, ctx: { get: () => undefined } as unknown as DshContext };
    const settled = (sessionId: string | undefined, jobId: string) =>
      handleJobSettledEvent(helpers, { type: 'job/settled', sessionId, jobId, payload: { jobId } });
    return { h, sA: 's-a', sB, runB, reconcileCalls, settled };
  }

  it('a settled event from run A carrying run B\'s jobId neither unregisters B\'s writer nor reconciles B\'s snapshot', async () => {
    const r = await twoRunRig();
    r.settled(r.sA, 'job-b');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.h.state.bgJobSnapshots.has('bg:job-b')).toBe(true);
    expect([...(r.h.state.activeBackgroundWriters.get(r.runB) ?? [])]).toEqual(['bg:job-b']);
    expect(r.reconcileCalls).toEqual([]);
    expect([...(r.h.state.activeBackgroundWriters.get(r.h.binding.runId) ?? [])]).toEqual(['bg:job-a']);
  });

  it('an unknown jobId is ignored: nothing unregistered, nothing reconciled', async () => {
    const r = await twoRunRig();
    r.settled(r.sA, 'nope');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.reconcileCalls).toEqual([]);
    expect(r.h.state.bgJobSnapshots.has('bg:job-b')).toBe(true);
    expect([...(r.h.state.activeBackgroundWriters.get(r.runB) ?? [])]).toEqual(['bg:job-b']);
    expect([...(r.h.state.activeBackgroundWriters.get(r.h.binding.runId) ?? [])]).toEqual(['bg:job-a']);
  });

  it('a settled event from a session without a run binding cannot touch any run', async () => {
    const r = await twoRunRig();
    r.settled('s-unbound', 'job-b');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.reconcileCalls).toEqual([]);
    expect(r.h.state.bgJobSnapshots.has('bg:job-b')).toBe(true);
    expect([...(r.h.state.activeBackgroundWriters.get(r.runB) ?? [])]).toEqual(['bg:job-b']);
  });

  it('a settled event for the emitting run\'s own job reconciles its snapshot and releases its writer', async () => {
    const r = await twoRunRig();
    r.settled(r.sA, 'job-a');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.reconcileCalls).toEqual([r.h.binding.workspaceRoot]);
    expect(r.h.state.pendingFirewallRollbacks.get(r.h.binding.runId) ?? 0).toBe(0);
    expect(r.h.state.bgJobSnapshots.has('bg:job-a')).toBe(false);
    expect(r.h.state.activeBackgroundWriters.get(r.h.binding.runId)?.size ?? 0).toBe(0);
    expect(r.h.state.bgJobSnapshots.has('bg:job-b')).toBe(true);
  });
});

describe('V2-R4 item 5: cancel failure paths keep the writer registered and the snapshot reconcilable', () => {
  function cancelRig(cancel: (id: string) => Promise<void> | void) {
    const state = new BerrycodeRuntimeState();
    state.latchSessionRun('s-j', 'run-j', '/tmp/ws-j', 2);
    registerWriter(state, 'run-j', '/tmp/ws-j', 'bg:job-1');
    const attempts: string[] = [];
    const jobs = { cancel: (id: string) => { attempts.push(id); return cancel(id); } };
    const agentCtx = { get: (n: string) => (n === 'jobs' ? jobs : undefined) };
    const agent = { id: 'a', sessionId: 's-j', ctx: agentCtx } as unknown as DshAgent;
    const ctx = { get: () => undefined } as unknown as DshContext;
    const run = () => cancelRunBackgroundWriters(ctx, state, 'run-j', (_a, sid) => (sid === 's-j' ? agent : undefined));
    return { state, attempts, run };
  }
  const drain = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('cancel throwing (job already gone) leaves writer + snapshot registered; the next settled event still reconciles', async () => {
    const r = cancelRig(() => {
      throw new Error('no such job');
    });
    await r.run();
    expect(r.attempts).toEqual(['job-1']);
    expect([...(r.state.activeBackgroundWriters.get('run-j') ?? [])]).toEqual(['bg:job-1']);
    expect(r.state.bgJobSnapshots.has('bg:job-1')).toBe(true);
  });

  it('cancel rejecting with a gone-process error leaves writer + snapshot registered', async () => {
    const r = cancelRig(() => Promise.reject(new Error('process already exited')));
    await r.run();
    await drain();
    expect([...(r.state.activeBackgroundWriters.get('run-j') ?? [])]).toEqual(['bg:job-1']);
    expect(r.state.bgJobSnapshots.has('bg:job-1')).toBe(true);
  });

  it('cancel that never settles times out instead of hanging the pause/abort path; writer + snapshot stay registered', async () => {
    const r = cancelRig(() => new Promise<void>(() => undefined));
    const hung = drain().then(() => new Promise((resolve) => setTimeout(() => resolve('hung'), 3_000)));
    const res = await Promise.race([r.run().then(() => 'returned'), hung]);
    expect(res).toBe('returned');
    expect([...(r.state.activeBackgroundWriters.get('run-j') ?? [])]).toEqual(['bg:job-1']);
    expect(r.state.bgJobSnapshots.has('bg:job-1')).toBe(true);
  });

  it('a successful cancel does not drop the snapshot either: only job/settled reconciles it', async () => {
    const r = cancelRig(() => undefined);
    await r.run();
    expect(r.state.bgJobSnapshots.has('bg:job-1')).toBe(true);
    expect([...(r.state.activeBackgroundWriters.get('run-j') ?? [])]).toEqual(['bg:job-1']);
  });
});
