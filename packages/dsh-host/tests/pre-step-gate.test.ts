import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mintOutOfBandAuthToken } from '@berrycode/engines';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  attachPreStepGateBridge,
  executeBerryCommand,
  pauseRunInStore,
  type DshAgent,
  type DshContext,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshUserMessage,
} from '../src/index.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

type PreStep = (p: DshPreStepPayload, n: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;

function initRepo(): { repo: string; dshHome: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-prestep-'));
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

function repoHashOf(repo: string): string {
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo }).toString().trim();
  return createHash('sha256').update(realpathSync(resolve(repo, common))).digest('hex').slice(0, 16);
}

const userMsg = (text: string): DshUserMessage => ({
  id: `m-${text.length}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

async function setup() {
  const { repo, dshHome } = initRepo();
  const state = new BerrycodeRuntimeState();
  const service = new BerrycodeServiceImpl(state);
  await executeBerryCommand('/berry build feature', { sessionId: 's-ps', workspaceRoot: repo }, { state, service, config: { dshHome } });
  const binding = state.sessionToRun.get('s-ps')!;
  const store = state.stores.get(binding.workspaceRoot)!;
  const listeners = new Map<string, ((...a: unknown[]) => unknown)[]>();
  const ctx = {
    on: (ev: string, fn: (...a: unknown[]) => unknown) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      return () => {};
    },
    get: () => undefined,
  } as unknown as DshContext;
  const notices: string[] = [];
  const dispose = attachPreStepGateBridge(ctx, {
    state,
    service,
    config: { dshHome },
    notifyHuman: (_c, _a, _s, text) => {
      notices.push(text);
    },
  });
  const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
  const agent: DshAgent = { id: 'root-ps', sessionId: 's-ps', workspaceRoot: repo };
  return { repo, dshHome, state, service, binding, store, preStep, agent, notices, dispose };
}

describe('pre-step gate control input', () => {
  it('throws the sanitized tamper error for /berry commands other than status|abort under CONTROL_PLANE_TAMPERED', async () => {
    const h = await setup();
    await executeBerryCommand('/berry pause', { sessionId: 's-ps', workspaceRoot: h.repo }, { state: h.state, service: h.service, config: { dshHome: h.dshHome } });
    h.store.updateRunFields(h.binding.runId, { pauseReason: 'CONTROL_PLANE_TAMPERED' });
    const next = async (): Promise<DshPreStepDecision> => ({ kind: 'enter', messages: [] });
    await expect(h.preStep({ agent: h.agent, messages: [userMsg('/berry amend widen scope')], turn: 1, step: 0 }, next)).rejects.toThrow(
      /CONTROL_PLANE_TAMPERED/,
    );
    const status = await h.preStep({ agent: h.agent, messages: [userMsg('/berry status')], turn: 2, step: 0 }, next);
    expect(status).toEqual({ kind: 'enter', messages: [] });
    h.dispose();
    h.store.close();
  });

  it('surfaces control-command results to the human as a host notice, not as model messages', async () => {
    const h = await setup();
    const decision = await h.preStep(
      { agent: h.agent, messages: [userMsg('/berry status')], turn: 1, step: 0 },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(decision).toEqual({ kind: 'enter', messages: [] });
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain(h.binding.runId);
    h.dispose();
    h.store.close();
  });

  it('consumes an out-of-band auth token sent as the whole message, reports the result, and never forwards the token', async () => {
    const h = await setup();
    const minted = mintOutOfBandAuthToken({ dshHome: h.dshHome, repoHash: repoHashOf(h.repo), runId: h.binding.runId, action: 'pause' });
    // V2-R3 S3: only an exact-token message is consumed (an embedded token is rejected, see v2-r3-state-token-hardening).
    const decision = await h.preStep(
      { agent: h.agent, messages: [userMsg(minted.token)], turn: 1, step: 0 },
      async () => ({ kind: 'enter', messages: [userMsg(minted.token)] }),
    );
    expect(JSON.stringify(decision)).not.toContain(minted.token);
    expect(h.notices).toHaveLength(1);
    expect(h.notices.join('\n')).not.toContain(minted.token);
    const run = h.store.runInShortTx((tx) => tx.getRun(h.binding.runId));
    expect(run?.state).toBe('PAUSED');
    h.dispose();
    h.store.close();
  });

  it('closes with enter [] only on the first step; a steered control command mid-turn continues without the control message', async () => {
    const h = await setup();
    let nextCalls = 0;
    const steered = userMsg('/berry status');
    const other = userMsg('keep going with the plan');
    const next = async (): Promise<DshPreStepDecision> => {
      nextCalls += 1;
      return { kind: 'enter', messages: [steered, other] };
    };
    await h.preStep({ agent: h.agent, messages: [userMsg('work on it')], turn: 5, step: 0 }, next);
    expect(nextCalls).toBe(1);
    const mid = await h.preStep({ agent: h.agent, messages: [steered], turn: 5, step: 2 }, next);
    expect(nextCalls).toBe(2);
    expect(mid).toEqual({ kind: 'enter', messages: [other] });
    expect(h.notices).toHaveLength(1);
    h.dispose();
    h.store.close();
  });

  it('V2-R03: an automatic pause awaits the async goal release before the next pre-step proceeds', async () => {
    const h = await setup();
    const order: string[] = [];
    h.state.onRunPaused(async () => {
      await new Promise((r) => setTimeout(r, 50));
      order.push('goal-released');
    });
    expect(pauseRunInStore(h.state, h.store, h.binding.runId, 'C5_DEADLOCK')).toBe(true);
    await h.preStep({ agent: h.agent, messages: [], turn: 9, step: 1 }, async () => {
      order.push('next-step');
      return { kind: 'enter', messages: [] };
    });
    expect(order).toEqual(['goal-released', 'next-step']);
    h.dispose();
    h.store.close();
  });

  it('writes pause_reason in the same transaction as the PAUSED transition', async () => {
    const h = await setup();
    const orig = h.store.runInShortTx.bind(h.store);
    let txCount = 0;
    (h.store as { runInShortTx: typeof orig }).runInShortTx = ((fn: Parameters<typeof orig>[0]) => {
      txCount += 1;
      return orig(fn);
    }) as typeof orig;
    expect(pauseRunInStore(h.state, h.store, h.binding.runId, 'C5_DEADLOCK')).toBe(true);
    (h.store as { runInShortTx: typeof orig }).runInShortTx = orig;
    expect(txCount).toBe(1);
    expect(h.store.runInShortTx((tx) => tx.getRun(h.binding.runId))?.pauseReason).toBe('C5_DEADLOCK');
    h.dispose();
    h.store.close();
  });
});
