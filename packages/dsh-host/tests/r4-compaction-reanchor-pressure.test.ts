/**
 * Plan §3.1 compaction row: `session/event(compaction/end)` re-anchors the active run into the fresh context on the
 * next `agent/pre-step` (exactly once), and `tokenMeter.contextPressure() >= contextPressureHandoffPct` (default 0.7)
 * writes one `events(kind='checkpoint')` per run per compaction epoch. Driven through the full `apply()` host.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HmrRetainedBucket } from '../src/bridges/hmr-retainer.js';
import {
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  apply,
  name,
  type DshAgent,
  type DshContext,
  type DshPluginConfig,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshSessionEvent,
} from '../src/index.js';

type PreStep = (p: DshPreStepPayload, n: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;

const tempDirs: string[] = [];

afterEach(() => {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(name);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(name);
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTmpGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(join(dir, 't.test.mjs'), 'export {};\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

interface Host {
  readonly ctx: DshContext;
  readonly listeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  readonly commands: Array<Record<string, unknown>>;
}

function createMockHost(services: Record<string, unknown>): Host {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commands: Array<Record<string, unknown>> = [];
  const registry: Record<string, unknown> = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {}, get: () => undefined },
    systemPrompt: { context: () => () => {}, section: () => () => {} },
    commands: {
      register: (def: Record<string, unknown>) => {
        commands.push(def);
        return () => {};
      },
    },
    ...services,
  };
  const ctx = {
    ...registry,
    get: (svc: string) => registry[svc],
    inject: (deps: readonly string[], cb: () => void) => {
      if (deps.every((d) => d in registry)) void cb(ctx);
      return () => {};
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      return () => {};
    },
    plugin: () => undefined,
    effect: (fn: () => unknown) => {
      const cleanup = fn();
      return typeof cleanup === 'function' ? (cleanup as () => void) : () => {};
    },
  };
  return { ctx: ctx as unknown as DshContext, listeners, commands };
}

async function setup(prefix: string, pressure: number | null, config: DshPluginConfig = {}) {
  const repo = makeTmpGitRepo(prefix);
  const dshHome = mkdtempSync(join(tmpdir(), `${prefix}-home-`));
  tempDirs.push(dshHome);
  const sid = `s-${prefix}`;
  const agent: DshAgent = { id: `a-${prefix}`, sessionId: sid, workspaceRoot: repo, session: { id: sid, header: { cwd: repo } } };
  const pressureCalls: unknown[] = [];
  const host = createMockHost({
    goals: { create: vi.fn(async () => ({ id: 'g1', revision: 1 })), update: vi.fn(async () => {}) },
    agents: { get: () => undefined, list: () => [], bySession: (s: string) => (s === sid ? agent : undefined) },
    ...(pressure === null
      ? {}
      : { tokenMeter: { contextPressure: (session: unknown) => (pressureCalls.push(session), Promise.resolve(pressure)) } }),
  });
  apply(host.ctx, { dshHome, ...config });
  const bucket = acquireRetainedState(name);
  const berry = host.commands.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
  expect(await berry.execute({ sessionId: sid, workspaceRoot: repo }, 'Compaction run')).toContain('Started T2 run');
  const runId = bucket.state.sessionToRun.get(sid)!.runId;
  const store = bucket.state.stores.get(repo)!;
  const emit = (event: DshSessionEvent) => {
    for (const fn of [...(host.listeners.get('session/event') ?? [])]) fn(event);
  };
  const preStep = host.listeners.get('agent/pre-step')![0]! as PreStep;
  const step = async (turn: number) => {
    const next = vi.fn(async (): Promise<DshPreStepDecision> => ({ kind: 'enter', messages: [] }));
    const decision = await preStep({ agent, messages: [], turn, step: 1 }, next);
    return { decision, next };
  };
  const checkpoints = () =>
    store
      .listEvents(runId)
      .filter((e) => e.kind === 'checkpoint')
      .map((e) => e.payloadJson);
  return { repo, runId, store, emit, step, checkpoints, pressureCalls, bucket, sid };
}

describe('§3.1 compaction/end single re-anchor', () => {
  it('re-injects the brief exactly once on the first pre-step after compaction/end and never without it', async () => {
    const h = await setup('berry-r4-anchor-', null);

    // Without compaction the pre-step passes the downstream decision through untouched.
    expect(await h.step(1)).toMatchObject({ decision: { kind: 'enter', messages: [] } });

    h.emit({ type: 'compaction/end', sessionId: h.sid, payload: {} } as unknown as DshSessionEvent);
    expect(h.bucket.state.compactionReanchorRuns.has(h.runId)).toBe(true);

    const first = await h.step(2);
    expect(first.next).toHaveBeenCalledTimes(1);
    expect(first.decision.kind).toBe('enter');
    const injected = first.decision.kind === 'enter' ? first.decision.messages : [];
    expect(injected).toHaveLength(1);
    const text = JSON.stringify(injected[0]);
    expect(text).toContain('[BERRYCODE POST-COMPACTION REANCHOR]');
    expect(text).toContain(`run=${h.runId}`);
    expect(text).toContain('tier=T2');
    expect(text).toContain('state=SCOPING');
    expect(injected[0]?.source).toEqual({ kind: 'dsh-berrycode' });

    // Single-shot: the next pre-step of the same run injects nothing more.
    const second = await h.step(3);
    expect(second.decision).toEqual({ kind: 'enter', messages: [] });
    expect(h.bucket.state.compactionReanchorRuns.has(h.runId)).toBe(false);
  });

  it('ignores compaction/end payloads that carry an error (no fresh context to anchor into)', async () => {
    const h = await setup('berry-r4-anchor-err-', null);
    h.emit({ type: 'compaction/end', sessionId: h.sid, payload: { error: 'summarizer failed' } } as unknown as DshSessionEvent);
    expect(h.bucket.state.compactionReanchorRuns.has(h.runId)).toBe(false);
    expect(await h.step(1)).toMatchObject({ decision: { kind: 'enter', messages: [] } });
  });
});

const usage = (messageId: string, sessionId: string) =>
  ({ type: 'assistant/message', sessionId, usage: { uncachedInput: 40, output: 10 }, payload: { messageId, costUsd: 0.01 } }) as unknown as DshSessionEvent;

describe('§3.1 context-pressure handoff checkpoint', () => {
  it('writes one checkpoint event at pressure >= 0.7 and latches until the next compaction/end', async () => {
    const h = await setup('berry-r4-pressure-', 0.72);
    expect(h.checkpoints()).toEqual([]);
    const usageEvent = (dedup: string) =>
      ({
        type: 'assistant/message', sessionId: h.sid, usage: { uncachedInput: 40, output: 10 },
        payload: { messageId: dedup, costUsd: 0.01 },
      }) as unknown as DshSessionEvent;
    h.emit(usageEvent('turn-1'));
    await vi.waitFor(() => expect(h.checkpoints()).toHaveLength(1));
    expect(JSON.parse(h.checkpoints()[0]!)).toMatchObject({ kind: 'context_pressure_handoff', ratio: 0.72, threshold: 0.7 });
    expect(h.pressureCalls).toHaveLength(1);

    // Latched: a second usage event in the same compaction epoch does not write another checkpoint.
    h.emit(usageEvent('turn-2'));
    await vi.waitFor(() => expect(h.pressureCalls).toHaveLength(2));
    expect(h.checkpoints()).toHaveLength(1);

    // compaction/end clears the latch: the next pressured usage writes a fresh checkpoint.
    h.emit({ type: 'compaction/end', sessionId: h.sid, payload: {} } as unknown as DshSessionEvent);
    h.emit(usageEvent('turn-3'));
    await vi.waitFor(() => expect(h.checkpoints()).toHaveLength(2));
    h.step(2); // consume the re-anchor mark so the afterEach cleanup has nothing pending
  });

  it('writes nothing below the default threshold and honours contextPressureHandoffPct', async () => {
    const low = await setup('berry-r4-pressure-low-', 0.69);
    low.emit(usage('m1', low.sid));
    await vi.waitFor(() => expect(low.pressureCalls).toHaveLength(1));
    expect(low.checkpoints()).toEqual([]);

    // V2-R6: plugin config is pinned per run generation; a different config only reaches a run started after the earlier ones ended.
    acquireRetainedState(name).state.sessionToRun.clear();
    const custom = await setup('berry-r4-pressure-cfg-', 0.5, { contextPressureHandoffPct: 0.5 });
    custom.emit(usage('m1', custom.sid));
    await vi.waitFor(() => expect(custom.checkpoints()).toHaveLength(1));
    expect(JSON.parse(custom.checkpoints()[0]!)).toMatchObject({ kind: 'context_pressure_handoff', ratio: 0.5, threshold: 0.5 });
  });
});
