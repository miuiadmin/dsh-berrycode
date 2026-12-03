import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@berrycode/engines';
import { BerrycodeRuntimeState } from '../src/service.js';

describe('R13-P0-3: a failed background-writer reconcile must never resurrect a closed run', () => {
  it('keeps the run IDLE after release when no releaser is registered', async () => {
    const state = new BerrycodeRuntimeState();
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set('/tmp/ws-r13', store);
    store.createRun({
      runId: 'run-r13',
      workspaceRoot: '/tmp/ws-r13',
      ownerSessionId: 'sess-r13',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'release race',
      baseCommitSha: '0'.repeat(40),
    });
    state.latchSessionRun('sess-r13', 'run-r13', '/tmp/ws-r13', 2);
    // 一个在途后台写者，且宿主未注册任何 releaser（复现 product wiring 下的对账失败）。
    state.activeBackgroundWriters.set('run-r13', new Set(['bg:job-r13']));
    state.noteWorkspaceWriter('/tmp/ws-r13', 'bg:job-r13');

    // 模拟 /berry abort 已提交 PAUSED -> IDLE(aborted)。
    store.runInShortTx((tx) => {
      tx.updateRunState('run-r13', 'IDLE', 'aborted');
    });
    state.clearSessionRun('sess-r13');
    await new Promise((r) => setTimeout(r, 50));

    // 已经关闭的 Run 不得被异步回退改回 PAUSED。
    const row = store.runInShortTx((tx) => tx.getRun('run-r13')) as { state?: string } | null;
    expect(row?.state).toBe('IDLE');
    expect(state.pauseReasons.get('run-r13')).toBeUndefined();
    // 核心断言：已关闭的 Run 不得被异步回退改回 PAUSED，也不得静默写入暂停原因。
    expect(row?.state).toBe('IDLE');
    expect(state.pauseReasons.get('run-r13')).toBeUndefined();
  });
});
