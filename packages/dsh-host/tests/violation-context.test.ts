import { describe, expect, it } from 'vitest';
import { attachViolationContextBridge, type DshContext, type FirewallReconcileNotice } from '../src/index.js';

function mockCtx() {
  const listeners = new Map<string, ((...a: unknown[]) => unknown)[]>();
  const ctx = {
    on: (ev: string, fn: (...a: unknown[]) => unknown) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      return () => listeners.set(ev, (listeners.get(ev) ?? []).filter((f) => f !== fn));
    },
    get: () => undefined,
  } as unknown as DshContext;
  return { ctx, listeners };
}

const notice = (over: Partial<FirewallReconcileNotice> = {}): FirewallReconcileNotice => ({
  runId: 'r1',
  tool: 'write',
  token: 'call-1',
  result: { ok: false, changedPaths: ['src/x.ts'], rolledBackPaths: ['src/x.ts'], controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED' },
  invalidatedOracles: [],
  controlPlaneTampered: false,
  ...over,
});

describe('M5.4 violation additionalContexts', () => {
  it('adds 1-2 lines of additionalContexts on rollback / dirty marks via tools/post-execute, once per call', async () => {
    const { ctx, listeners } = mockCtx();
    const bridge = attachViolationContextBridge(ctx);
    bridge.onReconciled(notice({ invalidatedOracles: ['O-1'] }));
    const post = listeners.get('tools/post-execute')![0]!;
    const exec = { token: 't', callId: 'call-1', name: 'write', arguments: {} };
    const out = (await post(exec, { content: [] }, () => ({ additionalContexts: ['prior'] }))) as { additionalContexts: string[] };
    expect(out.additionalContexts[0]).toBe('prior');
    expect(out.additionalContexts.length).toBe(3);
    expect(out.additionalContexts[1]).toContain('rolled back');
    expect(out.additionalContexts[2]).toContain('O-1');
    expect(await post(exec, { content: [] }, () => undefined)).toBeUndefined();
    bridge.dispose();
    expect(listeners.get('tools/post-execute')).toEqual([]);
  });

  it('emits nothing for a clean reconcile', async () => {
    const { ctx, listeners } = mockCtx();
    const bridge = attachViolationContextBridge(ctx);
    bridge.onReconciled(notice({ result: { ok: true, changedPaths: ['a'], rolledBackPaths: [], controlPlaneTampered: false } }));
    const post = listeners.get('tools/post-execute')![0]!;
    expect(await post({ token: 't', callId: 'call-1', name: 'write', arguments: {} }, {}, () => undefined)).toBeUndefined();
    bridge.dispose();
  });
});
