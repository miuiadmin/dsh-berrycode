/**
 * BerryCode 2.0 M5 regression guards for behaviours that were implemented but unguarded:
 * berrycode-contract section visibility, post-compaction single re-anchor, inbox pre-registration,
 * same-turn PAUSED hard stop, PAUSED diagnostic tool denial, native tool restriction switches,
 * and the DSH 0.2.x 1-based pre-step contract.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  MAX_PAUSED_DIAG_STEPS,
  attachPreStepGateBridge,
  executeBerryCommand,
  pauseRunInStore,
  type DshAgent,
  type DshContext,
  type DshPreExecuteDecision,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshToolExecution,
  type DshUserMessage,
} from '../src/index.js';
import { attachPromptContextBridge } from '../src/bridges/prompt-context.js';
import { attachToolSurfaceRestrictBridge } from '../src/bridges/tool-surface-restrict.js';

const temps: string[] = [];
const states: BerrycodeRuntimeState[] = [];
afterEach(() => {
  while (states.length > 0) states.pop()!.disposeAllStores();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

type Listener = (...a: unknown[]) => unknown;
type PreStep = (p: DshPreStepPayload, n: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;
type PreExec = (e: DshToolExecution, n?: () => unknown) => DshPreExecuteDecision | undefined | unknown;

function initRepo(): { repo: string; dshHome: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-m5reg-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repo, dshHome: join(dir, 'dsh') };
}

function mockCtx() {
  const listeners = new Map<string, Listener[]>();
  const ctx = {
    on: (ev: string, fn: Listener) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      return () => {};
    },
    get: () => undefined,
  } as unknown as DshContext;
  return { ctx, listeners };
}

async function setup(sid = 's-m5r') {
  const { repo, dshHome } = initRepo();
  const state = new BerrycodeRuntimeState();
  states.push(state);
  const service = new BerrycodeServiceImpl(state);
  const config = { dshHome };
  await executeBerryCommand('/berry build feature', { sessionId: sid, workspaceRoot: repo }, { state, service, config });
  const binding = state.sessionToRun.get(sid)!;
  const store = state.stores.get(binding.workspaceRoot)!;
  const { ctx, listeners } = mockCtx();
  const pendingBoots = new Map<string, Promise<unknown>>();
  attachPreStepGateBridge(ctx, { state, service, config, pendingBoots, notifyHuman: () => {} });
  const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
  const preExec = listeners.get('tools/pre-execute')![0]! as PreExec;
  const agent: DshAgent = { id: `root-${sid}`, sessionId: sid, workspaceRoot: repo };
  return { repo, dshHome, state, service, binding, store, listeners, pendingBoots, preStep, preExec, agent, config };
}

const userMsg = (text: string): DshUserMessage => ({
  id: `m-${text.length}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});
const enterEmpty = async (): Promise<DshPreStepDecision> => ({ kind: 'enter', messages: [] });
const texts = (d: DshPreStepDecision): string[] =>
  d.kind === 'enter' ? d.messages.flatMap((m) => m.content.map((c) => String(c.text ?? ''))) : [];

describe('M5 berrycode-contract system prompt section', () => {
  function attachSection(state: BerrycodeRuntimeState, service: BerrycodeServiceImpl) {
    const sections: Array<{ name: string; interpolate?: boolean; text: (a?: unknown) => string }> = [];
    const systemPrompt = {
      context: () => () => {},
      section: (spec: { name: string; interpolate?: boolean; text: (a?: unknown) => string }) => {
        sections.push(spec);
        return () => {};
      },
    };
    const spCtx = { get: (n: string) => (n === 'systemPrompt' ? systemPrompt : undefined) };
    const ctx = {
      inject: (_deps: readonly string[], cb: (c: unknown) => void) => {
        cb(spCtx);
        return () => {};
      },
    } as unknown as DshContext;
    attachPromptContextBridge(ctx, service, state, {});
    return sections;
  }

  it('is registered with interpolate:false and is non-empty only for an active T2+ root run', async () => {
    const h = await setup('s-contract');
    h.state.latchSessionRun('s-t1', 'run-t1', h.repo, 1);
    const sections = attachSection(h.state, h.service);
    const contract = sections.filter((s) => s.name === 'berrycode-contract');
    expect(contract).toHaveLength(1);
    expect(contract[0]!.interpolate).toBe(false);
    const text = contract[0]!.text;
    expect(text({ id: 'root', sessionId: 's-contract' })).toContain(h.binding.runId);
    expect(text({ agent: { id: 'root', sessionId: 's-contract' } })).toContain('[BERRYCODE CONTRACT]');
    expect(text({ id: 'nobody', sessionId: 's-none' })).toBe('');
    expect(text({ id: 'tier1', sessionId: 's-t1' })).toBe('');
    expect(text({ id: 'child', sessionId: 's-contract', parentId: 'root' })).toBe('');
    expect(text({ id: 'child2', sessionId: 's-contract', session: { id: 's-contract', header: { origin: 'subagent' } } })).toBe('');
    expect(text(undefined)).toBe('');
  });
});

describe('M5 post-compaction single re-anchor (pre-step side)', () => {
  it('appends the re-anchor exactly once per compaction mark and clears the mark with the run', async () => {
    const h = await setup('s-reanchor');
    const step1 = await h.preStep({ agent: h.agent, messages: [], turn: 1, step: 1 }, enterEmpty);
    expect(texts(step1).join('\n')).not.toContain('REANCHOR');
    h.state.compactionReanchorRuns.add(h.binding.runId);
    const step2 = await h.preStep({ agent: h.agent, messages: [], turn: 1, step: 2 }, enterEmpty);
    expect(texts(step2).filter((t) => t.includes('[BERRYCODE POST-COMPACTION REANCHOR]'))).toHaveLength(1);
    expect(texts(step2).join('\n')).toContain(h.binding.runId);
    const step3 = await h.preStep({ agent: h.agent, messages: [], turn: 1, step: 3 }, enterEmpty);
    expect(texts(step3).join('\n')).not.toContain('REANCHOR');
    h.state.compactionReanchorRuns.add(h.binding.runId);
    expect(h.state.clearSessionRun('s-reanchor')).toBe(true);
    expect(h.state.compactionReanchorRuns.has(h.binding.runId)).toBe(false);
  });
});

describe('M5 agent/inbox/inserted pre-registers pendingBoots', () => {
  it('registers the boot synchronously and pre-step awaits it before deciding', async () => {
    const { repo, dshHome } = initRepo();
    const state = new BerrycodeRuntimeState();
    states.push(state);
    const service = new BerrycodeServiceImpl(state);
    const { ctx, listeners } = mockCtx();
    const pendingBoots = new Map<string, Promise<unknown>>();
    attachPreStepGateBridge(ctx, { state, service, config: { dshHome }, pendingBoots, notifyHuman: () => {} });
    const agent: DshAgent = { id: 'root-boot', sessionId: 's-boot', workspaceRoot: repo };
    const msg = userMsg('/berry build a feature');
    listeners.get('agent/inbox/inserted')![0]!({ agent, message: msg });
    expect(pendingBoots.has('s-boot')).toBe(true);
    expect(state.sessionToRun.has('s-boot')).toBe(false);
    const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
    let boundWhenNextRan: boolean | undefined;
    await preStep({ agent, messages: [msg], turn: 1, step: 1 }, async () => {
      boundWhenNextRan = state.sessionToRun.has('s-boot');
      return { kind: 'enter', messages: [] };
    });
    expect(boundWhenNextRan).toBe(true);
    expect(pendingBoots.has('s-boot')).toBe(false);
  });
});

describe('M5 PAUSED handling', () => {
  it('same-turn pause is a hard 0-Token stop; the next human turn may diagnose', async () => {
    const h = await setup('s-sameturn');
    const active = await h.preStep({ agent: h.agent, messages: [], turn: 4, step: 1 }, enterEmpty);
    expect(active.kind).toBe('enter');
    expect(h.state.pausedTurns.get(h.binding.runId)).toEqual({ turn: 4, step: 1 });
    expect(pauseRunInStore(h.state, h.store, h.binding.runId, 'C5_DEADLOCK')).toBe(true);
    let nextCalls = 0;
    const counting = async (): Promise<DshPreStepDecision> => {
      nextCalls += 1;
      return { kind: 'enter', messages: [] };
    };
    expect(await h.preStep({ agent: h.agent, messages: [], turn: 4, step: 2 }, counting)).toEqual({ kind: 'reject' });
    expect(nextCalls).toBe(0);
    const diag = await h.preStep({ agent: h.agent, messages: [userMsg('why?')], turn: 5, step: 1 }, counting);
    expect(diag.kind).toBe('enter');
    expect(nextCalls).toBe(1);
  });

  it('tools/pre-execute denies every tool from diagnostic step 2 on and step 2 carries the reminder', async () => {
    const h = await setup('s-diagdeny');
    expect(pauseRunInStore(h.state, h.store, h.binding.runId, 'C5_DEADLOCK')).toBe(true);
    const exec = (name: string): DshToolExecution => ({ token: `t-${name}`, name, arguments: {}, sessionId: 's-diagdeny', agent: h.agent });
    const pass = () => undefined;
    const s1 = await h.preStep({ agent: h.agent, messages: [userMsg('why paused?')], turn: 2, step: 1 }, enterEmpty);
    expect(texts(s1).join('\n')).not.toContain('BERRYCODE PAUSED');
    expect(h.preExec(exec('read'), pass)).toBeUndefined();
    const s2 = await h.preStep({ agent: h.agent, messages: [], turn: 2, step: 2 }, enterEmpty);
    const reminder = texts(s2).filter((t) => t.includes('[BERRYCODE PAUSED (C5_DEADLOCK)]'));
    expect(reminder).toHaveLength(1);
    expect(reminder[0]).toContain('Do not call any more tools');
    for (const name of ['read', 'grep', 'bash', 'edit', 'berry_step']) {
      expect(h.preExec(exec(name), pass)).toMatchObject({
        kind: 'deny',
        info: { name: 'BerrycodePausedDiagLimit', code: 'GUARD_BLOCKED' },
      });
    }
  });
});

describe('M5 DSH 0.2.x 1-based pre-step contract', () => {
  it('MAX_PAUSED_DIAG_STEPS=2 gives exactly two model steps: step 1 read-only, step 2 tools denied, step 3 rejected', async () => {
    expect(MAX_PAUSED_DIAG_STEPS).toBe(2);
    const h = await setup('s-onebased');
    expect(pauseRunInStore(h.state, h.store, h.binding.runId, 'HUMAN_PAUSE')).toBe(true);
    const exec: DshToolExecution = { token: 'tk', name: 'read', arguments: {}, sessionId: 's-onebased', agent: h.agent };
    const decisions: string[] = [];
    for (const step of [1, 2, 3]) {
      const d = await h.preStep({ agent: h.agent, messages: step === 1 ? [userMsg('status?')] : [], turn: 7, step }, enterEmpty);
      const denied = (h.preExec(exec, () => undefined) as DshPreExecuteDecision | undefined)?.kind === 'deny';
      decisions.push(`${step}:${d.kind}:${d.kind === 'enter' ? (denied ? 'tools-denied' : 'tools-allowed') : '-'}`);
    }
    expect(decisions).toEqual(['1:enter:tools-allowed', '2:enter:tools-denied', '3:reject:-']);
  });

  it('a pure control command at the first pre-step (step 1) closes with enter [] even when a prior turn used the same number', async () => {
    const h = await setup('s-firststep');
    let nextCalls = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      nextCalls += 1;
      return { kind: 'enter', messages: [userMsg('/berry status')] };
    };
    // Turn 3 ran normally up to step 1; the same pre-step for turn 3 step 1 is re-dispatched (e.g. a retried step).
    await h.preStep({ agent: h.agent, messages: [userMsg('work')], turn: 3, step: 1 }, enterEmpty);
    const closed = await h.preStep({ agent: h.agent, messages: [userMsg('/berry status')], turn: 3, step: 1 }, next);
    expect(closed).toEqual({ kind: 'enter', messages: [] });
    expect(nextCalls).toBe(0);
    // Tolerance for older hosts that numbered the first step 0.
    const legacy = await h.preStep({ agent: h.agent, messages: [userMsg('/berry status')], turn: 3, step: 0 }, next);
    expect(legacy).toEqual({ kind: 'enter', messages: [] });
    // A later step in the same turn continues without the control message.
    const mid = await h.preStep({ agent: h.agent, messages: [userMsg('/berry status')], turn: 3, step: 2 }, next);
    expect(mid).toEqual({ kind: 'enter', messages: [] });
    expect(nextCalls).toBe(1);
  });
});

describe('M5 native tool restriction and pre-step gate switches', () => {
  function restrictableAgent(id: string, extra: Partial<DshAgent> = {}) {
    const calls: Array<{ allow?: readonly string[] }> = [];
    const agent = {
      id,
      ...extra,
      ctx: {
        tools: {
          definitions: () => [{ name: 'read' }, { name: 'grep' }, { name: 'edit' }],
          restrict: (f: { allow?: readonly string[] }) => {
            calls.push(f);
            return () => {};
          },
        },
      },
    } as unknown as DshAgent;
    return { agent, calls };
  }

  it('restricts only readonly-policy children, never the root or r1_r4 children', () => {
    const state = new BerrycodeRuntimeState();
    const { ctx, listeners } = mockCtx();
    const handle = attachToolSurfaceRestrictBridge(ctx, state, {});
    const created = listeners.get('agent/created')![0]!;
    const root = restrictableAgent('root-agent', { sessionId: 's-root' });
    const writer = restrictableAgent('writer-child', { parentId: 'root-agent' });
    const auditor = restrictableAgent('audit-child', { parentId: 'root-agent' });
    state.childPolicies.set('writer-child', 'r1_r4');
    state.childPolicies.set('audit-child', 'readonly');
    for (const a of [root, writer, auditor]) created({ agent: a.agent });
    expect(root.calls).toEqual([]);
    expect(writer.calls).toEqual([]);
    expect(auditor.calls).toEqual([{ allow: ['read', 'grep'] }]);
    expect(handle.restrictedCount()).toBe(1);
  });

  it('nativeToolRestrict:false disables restriction even for readonly children', () => {
    const state = new BerrycodeRuntimeState();
    const { ctx, listeners } = mockCtx();
    const handle = attachToolSurfaceRestrictBridge(ctx, state, { nativeToolRestrict: false });
    state.childPolicies.set('audit-child', 'readonly');
    const auditor = restrictableAgent('audit-child', { parentId: 'root-agent' });
    for (const fn of listeners.get('agent/created') ?? []) fn({ agent: auditor.agent });
    expect(auditor.calls).toEqual([]);
    expect(handle.restrictedCount()).toBe(0);
  });

  it('enablePreStepGate:false registers no listeners at all', () => {
    const state = new BerrycodeRuntimeState();
    const { ctx, listeners } = mockCtx();
    attachPreStepGateBridge(ctx, { state, service: new BerrycodeServiceImpl(state), config: { enablePreStepGate: false } });
    expect([...listeners.keys()]).toEqual([]);
  });
});
