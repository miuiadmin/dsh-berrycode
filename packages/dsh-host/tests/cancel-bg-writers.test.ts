import { describe, expect, it } from 'vitest';
import { BerrycodeRuntimeState, cancelRunBackgroundWriters, type DshAgent, type DshContext } from '../src/index.js';

describe('V2-R01 jobs lookup through resolveAgentService', () => {
  it('cancels background writers via the agent-scoped jobs service when the root ctx has none', async () => {
    const state = new BerrycodeRuntimeState();
    state.latchSessionRun('s-jobs', 'run-jobs', '/tmp/ws-jobs', 2);
    state.activeBackgroundWriters.set('run-jobs', new Set(['bg:job-1', 'fg:other']));
    const cancelled: string[] = [];
    const agent: DshAgent = {
      id: 'lead',
      sessionId: 's-jobs',
      ctx: { get: (n: string) => (n === 'jobs' ? { cancel: (id: string) => void cancelled.push(id) } : undefined) } as unknown as DshContext,
    };
    const rootCtx = { get: () => undefined } as unknown as DshContext;
    await cancelRunBackgroundWriters(rootCtx, state, 'run-jobs', (_a, sid) => (sid === 's-jobs' ? agent : undefined));
    expect(cancelled).toEqual(['job-1']);
  });
});
