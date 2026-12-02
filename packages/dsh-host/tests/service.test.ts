import type {
  BerrycodeAnalyzerExt,
  BerrycodeGuardExt,
  BerrycodeVerifierExt,
  WorkspaceSlotPort,
} from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  latchedToolsForTier,
} from '../src/service.js';

const trackedStates: BerrycodeRuntimeState[] = [];

function createState(now = () => 1_700_000_000_000): BerrycodeRuntimeState {
  const state = new BerrycodeRuntimeState({ now });
  trackedStates.push(state);
  return state;
}

afterEach(() => {
  while (trackedStates.length > 0) {
    trackedStates.pop()?.disposeAllStores();
  }
});

describe('BerrycodeRuntimeState', () => {
  it('enforces strictly single-use human amend tokens per runId', () => {
    let clock = 10_000;
    const state = createState(() => clock);

    expect(state.hasHumanAmendToken('run-1')).toBe(false);
    expect(state.consumeHumanAmendToken('run-1')).toBe(false);

    const issued = state.issueHumanAmendToken('run-1', 'Add OAuth support');
    expect(issued.token).toMatch(/^[0-9a-f-]{36}$/i);
    expect(issued.issuedAt).toBe(10_000);
    expect(issued.note).toBe('Add OAuth support');
    expect(state.hasHumanAmendToken('run-1')).toBe(true);
    expect(state.hasHumanAmendToken('run-2')).toBe(false);
    expect(state.consumeHumanAmendToken('run-2')).toBe(false);

    // 1st consume succeeds and deletes token; 2nd consume fails
    expect(state.consumeHumanAmendToken('run-1')).toBe(true);
    expect(state.hasHumanAmendToken('run-1')).toBe(false);
    expect(state.consumeHumanAmendToken('run-1')).toBe(false);

    // Re-issue yields a new distinct single-use token
    clock = 20_000;
    const reissued = state.issueHumanAmendToken('run-1', 'Drop legacy flag');
    expect(reissued.token).not.toBe(issued.token);
    expect(reissued.issuedAt).toBe(20_000);
    expect(state.consumeHumanAmendToken('run-1')).toBe(true);
    expect(state.consumeHumanAmendToken('run-1')).toBe(false);
  });

  it('enforces one-way latched tools by tier until the session run clears', async () => {
    const state = createState();

    expect(latchedToolsForTier(0)).toEqual([]);
    expect(latchedToolsForTier(1)).toEqual([]);
    expect(latchedToolsForTier(2)).toEqual(['berry_plan', 'berry_step']);
    expect(latchedToolsForTier(3)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(state.getLatchedTools('unlatched')).toEqual([]);

    // T0 and T1 latch empty tool sets and stay fixed
    state.latchSessionRun('s0', 'run-0', '/ws', 0);
    state.latchSessionRun('s1', 'run-1', '/ws', 1);
    expect(state.getLatchedTools('s0')).toEqual([]);
    expect(state.getLatchedTools('s1')).toEqual([]);

    // T2 latches 2 tools and ignores mid-run attempts to upgrade or downgrade
    const t2 = state.latchSessionRun('s2', 'run-2', '/ws', 2);
    expect(t2.latchedTools).toEqual(['berry_plan', 'berry_step']);
    expect(state.getLatchedTools('s2')).toEqual(['berry_plan', 'berry_step']);
    const attemptedUpgrade = state.latchSessionRun('s2', 'run-2', '/ws', 3);
    expect(attemptedUpgrade).toBe(t2);
    expect(state.getLatchedTools('s2')).toEqual(['berry_plan', 'berry_step']);

    // T3 latches 3 tools and ignores mid-run attempts to shrink
    const t3 = state.latchSessionRun('s3', 'run-3', '/ws', 3);
    expect(t3.latchedTools).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    state.latchSessionRun('s3', 'run-3', '/ws', 2);
    expect(state.getLatchedTools('s3')).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    // Clearing the run releases the latch and cleans up run-scoped ephemeral state
    state.issueHumanAmendToken('run-2', 'pending');
    state.turnStopInterventions.set('run-2', 1);
    state.activeBackgroundWriters.set('run-2', new Set(['pty-1']));
    state.preflightReceipts.set('run-2', {
      runId: 'run-2',
      workflowId: 'wf-1',
      blockingQuestionCount: 0,
      completedAt: 100,
    });
    state.clarificationAnswers.set('run-2', [{ questionId: 'q1', answer: 'yes' }]);
    state.reuseCatalogs.set('run-2', 'src/shared.ts: helperA');

    expect(state.clearSessionRun('s2')).toBe(true);
    expect(state.clearSessionRun('s2')).toBe(false);
    // V2-R4: the writer registration outlives the clear until the (here unregistered, hence fail-closed) reconcile ran.
    await state.awaitRunReleased('run-2');
    expect(state.getLatchedTools('s2')).toEqual([]);
    expect(state.hasHumanAmendToken('run-2')).toBe(false);
    expect(state.turnStopInterventions.has('run-2')).toBe(false);
    expect(state.activeBackgroundWriters.has('run-2')).toBe(false);
    expect(state.preflightReceipts.has('run-2')).toBe(false);
    expect(state.clarificationAnswers.has('run-2')).toBe(false);
    expect(state.reuseCatalogs.has('run-2')).toBe(false);

    // After clearing, session can latch a new run at a different tier
    state.latchSessionRun('s2', 'run-2b', '/ws', 3);
    expect(state.getLatchedTools('s2')).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
  });

  it('resolves multi-hop child sessions safely and disposes all open stores', () => {
    const state = createState();
    state.childToRootSession.set('child-1', 'root-1');
    state.childToRootSession.set('grandchild-1', 'child-1');
    state.childPolicies.set('child-1', 'readonly');
    state.childPolicies.set('grandchild-1', 'r1_r4');

    expect(state.resolveRootSession('root-1')).toBe('root-1');
    expect(state.resolveRootSession('child-1')).toBe('root-1');
    expect(state.resolveRootSession('grandchild-1')).toBe('root-1');

    // Cycle safety
    state.childToRootSession.set('cyc-a', 'cyc-b');
    state.childToRootSession.set('cyc-b', 'cyc-a');
    expect(['cyc-a', 'cyc-b']).toContain(state.resolveRootSession('cyc-a'));

    // Store disposal closes and clears stores
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set('/ws/a', store);
    expect(state.stores.size).toBe(1);
    state.disposeAllStores();
    expect(state.stores.size).toBe(0);
    expect(() => store.getActiveRun('/ws/a')).toThrow();
  });

  it('clearSessionRun prunes multi-hop descendants from all 3 child maps without touching unrelated sessions', () => {
    const state = createState();
    state.latchSessionRun('root-a', 'run-a', '/ws/a', 3);
    state.latchSessionRun('root-b', 'run-b', '/ws/b', 3);

    // Multi-hop hierarchy under root-a: grandchild -> child -> root-a, plus asymmetric childAgentToSession links
    state.childToRootSession.set('child-a', 'root-a');
    state.childToRootSession.set('ag-child-a', 'root-a');
    state.childToRootSession.set('grandchild-a', 'child-a');
    state.childToRootSession.set('ag-grandchild-a', 'child-a');
    state.childToRootSession.set('ag-only-a', 'grandchild-a');
    state.childAgentToSession.set('ag-child-a', 'child-a');
    state.childAgentToSession.set('ag-grandchild-a', 'grandchild-a');
    state.childAgentToSession.set('ag-via-sid-a', 'grandchild-a'); // only sid resolves to root-a
    state.childAgentToSession.set('ag-only-a', 'sess-unmapped-a'); // only agentId resolves to root-a
    for (const k of ['child-a', 'ag-child-a', 'grandchild-a', 'ag-grandchild-a', 'ag-via-sid-a', 'ag-only-a', 'sess-unmapped-a']) {
      state.childPolicies.set(k, 'readonly');
    }

    // Multi-hop hierarchy under unrelated session root-b
    state.childToRootSession.set('child-b', 'root-b');
    state.childToRootSession.set('grandchild-b', 'child-b');
    state.childAgentToSession.set('ag-child-b', 'child-b');
    state.childAgentToSession.set('ag-grandchild-b', 'grandchild-b');
    state.childPolicies.set('child-b', 'r1_r4');
    state.childPolicies.set('grandchild-b', 'readonly');
    state.childPolicies.set('ag-child-b', 'r1_r4');
    state.childPolicies.set('ag-grandchild-b', 'readonly');

    expect(state.clearSessionRun('root-a')).toBe(true);

    // All root-a descendants pruned from all 3 maps
    for (const k of ['child-a', 'ag-child-a', 'grandchild-a', 'ag-grandchild-a', 'ag-via-sid-a', 'ag-only-a', 'sess-unmapped-a']) {
      expect(state.childToRootSession.has(k)).toBe(false);
      expect(state.childAgentToSession.has(k)).toBe(false);
      expect(state.childPolicies.has(k)).toBe(false);
    }

    // Unrelated root-b multi-hop children stay completely intact
    expect(state.childToRootSession.get('child-b')).toBe('root-b');
    expect(state.childToRootSession.get('grandchild-b')).toBe('child-b');
    expect(state.resolveRootSession('grandchild-b')).toBe('root-b');
    expect(state.childAgentToSession.get('ag-child-b')).toBe('child-b');
    expect(state.childAgentToSession.get('ag-grandchild-b')).toBe('grandchild-b');
    expect(state.childPolicies.get('child-b')).toBe('r1_r4');
    expect(state.childPolicies.get('grandchild-b')).toBe('readonly');
    expect(state.childPolicies.get('ag-child-b')).toBe('r1_r4');
    expect(state.childPolicies.get('ag-grandchild-b')).toBe('readonly');

    // Clearing root-b leaves all 3 child maps completely empty
    expect(state.clearSessionRun('root-b')).toBe(true);
    expect(state.childToRootSession.size).toBe(0);
    expect(state.childAgentToSession.size).toBe(0);
    expect(state.childPolicies.size).toBe(0);
  });

  it('clearSessionRun NEVER deletes children belonging to another active session (nested active session or cross-session links)', () => {
    const state = createState();
    state.latchSessionRun('root-a', 'run-a', '/ws/a', 3);
    state.latchSessionRun('root-b', 'run-b', '/ws/b', 3);
    state.latchSessionRun('nested-active', 'run-nested', '/ws/n', 2);

    // 1. Nested active session whose childToRootSession happens to point to root-a, with its own descendants
    state.childToRootSession.set('nested-active', 'root-a');
    state.childToRootSession.set('child-nested', 'nested-active');
    state.childToRootSession.set('grandchild-nested', 'child-nested');
    state.childAgentToSession.set('ag-nested', 'grandchild-nested');
    for (const k of ['nested-active', 'child-nested', 'grandchild-nested', 'ag-nested']) {
      state.childPolicies.set(k, 'readonly');
    }

    // 2. Cross-session childAgentToSession entries:
    //    (i) agent under root-a pointing to child-b belonging to active root-b
    //    (ii) agent under root-b pointing to child-a belonging to root-a
    //    (iii) agent under root-a pointing to unmapped sid also referenced by active root-b's agent
    state.childToRootSession.set('child-a', 'root-a');
    state.childToRootSession.set('ag-a-cross', 'root-a');
    state.childToRootSession.set('ag-a-shared', 'root-a');
    state.childToRootSession.set('child-b', 'root-b');
    state.childToRootSession.set('ag-b-cross', 'root-b');
    state.childToRootSession.set('ag-b-shared', 'root-b');

    state.childAgentToSession.set('ag-a-cross', 'child-b');
    state.childAgentToSession.set('ag-b-cross', 'child-a');
    state.childAgentToSession.set('ag-a-shared', 'shared-sid-b');
    state.childAgentToSession.set('ag-b-shared', 'shared-sid-b');
    for (const k of ['child-a', 'ag-a-cross', 'ag-a-shared', 'child-b', 'ag-b-cross', 'ag-b-shared', 'shared-sid-b']) {
      state.childPolicies.set(k, 'r1_r4');
    }

    const clearedRuns: string[] = [];
    const off = state.onRunCleared((id) => clearedRuns.push(id));

    expect(state.clearSessionRun('root-a')).toBe(true);
    expect(clearedRuns).toEqual(['run-a']);

    // root-a's own descendants are pruned
    for (const k of ['child-a', 'ag-a-cross', 'ag-a-shared']) {
      expect(state.childToRootSession.has(k)).toBe(false);
      expect(state.childAgentToSession.has(k)).toBe(false);
      expect(state.childPolicies.has(k)).toBe(false);
    }

    // Nested active session & its descendants are 100% untouched
    expect(state.childToRootSession.get('nested-active')).toBe('root-a');
    expect(state.childToRootSession.get('child-nested')).toBe('nested-active');
    expect(state.childToRootSession.get('grandchild-nested')).toBe('child-nested');
    expect(state.childAgentToSession.get('ag-nested')).toBe('grandchild-nested');
    for (const k of ['nested-active', 'child-nested', 'grandchild-nested', 'ag-nested']) {
      expect(state.childPolicies.get(k)).toBe('readonly');
    }

    // Active root-b's children, cross-linked agent, and shared unmapped sid are 100% untouched
    expect(state.childToRootSession.get('child-b')).toBe('root-b');
    expect(state.childToRootSession.get('ag-b-cross')).toBe('root-b');
    expect(state.childToRootSession.get('ag-b-shared')).toBe('root-b');
    expect(state.childAgentToSession.get('ag-b-cross')).toBe('child-a');
    expect(state.childAgentToSession.get('ag-b-shared')).toBe('shared-sid-b');
    for (const k of ['child-b', 'ag-b-cross', 'ag-b-shared', 'shared-sid-b']) {
      expect(state.childPolicies.get(k)).toBe('r1_r4');
    }

    off();
  });
});

describe('BerrycodeServiceImpl', () => {
  it('registers and cleanly disposes guards, verifiers, analyzers, and workspace slots', () => {
    const state = createState();
    const service = new BerrycodeServiceImpl(state);

    const guard1: BerrycodeGuardExt = { id: 'guard-1', evaluate: () => ({ ok: true, violations: [] }) };
    const guard1Replacement: BerrycodeGuardExt = { id: 'guard-1', evaluate: () => ({ ok: true, violations: [] }) };
    const verifier1: BerrycodeVerifierExt = {
      id: 'mutator',
      verify: async (input) => ({
        oracleId: input.oracleId,
        ok: true,
        exitCode: 0,
        durationMs: 10,
        passedCount: 1,
        failedCount: 0,
        skippedCount: 0,
        coveredPaths: [],
        v8DiffCoverage: null,
        summary: 'ok',
      }),
    };
    const analyzer1: BerrycodeAnalyzerExt = { id: 'custom-lint', analyze: async () => [] };
    const slot1: WorkspaceSlotPort = {
      acquireSlot: async () => ({ slotPath: '/tmp/slot-1', release: async () => {} }),
      integrateSlot: async () => ({ ok: true, commitSha: 'abc123' }),
    };
    const slot2: WorkspaceSlotPort = {
      acquireSlot: async () => ({ slotPath: '/tmp/slot-2', release: async () => {} }),
      integrateSlot: async () => ({ ok: true, commitSha: 'def456' }),
    };

    const disposeGuard1 = service.registerGuard(guard1);
    const disposeVerifier1 = service.registerVerifier(verifier1);
    const disposeAnalyzer1 = service.registerAnalyzer(analyzer1);
    const disposeSlot1 = service.registerWorkspaceSlot(slot1);

    expect(service.getGuards()).toEqual([guard1]);
    expect(service.getVerifiers()).toEqual([verifier1]);
    expect(service.getAnalyzers()).toEqual([analyzer1]);
    expect(service.getWorkspaceSlot()).toBe(slot1);

    // Replacing same-id guard protects newer registration from stale disposer
    const disposeGuard1Repl = service.registerGuard(guard1Replacement);
    disposeGuard1();
    expect(service.getGuards()).toEqual([guard1Replacement]);
    disposeGuard1Repl();
    expect(service.getGuards()).toEqual([]);

    // Disposing verifier & analyzer (idempotent double dispose)
    disposeVerifier1();
    disposeVerifier1();
    disposeAnalyzer1();
    expect(service.getVerifiers()).toEqual([]);
    expect(service.getAnalyzers()).toEqual([]);

    // Overlapping workspace slots (HMR replacement order): disposing slot1 preserves slot2
    const disposeSlot2 = service.registerWorkspaceSlot(slot2);
    expect(service.getWorkspaceSlot()).toBe(slot2);
    disposeSlot1();
    disposeSlot1();
    expect(service.getWorkspaceSlot()).toBe(slot2);
    disposeSlot2();
    expect(service.getWorkspaceSlot()).toBeNull();
  });

  it('returns null when no active run exists and computes accurate RunProjectionSummary from SQLite', () => {
    const state = createState();
    const service = new BerrycodeServiceImpl(state);
    const ws = '/tmp/project-alpha';

    // No latched session -> null
    expect(service.getActiveRunSummary('sess-1')).toBeNull();

    // Latched session without open store -> null
    state.latchSessionRun('sess-1', 'run-alpha', ws, 3);
    expect(service.getActiveRunSummary('sess-1')).toBeNull();

    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(ws, store);

    store.createRun({
      runId: 'run-alpha',
      workspaceRoot: ws,
      ownerSessionId: 'sess-1',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 3,
      state: 'EXECUTING',
      originalObjective: 'Deliver auth module',
      baseCommitSha: '0000000000000000',
    });
    store.updateRunFields('run-alpha', { activeUnitId: 'U-2', objectiveRevision: 2 });

    store.upsertRequirements('run-alpha', [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Login endpoint', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'EDGE', status: 'active', statement: 'Token expiry', revisionIntroduced: 1 },
      { reqId: 'REQ-DOC', kind: 'CLAR', status: 'active', statement: 'Document API', revisionIntroduced: 2 },
      { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'Do not touch billing', revisionIntroduced: 1, forbiddenGlobs: ['billing/**'] },
      { reqId: 'REQ-OLD', kind: 'REQ', status: 'superseded', statement: 'Legacy flow', revisionIntroduced: 1 },
    ]);

    store.upsertUnits('run-alpha', [
      {
        unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
        title: 'Implement login', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/auth.ts'],
        retryRung: 0, status: 'done', commitSha: '1111111',
      },
      {
        unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false,
        title: 'Implement expiry', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/token.ts'],
        retryRung: 0, status: 'in_progress', commitSha: null,
      },
      {
        unitId: 'U-DOC', parentId: null, kind: 'task', seq: 3, wave: 1, isSketch: false,
        title: 'Update docs', reqIds: ['REQ-DOC'], dependsOn: [], allowedWriteGlobs: ['docs/auth.md'],
        retryRung: 0, status: 'done', commitSha: '2222222',
      },
    ]);

    store.upsertOracles('run-alpha', [
      {
        oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'auth.test.ts'],
        proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
      },
      {
        oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'integration', argv: ['vitest', 'run', 'token.test.ts'],
        proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
      },
      {
        oracleId: 'O-RET', reqIds: ['REQ-OLD'], kind: 'unit', argv: ['vitest'],
        proofStatus: 'retired', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
      },
    ]);
    store.replaceOracleDepIndex('run-alpha', 'O-1', [{ repoPath: 'src/auth.ts', fileSha256: 'aaa' }]);

    // REQ-1 (done + proven behavioral oracle) and REQ-DOC (done + pure doc) are proven; REQ-2 is not.
    // NG-1 and REQ-OLD are excluded from totalReqs.
    const summary1 = service.getActiveRunSummary('sess-1');
    expect(summary1).toEqual({
      runId: 'run-alpha',
      tier: 3,
      state: 'EXECUTING',
      outcome: null,
      objectiveRevision: 2,
      workspaceTreeEpoch: 0,
      activeUnitId: 'U-2',
      provenReqs: 2,
      totalReqs: 3,
      staleOracles: 0,
      pauseReason: null,
      assessDue: false,
    });

    // AUD2-13: T3 with unitsDoneSinceAssess >= 4 sets assessDue=true even with 0 stale oracles
    store.updateRunFields('run-alpha', { unitsDoneSinceAssess: 4 });
    expect(service.getActiveRunSummary('sess-1')?.assessDue).toBe(true);
    store.updateRunFields('run-alpha', { unitsDoneSinceAssess: 0 });

    // Child subagent session resolves to same summary
    state.childToRootSession.set('subagent-1', 'sess-1');
    expect(service.getActiveRunSummary('subagent-1')).toEqual(summary1);

    // Ripple invalidation marks O-1 stale, lowers provenReqs from 2 to 1, and triggers assessDue=true
    const invalidated = store.invalidateOraclesByPaths('run-alpha', ['src/auth.ts']);
    expect(invalidated).toEqual(['O-1']);
    const summaryStale = service.getActiveRunSummary('sess-1');
    expect(summaryStale?.workspaceTreeEpoch).toBe(1);
    expect(summaryStale?.staleOracles).toBe(1);
    expect(summaryStale?.provenReqs).toBe(1);
    expect(summaryStale?.assessDue).toBe(true);

    // Transition to PAUSED with event log records pauseReason
    store.runInShortTx((tx) => {
      tx.updateRunState('run-alpha', 'PAUSED', null);
      tx.appendEvent('run-alpha', 'transition', JSON.stringify({ from: 'EXECUTING', to: 'PAUSED', reason: 'BUDGET_EXCEEDED' }));
    });
    const summaryPaused = service.getActiveRunSummary('sess-1');
    expect(summaryPaused?.state).toBe('PAUSED');
    expect(summaryPaused?.pauseReason).toBe('BUDGET_EXCEEDED');

    // Resume clears pauseReason; subsequent pause using runtimeState.pauseReasons fallback works
    store.runInShortTx((tx) => {
      tx.updateRunState('run-alpha', 'EXECUTING', null);
      tx.appendEvent('run-alpha', 'transition', JSON.stringify({ from: 'PAUSED', to: 'EXECUTING' }));
    });
    expect(service.getActiveRunSummary('sess-1')?.pauseReason).toBeNull();

    store.updateRunFields('run-alpha', { state: 'PAUSED' });
    state.pauseReasons.set('run-alpha', 'HUMAN_PAUSE');
    expect(service.getActiveRunSummary('sess-1')?.pauseReason).toBe('HUMAN_PAUSE');

    // Closing run to IDLE makes getActiveRunSummary return null
    store.runInShortTx((tx) => {
      tx.updateRunState('run-alpha', 'IDLE', 'completed');
    });
    expect(service.getActiveRunSummary('sess-1')).toBeNull();
  });
});
