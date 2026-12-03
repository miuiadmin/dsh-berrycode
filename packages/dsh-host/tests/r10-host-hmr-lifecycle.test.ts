/**
 * V2-R10 host & HMR lifecycle regressions (written red first).
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveExternalDbPath, SqliteStateStore } from '@berrycode/engines';
import {
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  type DshHmrPluginFiber,
  type HmrRetainedBucket,
} from '../src/bridges/hmr-retainer.js';
import { executeBerryCommand } from '../src/commands.js';
import type { DshContext, DshSessionEvent, DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';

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
  suiteRoot = mkdtempSync(join(tmpdir(), 'berry-r10-host-'));
  const seed = join(suiteRoot, 'seed');
  mkdirSync(join(seed, 'src'), { recursive: true });
  mkdirSync(join(seed, 'forbidden'), { recursive: true });
  writeFileSync(join(seed, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  writeFileSync(join(seed, 'forbidden', 'secret.ts'), 'export const ng = 1;\n', 'utf8');
  const git = (args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: seed, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Test']);
  git(['config', 'user.email', 'berry@test.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
});

afterAll(() => {
  if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
});

const retainedCleanupKeys: string[] = [];

afterEach(() => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()!;
    env.state.disposeAllStores();
    rmSync(env.root, { recursive: true, force: true });
  }
  const retainer = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  while (retainedCleanupKeys.length > 0) {
    const key = retainedCleanupKeys.pop()!;
    const b = retainer?.get(key);
    if (b) {
      b.state.disposeAllStores();
      retainer?.delete(key);
    }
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

function seedRunOnDisk(
  repo: string,
  dshHome: string,
  opts: {
    readonly runId: string;
    readonly ownerSessionId: string;
    readonly ownerPid: number;
    readonly leaseMs: number;
    readonly state: 'PAUSED' | 'EXECUTING';
  },
): void {
  const store = SqliteStateStore.open({
    gitCommonDir: join(repo, '.git'),
    workspaceRoot: repo,
    dshHome,
    isPidAlive: () => false,
  });
  try {
    store.createRun({
      runId: opts.runId,
      workspaceRoot: repo,
      ownerSessionId: opts.ownerSessionId,
      ownerPid: opts.ownerPid,
      leaseMs: 60_000,
      tier: 2,
      state: opts.state,
      originalObjective: 'seed run',
      baseCommitSha: 'a'.repeat(40),
    });
    if (opts.state === 'PAUSED') {
      store.runInShortTx((tx) => {
        tx.appendEvent(
          opts.runId,
          'transition',
          JSON.stringify({
            event: 'pause_scoping',
            from: 'SCOPING',
            to: 'PAUSED',
            reason: 'HUMAN_PAUSE',
            pauseReason: 'HUMAN_PAUSE',
          }),
        );
        store.updateRunFields(opts.runId, { pauseReason: 'HUMAN_PAUSE' });
      });
    }
    if (opts.leaseMs <= 0) {
      store.runInShortTx(() => {
        store.updateRunFields(opts.runId, { leaseExpiresAt: 1 });
      });
    }
  } finally {
    store.close();
  }
}

describe('R10-1: supersedeLeftoverPausedRun & takeoverExpiredLease on expired-lease / dead-PID / restarted runs', () => {
  it('supersedes a leftover PAUSED run with expired lease on fresh host open instead of RUN_LOCKED_BY_OTHER_SESSION', async () => {
    const env = createEnv();
    seedRunOnDisk(env.repo, env.dshHome, {
      runId: 'run-exp-paused',
      ownerSessionId: 'old-sess',
      ownerPid: process.pid,
      leaseMs: -1_000,
      state: 'PAUSED',
    });

    const res = await executeBerryCommand(
      '/berry start fresh after expiry',
      { sessionId: 'new-sess', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(res.ok, res.text).toBe(true);
    expect(res.text).toContain('Started T2 run');
    const store = env.state.stores.get(env.repo)!;
    expect(store.runInShortTx((tx) => tx.getRun('run-exp-paused'))?.outcome).toBe('aborted');
    expect(store.getActiveRun(env.repo)?.ownerSessionId).toBe('new-sess');
  });

  it('supersedes a leftover PAUSED run with dead PID on fresh host open instead of RUN_LOCKED_BY_OTHER_SESSION', async () => {
    const env = createEnv();
    seedRunOnDisk(env.repo, env.dshHome, {
      runId: 'run-dead-paused',
      ownerSessionId: 'dead-sess',
      ownerPid: 999_997,
      leaseMs: 60_000,
      state: 'PAUSED',
    });

    const res = await executeBerryCommand(
      '/berry start fresh after crash',
      { sessionId: 'new-sess', workspaceRoot: env.repo },
      { state: env.state, service: env.service, config: { dshHome: env.dshHome } },
    );
    expect(res.ok, res.text).toBe(true);
    expect(res.text).toContain('Started T2 run');
    const store = env.state.stores.get(env.repo)!;
    expect(store.runInShortTx((tx) => tx.getRun('run-dead-paused'))?.outcome).toBe('aborted');
  });

  it('aborts own PAUSED run after host restart (store.ownerSessionOf is null) and own expired-lease EXECUTING run', async () => {
    const envRestart = createEnv();
    seedRunOnDisk(envRestart.repo, envRestart.dshHome, {
      runId: 'run-same-restart',
      ownerSessionId: 'sess-same',
      ownerPid: process.pid,
      leaseMs: 60_000,
      state: 'PAUSED',
    });

    const abortRestart = await executeBerryCommand(
      '/berry abort',
      { sessionId: 'sess-same', workspaceRoot: envRestart.repo },
      { state: envRestart.state, service: envRestart.service, config: { dshHome: envRestart.dshHome } },
    );
    expect(abortRestart.ok, abortRestart.text).toBe(true);
    expect(envRestart.state.stores.get(envRestart.repo)?.getActiveRun(envRestart.repo)).toBeNull();

    const envExp = createEnv();
    const deps = { state: envExp.state, service: envExp.service, config: { dshHome: envExp.dshHome } };
    const started = await executeBerryCommand('/berry active work', { sessionId: 'sess-exp', workspaceRoot: envExp.repo }, deps);
    expect(started.ok).toBe(true);
    const store = envExp.state.stores.get(envExp.repo)!;
    const runId = store.getActiveRun(envExp.repo)!.runId;
    store.runInShortTx(() => {
      store.updateRunFields(runId, { leaseExpiresAt: 1 });
    });

    const paused = await executeBerryCommand('/berry pause', { sessionId: 'sess-exp', workspaceRoot: envExp.repo }, deps);
    expect(paused.ok, paused.text).toBe(true);
    expect(store.getActiveRun(envExp.repo)?.state).toBe('PAUSED');
  });

  it('rejects /berry pause from another session on a LIVE EXECUTING run with valid lease', async () => {
    const env = createEnv();
    const store = SqliteStateStore.open({
      gitCommonDir: join(env.repo, '.git'),
      workspaceRoot: env.repo,
      dshHome: env.dshHome,
    });
    env.state.stores.set(env.repo, store);
    store.createRun({
      runId: 'run-live-exec',
      workspaceRoot: env.repo,
      ownerSessionId: 'sess-live',
      ownerPid: process.pid,
      leaseMs: 1_800_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'live exec',
      baseCommitSha: 'a'.repeat(40),
    });
    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };

    const stolen = await executeBerryCommand('/berry pause', { sessionId: 'sess-other', workspaceRoot: env.repo }, deps);
    expect(stolen.ok).toBe(false);
    expect(stolen.code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
    expect(store.getActiveRun(env.repo)?.state).toBe('EXECUTING');
  });
});

function createHmrHostHarness() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const effectCleanups: Array<() => void> = [];
  const services: Record<string, unknown> = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {}, get: () => undefined },
    systemPrompt: { context: () => () => {} },
    commands: { register: () => () => {} },
  };
  const ctx = {
    ...services,
    get: <T = unknown>(k: string): T | undefined => services[k] as T | undefined,
    inject: (deps: readonly string[], cb: (sub: DshContext) => void) => {
      if (deps.every((d) => d in services)) void cb(ctx);
      return () => {};
    },
    provide: () => {},
    on: (ev: string, fn: (...args: unknown[]) => unknown) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
      return () => {
        const cur = listeners.get(ev);
        const idx = cur ? cur.indexOf(fn) : -1;
        if (cur && idx >= 0) cur.splice(idx, 1);
      };
    },
    effect: (fn: () => (() => void) | void) => {
      const c = fn();
      if (typeof c === 'function') effectCleanups.push(c);
      return () => {};
    },
  } as unknown as DshContext;

  return {
    ctx,
    listeners,
    emitSync: (ev: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
    },
    runEffectCleanups: () => {
      for (const c of effectCleanups.splice(0)) c();
    },
  };
}

describe('R10-2: GitWorkspaceEngine retained across HMR apply() and cleared on removal', () => {
  it('retains gitEngine across HMR replacement + apply() v2 so job/settled reconciles & rolls back forbidden bg write', async () => {
    const env = createEnv();
    retainedCleanupKeys.push('dsh-berrycode');

    const mod1 = await import('../src/index.js');
    const host1 = createHmrHostHarness();
    mod1.apply(host1.ctx, { dshHome: env.dshHome });

    const bucket = acquireRetainedState('dsh-berrycode');
    const store = SqliteStateStore.open({
      gitCommonDir: join(env.repo, '.git'),
      workspaceRoot: env.repo,
      dshHome: env.dshHome,
    });
    bucket.state.stores.set(env.repo, store);
    const sid = 'sess-hmr-git';
    const runId = 'run-hmr-git';
    store.createRun({
      runId,
      workspaceRoot: env.repo,
      ownerSessionId: sid,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'retain gitEngine across HMR',
      baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repo, encoding: 'utf8' }).trim(),
    });
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Edit app', revisionIntroduced: 1 },
      { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
    ]);
    store.upsertUnits(runId, [{
      unitId: 'U-1',
      parentId: null,
      kind: 'task',
      seq: 1,
      wave: 1,
      isSketch: false,
      title: 'Edit app',
      reqIds: ['REQ-1'],
      dependsOn: [],
      allowedWriteGlobs: ['src/**'],
      retryRung: 0,
      status: 'in_progress',
      commitSha: null,
    }]);
    store.updateRunFields(runId, { activeUnitId: 'U-1' });
    bucket.state.latchSessionRun(sid, runId, env.repo, 2);

    const execHook = host1.listeners.get('tools/execute')![0] as (
      e: DshToolExecution,
      n: () => Promise<DshToolResult>,
    ) => Promise<DshToolResult>;
    const launch = await execHook(
      {
        token: 'tok-bg-hmr',
        name: 'bash',
        arguments: { command: 'echo bg-job', run_in_background: true },
        sessionId: sid,
        cwd: env.repo,
      },
      async () => ({ isError: false, content: 'started' }),
    );
    expect(launch.isError).not.toBe(true);
    expect(bucket.state.bgJobSnapshots.has('bg:tok-bg-hmr')).toBe(true);

    const gitSym = Symbol.for('dsh-berrycode.gitEngine');
    const engine1 = (bucket.state as unknown as Record<symbol, unknown>)[gitSym] as {
      mirrors?: Map<string, unknown>;
      heavyWalks?: Map<string, unknown>;
      dispatchLocks?: Map<string, unknown>;
    } | undefined;
    expect(engine1).toBeDefined();

    // HMR replacement + cross-ESM reload apply() v2
    host1.emitSync('internal/plugin', { uid: null, callback: mod1.apply, reason: 'replacement' } satisfies DshHmrPluginFiber);
    host1.runEffectCleanups();

    vi.resetModules();
    const mod2 = await import('../src/index.js');
    const host2 = createHmrHostHarness();
    mod2.apply(host2.ctx, { dshHome: env.dshHome });

    const engine2 = (bucket.state as unknown as Record<symbol, unknown>)[gitSym];
    expect(engine2).toBe(engine1);

    // Background job writes forbidden file and settles under v2
    writeFileSync(join(env.repo, 'forbidden', 'secret.ts'), 'pwned-across-hmr\n', 'utf8');
    host2.emitSync('session/event', {
      type: 'job/settled',
      sessionId: sid,
      jobId: 'job-bg-hmr',
      payload: { token: 'tok-bg-hmr' },
    } satisfies DshSessionEvent);

    await vi.waitFor(() => {
      expect(bucket.state.activeBackgroundWriters.get(runId)?.size ?? 0).toBe(0);
    });
    expect(readFileSync(join(env.repo, 'forbidden', 'secret.ts'), 'utf8')).toBe('export const ng = 1;\n');
    const fwEvents = store.listEvents(runId).filter((e) => e.kind === 'firewall_block');
    expect(fwEvents.length).toBeGreaterThan(0);
    expect(JSON.stringify(fwEvents)).toContain('R2_NON_GOAL');
    expect(JSON.stringify(fwEvents)).not.toContain('Pre-dispatch mirror missing/evicted');

    // True plugin removal clears retained gitEngine maps and deletes its Symbol.for slot
    engine1!.dispatchLocks?.set('stale-lock', '/tmp/fake.lock');
    host2.emitSync('internal/plugin', { uid: null, callback: mod2.apply, reason: 'removal' } satisfies DshHmrPluginFiber);
    host2.runEffectCleanups();
    expect(engine1!.mirrors?.size).toBe(0);
    expect(engine1!.heavyWalks?.size).toBe(0);
    expect(engine1!.dispatchLocks?.size).toBe(0);
    expect((bucket.state as unknown as Record<symbol, unknown>)[gitSym]).toBeUndefined();
  });
});

describe('R10-3: getStore catches ControlPlaneTamperedError and SQLite corruption on open', () => {
  it('returns CONTROL_PLANE_TAMPERED (never throws) for /berry <obj>, status, pause, abort, and berry_plan(start) when state.db is corrupt bytes on disk', async () => {
    const env = createEnv();
    const { dbPath } = resolveExternalDbPath(join(env.repo, '.git'), env.dshHome);
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, 'not a valid sqlite database file\n', 'utf8');

    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const ctx = { sessionId: 'sess-corrupt', workspaceRoot: env.repo };
    for (const cmd of ['/berry build feature', '/berry status', '/berry pause', '/berry abort']) {
      const res = await executeBerryCommand(cmd, ctx, deps);
      expect(res.ok, cmd).toBe(false);
      expect(res.code, cmd).toBe('CONTROL_PLANE_TAMPERED');
    }

    const defs = createBerryToolDefinitions(env.service, env.state, {
      bootstrapPlanTool: () => true,
      commandDeps: () => ({ config: { dshHome: env.dshHome } }),
    });
    const planTool = defs.find((d) => d.name === 'berry_plan')!;
    const toolRes = await planTool.execute(
      { action: 'start', objective: 'build feature' },
      { token: 'tok-plan-corrupt', name: 'berry_plan', arguments: {}, sessionId: 'sess-corrupt', cwd: env.repo },
    );
    expect(toolRes.isError).toBe(true);
    expect(JSON.parse(String(toolRes.content))).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
  });

  it('returns CONTROL_PLANE_TAMPERED (never throws) when state.db is tampered on disk before first open', async () => {
    const env = createEnv();
    seedRunOnDisk(env.repo, env.dshHome, {
      runId: 'run-tampered-disk',
      ownerSessionId: 'old-sess',
      ownerPid: process.pid,
      leaseMs: 60_000,
      state: 'PAUSED',
    });
    const { dbPath } = resolveExternalDbPath(join(env.repo, '.git'), env.dshHome);
    const rogue = new DatabaseSync(dbPath);
    try {
      rogue.prepare("UPDATE runs SET state='EXECUTING' WHERE run_id='run-tampered-disk'").run();
    } finally {
      rogue.close();
    }

    const deps = { state: env.state, service: env.service, config: { dshHome: env.dshHome } };
    const ctx = { sessionId: 'sess-tamp-open', workspaceRoot: env.repo };
    for (const cmd of ['/berry build feature', '/berry status', '/berry pause', '/berry abort']) {
      const res = await executeBerryCommand(cmd, ctx, deps);
      expect(res.ok, cmd).toBe(false);
      expect(res.code, cmd).toBe('CONTROL_PLANE_TAMPERED');
    }

    const defs = createBerryToolDefinitions(env.service, env.state, {
      bootstrapPlanTool: () => true,
      commandDeps: () => ({ config: { dshHome: env.dshHome } }),
    });
    const planTool = defs.find((d) => d.name === 'berry_plan')!;
    const toolRes = await planTool.execute(
      { action: 'start', objective: 'build feature' },
      { token: 'tok-plan-tamp', name: 'berry_plan', arguments: {}, sessionId: 'sess-tamp-open', cwd: env.repo },
    );
    expect(toolRes.isError).toBe(true);
    expect(JSON.parse(String(toolRes.content))).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
  });
});
