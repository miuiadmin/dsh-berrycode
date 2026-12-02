/**
 * Plan §3.1 `agent.ctx.tools.restrict()` row (V2-R01): the read-only tool surface is applied only on `agent/created`
 * to subagents whose policy is `readonly`; the root agent's tool list is never restricted (prefix KV-Cache stays intact).
 */
import { describe, expect, it } from 'vitest';
import { attachToolSurfaceRestrictBridge, BerrycodeRuntimeState, type DshAgent, type DshContext } from '../src/index.js';

interface ToolProbe {
  readonly restrictCalls: unknown[];
  readonly known: string[];
}

function agentWithTools(id: string, known: string[], parentId?: string): { agent: DshAgent; probe: ToolProbe } {
  const probe: ToolProbe = { restrictCalls: [], known };
  const ctx = {
    get: (svc: string) => (svc === 'tools' ? tools : undefined),
    tools: undefined as unknown,
  };
  const tools = {
    definitions: () => known.map((name) => ({ name })),
    restrict: (filter: unknown) => {
      probe.restrictCalls.push(filter);
      return () => {};
    },
  };
  ctx.tools = tools;
  const agent: DshAgent = { id, ctx: ctx as unknown as DshAgent['ctx'], ...(parentId ? { parentId: parentId } : {}) };
  return { agent, probe };
}

function mockCtx() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const ctx = {
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      return () => {
        const cur = listeners.get(event) ?? [];
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    get: () => undefined,
  } as unknown as DshContext;
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  return { ctx, listeners, emit };
}

describe('tool-surface-restrict bridge', () => {
  it('registers only an agent/created listener and never touches the root agent', () => {
    const { ctx, listeners, emit } = mockCtx();
    const state = new BerrycodeRuntimeState();
    const root = agentWithTools('root-1', ['read', 'write', 'bash', 'run_code']);
    state.latchSessionRun('s-1', 'run-1', '/ws', 2);
    const handle = attachToolSurfaceRestrictBridge(ctx, state);
    try {
      expect([...listeners.keys()]).toEqual(['agent/created']);
      expect(listeners.get('agent/created')).toHaveLength(1);

      // The root agent is never emitted through agent/created; even if a host does, no policy means no restrict().
      emit('agent/created', root.agent);
      expect(root.probe.restrictCalls).toEqual([]);
      expect(handle.restrictedCount()).toBe(0);
    } finally {
      handle.dispose();
    }
  });

  it('restricts a readonly subagent once to the known read-only allowlist minus reserved run_code', () => {
    const { ctx, emit } = mockCtx();
    const state = new BerrycodeRuntimeState();
    const child = agentWithTools('child-1', ['read', 'grep', 'write', 'bash', 'run_code', 'get_goal'], 'root-1');
    state.childPolicies.set('child-1', 'readonly');
    const handle = attachToolSurfaceRestrictBridge(ctx, state);
    try {
      emit('agent/created', child.agent);
      expect(child.probe.restrictCalls).toEqual([{ allow: ['read', 'grep', 'get_goal'] }]);
      expect(handle.restrictedCount()).toBe(1);
    } finally {
      handle.dispose();
    }
  });

  it('leaves non-readonly policies, unknown agents, ablated mode and nativeToolRestrict=false untouched', () => {
    const state = new BerrycodeRuntimeState();
    const audit = agentWithTools('child-audit', ['read', 'write'], 'root-1');
    const writer = agentWithTools('child-w', ['read', 'write'], 'root-1');
    state.childPolicies.set('child-audit', 'readonly');
    state.childPolicies.set('child-w', 'writer');

    const on = mockCtx();
    const h1 = attachToolSurfaceRestrictBridge(on.ctx, state);
    on.emit('agent/created', writer.agent);
    on.emit('agent/created', { id: 'orphan' });
    on.emit('agent/created', undefined);
    expect(writer.probe.restrictCalls).toEqual([]);
    expect(h1.restrictedCount()).toBe(0);
    h1.dispose();

    const ablated = mockCtx();
    const h2 = attachToolSurfaceRestrictBridge(ablated.ctx, state);
    state.ablated = true;
    try {
      ablated.emit('agent/created', audit.agent);
      expect(audit.probe.restrictCalls).toEqual([]);
      expect(h2.restrictedCount()).toBe(0);
    } finally {
      state.ablated = false;
      h2.dispose();
    }

    const off = mockCtx();
    const h3 = attachToolSurfaceRestrictBridge(off.ctx, state, { nativeToolRestrict: false });
    off.emit('agent/created', audit.agent);
    expect(audit.probe.restrictCalls).toEqual([]);
    expect(h3.restrictedCount()).toBe(0);
    h3.dispose();

    // Disposal releases the listener: a later agent/created no longer restricts anything.
    const disposed = mockCtx();
    const h4 = attachToolSurfaceRestrictBridge(disposed.ctx, state);
    h4.dispose();
    disposed.emit('agent/created', audit.agent);
    expect(audit.probe.restrictCalls).toEqual([]);
  });

  it('falls back gracefully when the child has no tools.restrict or restrict throws', () => {
    const { ctx, emit } = mockCtx();
    const state = new BerrycodeRuntimeState();
    const bare: DshAgent = { id: 'child-bare', parentId: 'root-1' };
    state.childPolicies.set('child-bare', 'readonly');
    const throwing: DshAgent = {
      id: 'child-throw',
      parentId: 'root-1',
      ctx: { get: () => ({ definitions: () => [{ name: 'read' }], restrict: () => { throw new Error('unsupported'); } }) } as unknown as DshAgent['ctx'],
    };
    state.childPolicies.set('child-throw', 'readonly');
    const handle = attachToolSurfaceRestrictBridge(ctx, state);
    expect(() => {
      emit('agent/created', bare);
      emit('agent/created', throwing);
    }).not.toThrow();
    expect(handle.restrictedCount()).toBe(0);
    handle.dispose();
  });
});
