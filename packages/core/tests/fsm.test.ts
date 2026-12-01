import { describe, expect, it } from 'vitest';
import { allowedEventsFrom, FSM_EDGES, RUN_STATES, transitionRun } from '../src/fsm.js';
import type {
  AssessVerdict,
  BudgetSnapshot,
  InvariantEvidence,
  OracleRecord,
  PauseReason,
  RequirementRecord,
  RunEvent,
  RunEventType,
  RunSnapshot,
  RunState,
  WorkUnitRecord,
} from '../src/types.js';

function makeRequirement(overrides: Partial<RequirementRecord> = {}): RequirementRecord {
  return {
    reqId: 'REQ-1',
    kind: 'REQ',
    status: 'active',
    statement: 'Implement core FSM transition guards',
    revisionIntroduced: 1,
    ...overrides,
  };
}

function makeUnit(overrides: Partial<WorkUnitRecord> = {}): WorkUnitRecord {
  return {
    unitId: 'U-1',
    parentId: null,
    kind: 'slice',
    seq: 1,
    wave: 0,
    isSketch: false,
    title: 'Slice 1',
    reqIds: ['REQ-1'],
    dependsOn: [],
    allowedWriteGlobs: ['packages/core/src/**/*.ts'],
    retryRung: 0,
    status: 'pending',
    commitSha: null,
    ...overrides,
  };
}

function makeOracle(overrides: Partial<OracleRecord> = {}): OracleRecord {
  return {
    oracleId: 'O-1',
    reqIds: ['REQ-1'],
    kind: 'unit',
    argv: ['pnpm', 'exec', 'vitest', 'run'],
    proofStatus: 'proven',
    dirtyEpoch: 1,
    provenEpoch: 1,
    lastExitCode: 0,
    ...overrides,
  };
}

function makeBudget(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    maxUsd: 10,
    spentUsd: 1,
    maxTokens: 100_000,
    spentTokens: 10_000,
    maxHours: 4,
    elapsedHours: 0.5,
    ...overrides,
  };
}

function makeEvidence(overrides: Partial<InvariantEvidence> = {}): InvariantEvidence {
  return {
    controlPlaneOk: true,
    antiSlopOk: true,
    architectureOk: true,
    ledgerOk: true,
    attestationOk: true,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-001',
    tier: 2,
    state: 'IDLE',
    outcome: null,
    workspaceTreeEpoch: 1,
    objectiveRevision: 1,
    ultracodeClarified: false,
    humanAmendAuthorized: false,
    activeUnitId: 'U-1',
    activeUnitHasDiff: true,
    cleanWorkspace: true,
    backgroundWriters: 0,
    pendingFirewallRollbacks: 0,
    pendingAmendments: 0,
    unitsDoneSinceAssess: 0,
    remediationRounds: 0,
    maxRemediationRounds: 3,
    lastAssessEpoch: null,
    lastAssessVerdict: null,
    budget: makeBudget(),
    requirements: [makeRequirement()],
    units: [makeUnit()],
    oracles: [makeOracle()],
    invariantEvidence: makeEvidence(),
    ...overrides,
  };
}

const SAMPLE_EVENTS: Record<RunEventType, RunEvent> = {
  start_run: { type: 'start_run' },
  cancel: { type: 'cancel' },
  pause_scoping: { type: 'pause_scoping', reason: 'HUMAN_PAUSE' },
  plan_locked: { type: 'plan_locked' },
  amend_or_refine: { type: 'amend_or_refine', mode: 'amend' },
  unit_ready: { type: 'unit_ready' },
  pause_or_stop: { type: 'pause_or_stop', reason: 'HUMAN_PAUSE' },
  retry_or_advance: { type: 'retry_or_advance', mode: 'retry' },
  refine_next_slice: { type: 'refine_next_slice' },
  breaker_or_redline: { type: 'breaker_or_redline', reason: 'R3_BREAKER' },
  all_invariants_closed: { type: 'all_invariants_closed' },
  resume_exec: { type: 'resume_exec' },
  resume_replan: { type: 'resume_replan' },
  abort: { type: 'abort' },
};

describe('FSM metadata integrity', () => {
  it('defines exactly 5 run states in canonical order', () => {
    expect(RUN_STATES).toEqual(['IDLE', 'SCOPING', 'EXECUTING', 'VERIFYING', 'PAUSED']);
    expect(new Set(RUN_STATES).size).toBe(5);
  });

  it('defines exactly 14 unique (from, event) edges matching ARCHITECTURE.md §5.2', () => {
    expect(FSM_EDGES).toEqual([
      { edge: 1, from: 'IDLE', event: 'start_run', to: 'SCOPING' },
      { edge: 2, from: 'SCOPING', event: 'cancel', to: 'IDLE' },
      { edge: 3, from: 'SCOPING', event: 'pause_scoping', to: 'PAUSED' },
      { edge: 4, from: 'SCOPING', event: 'plan_locked', to: 'EXECUTING' },
      { edge: 5, from: 'EXECUTING', event: 'amend_or_refine', to: 'SCOPING' },
      { edge: 6, from: 'EXECUTING', event: 'unit_ready', to: 'VERIFYING' },
      { edge: 7, from: 'EXECUTING', event: 'pause_or_stop', to: 'PAUSED' },
      { edge: 8, from: 'VERIFYING', event: 'retry_or_advance', to: 'EXECUTING' },
      { edge: 9, from: 'VERIFYING', event: 'refine_next_slice', to: 'SCOPING' },
      { edge: 10, from: 'VERIFYING', event: 'breaker_or_redline', to: 'PAUSED' },
      { edge: 11, from: 'VERIFYING', event: 'all_invariants_closed', to: 'IDLE' },
      { edge: 12, from: 'PAUSED', event: 'resume_exec', to: 'EXECUTING' },
      { edge: 13, from: 'PAUSED', event: 'resume_replan', to: 'SCOPING' },
      { edge: 14, from: 'PAUSED', event: 'abort', to: 'IDLE' },
    ]);

    const pairKeys = FSM_EDGES.map((e) => `${e.from}::${e.event}`);
    expect(new Set(pairKeys).size).toBe(14);
    expect(new Set(FSM_EDGES.map((e) => e.event)).size).toBe(14);
  });

  it('returns the exact allowed events from each state via allowedEventsFrom', () => {
    const expectedByState: Record<RunState, readonly RunEventType[]> = {
      IDLE: ['start_run'],
      SCOPING: ['cancel', 'pause_scoping', 'plan_locked'],
      EXECUTING: ['amend_or_refine', 'unit_ready', 'pause_or_stop'],
      VERIFYING: ['retry_or_advance', 'refine_next_slice', 'breaker_or_redline', 'all_invariants_closed'],
      PAUSED: ['resume_exec', 'resume_replan', 'abort'],
    };

    for (const state of RUN_STATES) {
      expect(allowedEventsFrom(state)).toEqual(expectedByState[state]);
    }
  });
});

describe('Exhaustive 5x14 invalid transition matrix', () => {
  it('rejects every disallowed (state, event) pair with INVALID_TRANSITION', () => {
    const allowedPairs = new Set(FSM_EDGES.map((e) => `${e.from}::${e.event}`));
    const allEventTypes = Object.keys(SAMPLE_EVENTS) as RunEventType[];
    expect(allEventTypes).toHaveLength(14);

    let disallowedCount = 0;
    for (const state of RUN_STATES) {
      for (const eventType of allEventTypes) {
        if (allowedPairs.has(`${state}::${eventType}`)) continue;
        disallowedCount += 1;
        const snapshot = makeSnapshot({ state });
        const result = transitionRun(snapshot, SAMPLE_EVENTS[eventType]);
        expect(result.ok, `expected (${state}, ${eventType}) to be rejected`).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe('INVALID_TRANSITION');
          expect(result.reason).toContain(state);
          expect(result.reason).toContain(eventType);
        }
      }
    }

    expect(disallowedCount).toBe(RUN_STATES.length * allEventTypes.length - FSM_EDGES.length);
    expect(disallowedCount).toBe(56);
  });
});

describe('Edge 1: IDLE + start_run -> SCOPING', () => {
  it('accepts T2 and T3 runs', () => {
    for (const tier of [2, 3] as const) {
      const result = transitionRun(makeSnapshot({ state: 'IDLE', tier }), { type: 'start_run' });
      expect(result).toEqual({
        ok: true,
        event: 'start_run',
        from: 'IDLE',
        to: 'SCOPING',
        outcome: null,
      });
    }
  });

  it('rejects T0 and T1 runs with INVALID_TRANSITION', () => {
    for (const tier of [0, 1] as const) {
      const result = transitionRun(makeSnapshot({ state: 'IDLE', tier }), { type: 'start_run' });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_TRANSITION');
      }
    }
  });
});

describe('Edge 2: SCOPING + cancel -> IDLE (outcome: cancelled)', () => {
  it('succeeds when workspace is clean', () => {
    const result = transitionRun(makeSnapshot({ state: 'SCOPING', cleanWorkspace: true }), {
      type: 'cancel',
    });
    expect(result).toEqual({
      ok: true,
      event: 'cancel',
      from: 'SCOPING',
      to: 'IDLE',
      outcome: 'cancelled',
    });
  });

  it('rejects with GUARD_BLOCKED when workspace has dirty changes', () => {
    const result = transitionRun(makeSnapshot({ state: 'SCOPING', cleanWorkspace: false }), {
      type: 'cancel',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });
});

describe('Edge 3: SCOPING + pause_scoping -> PAUSED', () => {
  it.each<PauseReason>(['HUMAN_PAUSE', 'CONTROL_PLANE_TAMPERED', 'PREFLIGHT_FAILED', 'CLARIFICATION_TIMEOUT'])(
    'succeeds for %s',
    (reason) => {
      const result = transitionRun(makeSnapshot({ state: 'SCOPING' }), {
        type: 'pause_scoping',
        reason,
      });
      expect(result).toEqual({
        ok: true,
        event: 'pause_scoping',
        from: 'SCOPING',
        to: 'PAUSED',
        outcome: null,
      });
    },
  );

  it('succeeds for justified BUDGET_EXCEEDED', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      budget: makeBudget({ maxUsd: 5, spentUsd: 5 }),
    });
    const result = transitionRun(snapshot, { type: 'pause_scoping', reason: 'BUDGET_EXCEEDED' });
    expect(result).toEqual({
      ok: true,
      event: 'pause_scoping',
      from: 'SCOPING',
      to: 'PAUSED',
      outcome: null,
    });
  });

  it('rejects unjustified BUDGET_EXCEEDED with GUARD_BLOCKED', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      budget: makeBudget({
        maxUsd: 10,
        spentUsd: 9.99,
        maxTokens: 100_000,
        spentTokens: 99_999,
        maxHours: 4,
        elapsedHours: 3.9,
      }),
    });
    const result = transitionRun(snapshot, { type: 'pause_scoping', reason: 'BUDGET_EXCEEDED' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });

  it('rejects BUDGET_EXCEEDED when all budget caps are null', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      budget: makeBudget({ maxUsd: null, maxTokens: null, maxHours: null }),
    });
    const result = transitionRun(snapshot, { type: 'pause_scoping', reason: 'BUDGET_EXCEEDED' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });
});

describe('Edge 4: SCOPING + plan_locked -> EXECUTING', () => {
  it('succeeds when lockPlanGaps is empty (T2 and clarified T3)', () => {
    const t2 = transitionRun(makeSnapshot({ state: 'SCOPING', tier: 2 }), { type: 'plan_locked' });
    expect(t2).toEqual({
      ok: true,
      event: 'plan_locked',
      from: 'SCOPING',
      to: 'EXECUTING',
      outcome: null,
    });

    const t3 = transitionRun(
      makeSnapshot({ state: 'SCOPING', tier: 3, ultracodeClarified: true }),
      { type: 'plan_locked' },
    );
    expect(t3).toEqual({
      ok: true,
      event: 'plan_locked',
      from: 'SCOPING',
      to: 'EXECUTING',
      outcome: null,
    });
  });

  it('succeeds for pure doc/config requirements without behavioral oracle', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      units: [makeUnit({ allowedWriteGlobs: ['docs/guide.md', 'config.json'] })],
      oracles: [],
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(true);
  });

  it('rejects with GUARD_BLOCKED when an active requirement lacks a bound unit', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      units: [],
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain('REQ_WITHOUT_UNIT');
    }
  });

  it('rejects with GUARD_BLOCKED when missing behavioral oracle (none or only static)', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      oracles: [makeOracle({ kind: 'static' })],
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain('REQ_WITHOUT_BEHAVIORAL_ORACLE');
    }
  });

  it('rejects with GUARD_BLOCKED when T3 is not clarified', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      tier: 3,
      ultracodeClarified: false,
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain('T3_NOT_CLARIFIED');
    }
  });

  it('rejects with GUARD_BLOCKED when current slice is still a sketch', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      units: [makeUnit({ kind: 'slice', isSketch: true, status: 'sketch' })],
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain('CURRENT_SLICE_IS_SKETCH');
    }
  });

  it('rejects with GUARD_BLOCKED when refined slice drops sketchReqIds', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      requirements: [makeRequirement({ reqId: 'REQ-1' }), makeRequirement({ reqId: 'REQ-2' })],
      units: [
        makeUnit({
          unitId: 'U-1',
          isSketch: false,
          sketchReqIds: ['REQ-1', 'REQ-2'],
          reqIds: ['REQ-1'],
        }),
        makeUnit({
          unitId: 'U-2',
          kind: 'task',
          seq: 2,
          reqIds: ['REQ-2'],
        }),
      ],
      oracles: [makeOracle({ reqIds: ['REQ-1', 'REQ-2'] })],
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain('SKETCH_REQ_SUPERSET_VIOLATION');
    }
  });

  it('rejects with GUARD_BLOCKED when unit dependencies form a cycle', () => {
    const snapshot = makeSnapshot({
      state: 'SCOPING',
      units: [
        makeUnit({ unitId: 'U-1', seq: 1, dependsOn: ['U-2'] }),
        makeUnit({ unitId: 'U-2', kind: 'task', seq: 2, dependsOn: ['U-1'] }),
      ],
    });
    const result = transitionRun(snapshot, { type: 'plan_locked' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain('DEPENDENCY_CYCLE');
    }
  });
});

describe('Edge 5: EXECUTING + amend_or_refine -> SCOPING', () => {
  it('succeeds for mode=amend when humanAmendAuthorized is true', () => {
    const snapshot = makeSnapshot({ state: 'EXECUTING', humanAmendAuthorized: true });
    const result = transitionRun(snapshot, { type: 'amend_or_refine', mode: 'amend' });
    expect(result).toEqual({
      ok: true,
      event: 'amend_or_refine',
      from: 'EXECUTING',
      to: 'SCOPING',
      outcome: null,
    });
  });

  it('rejects mode=amend with GUARD_BLOCKED when humanAmendAuthorized is false', () => {
    const snapshot = makeSnapshot({ state: 'EXECUTING', humanAmendAuthorized: false });
    const result = transitionRun(snapshot, { type: 'amend_or_refine', mode: 'amend' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });

  it('succeeds for mode=refine when an active sketch slice exists', () => {
    const snapshot = makeSnapshot({
      state: 'EXECUTING',
      units: [
        makeUnit({ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, status: 'in_progress' }),
        makeUnit({ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, status: 'sketch' }),
      ],
    });
    const result = transitionRun(snapshot, { type: 'amend_or_refine', mode: 'refine' });
    expect(result).toEqual({
      ok: true,
      event: 'amend_or_refine',
      from: 'EXECUTING',
      to: 'SCOPING',
      outcome: null,
    });
  });

  it('rejects mode=refine with GUARD_BLOCKED when no active sketch slice exists', () => {
    const cases: readonly WorkUnitRecord[][] = [
      [makeUnit({ unitId: 'S-1', kind: 'slice', isSketch: false, status: 'in_progress' })],
      [makeUnit({ unitId: 'S-2', kind: 'slice', isSketch: true, status: 'done' })],
      [makeUnit({ unitId: 'S-3', kind: 'slice', isSketch: true, status: 'retired' })],
      [makeUnit({ unitId: 'T-1', kind: 'task', isSketch: true, status: 'sketch' })],
    ];

    for (const units of cases) {
      const result = transitionRun(makeSnapshot({ state: 'EXECUTING', units }), {
        type: 'amend_or_refine',
        mode: 'refine',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('GUARD_BLOCKED');
      }
    }
  });
});

describe('Edge 6: EXECUTING + unit_ready -> VERIFYING', () => {
  it('succeeds with activeUnitId, diff, 0 backgroundWriters, and 0 pendingFirewallRollbacks', () => {
    const snapshot = makeSnapshot({
      state: 'EXECUTING',
      activeUnitId: 'U-1',
      activeUnitHasDiff: true,
      backgroundWriters: 0,
      pendingFirewallRollbacks: 0,
      units: [makeUnit({ status: 'in_progress' })],
    });
    const result = transitionRun(snapshot, { type: 'unit_ready' });
    expect(result).toEqual({
      ok: true,
      event: 'unit_ready',
      from: 'EXECUTING',
      to: 'VERIFYING',
      outcome: null,
    });
  });

  it('rejects with GUARD_BLOCKED when activeUnitId is null', () => {
    const result = transitionRun(
      makeSnapshot({ state: 'EXECUTING', activeUnitId: null, activeUnitHasDiff: true }),
      { type: 'unit_ready' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });

  it('rejects with GUARD_BLOCKED when activeUnitHasDiff is false', () => {
    const result = transitionRun(
      makeSnapshot({ state: 'EXECUTING', activeUnitId: 'U-1', activeUnitHasDiff: false, units: [makeUnit({ status: 'in_progress' })] }),
      { type: 'unit_ready' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });

  it('rejects with BACKGROUND_JOB_ACTIVE when backgroundWriters > 0', () => {
    const result = transitionRun(
      makeSnapshot({ state: 'EXECUTING', backgroundWriters: 2, units: [makeUnit({ status: 'in_progress' })] }),
      { type: 'unit_ready' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('BACKGROUND_JOB_ACTIVE');
    }
  });

  it('rejects with FIREWALL_BLOCKED when pendingFirewallRollbacks > 0', () => {
    const result = transitionRun(
      makeSnapshot({ state: 'EXECUTING', pendingFirewallRollbacks: 1, units: [makeUnit({ status: 'in_progress' })] }),
      { type: 'unit_ready' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('FIREWALL_BLOCKED');
    }
  });
});

describe('Edge 7: EXECUTING + pause_or_stop -> PAUSED', () => {
  it.each<PauseReason>(['CONTROL_PLANE_TAMPERED', 'UNCLOSED_RUN_STALL', 'HUMAN_PAUSE', 'PHYSICAL_REDLINE'])(
    'succeeds for %s',
    (reason) => {
      const result = transitionRun(makeSnapshot({ state: 'EXECUTING' }), {
        type: 'pause_or_stop',
        reason,
      });
      expect(result).toEqual({
        ok: true,
        event: 'pause_or_stop',
        from: 'EXECUTING',
        to: 'PAUSED',
        outcome: null,
      });
    },
  );

  it.each<[string, BudgetSnapshot]>([
    ['usd ceiling reached', makeBudget({ maxUsd: 10, spentUsd: 10, maxTokens: null, maxHours: null })],
    ['usd ceiling exceeded', makeBudget({ maxUsd: 10, spentUsd: 12.5, maxTokens: null, maxHours: null })],
    ['token ceiling reached', makeBudget({ maxUsd: null, maxTokens: 50_000, spentTokens: 50_000, maxHours: null })],
    ['hours ceiling reached', makeBudget({ maxUsd: null, maxTokens: null, maxHours: 2, elapsedHours: 2 })],
  ])('succeeds for justified BUDGET_EXCEEDED (%s)', (_label, budget) => {
    const result = transitionRun(makeSnapshot({ state: 'EXECUTING', budget }), {
      type: 'pause_or_stop',
      reason: 'BUDGET_EXCEEDED',
    });
    expect(result).toEqual({
      ok: true,
      event: 'pause_or_stop',
      from: 'EXECUTING',
      to: 'PAUSED',
      outcome: null,
    });
  });

  it('rejects unjustified BUDGET_EXCEEDED with GUARD_BLOCKED', () => {
    const result = transitionRun(
      makeSnapshot({
        state: 'EXECUTING',
        budget: makeBudget({
          maxUsd: 10,
          spentUsd: 5,
          maxTokens: 100_000,
          spentTokens: 50_000,
          maxHours: 4,
          elapsedHours: 1,
        }),
      }),
      { type: 'pause_or_stop', reason: 'BUDGET_EXCEEDED' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });
});

describe('Edge 8: VERIFYING + retry_or_advance -> EXECUTING', () => {
  it('succeeds for mode=retry when active unit has retryRung < 3', () => {
    for (const retryRung of [0, 1, 2]) {
      const snapshot = makeSnapshot({
        state: 'VERIFYING',
        activeUnitId: 'U-1',
        units: [makeUnit({ unitId: 'U-1', retryRung, status: 'verifying' })],
      });
      const result = transitionRun(snapshot, { type: 'retry_or_advance', mode: 'retry' });
      expect(result).toEqual({
        ok: true,
        event: 'retry_or_advance',
        from: 'VERIFYING',
        to: 'EXECUTING',
        outcome: null,
      });
    }
  });

  it('rejects mode=retry with GUARD_BLOCKED when retryRung >= 3', () => {
    for (const retryRung of [3, 4]) {
      const snapshot = makeSnapshot({
        state: 'VERIFYING',
        activeUnitId: 'U-1',
        units: [makeUnit({ unitId: 'U-1', retryRung, status: 'verifying' })],
      });
      const result = transitionRun(snapshot, { type: 'retry_or_advance', mode: 'retry' });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('GUARD_BLOCKED');
      }
    }
  });

  it('rejects mode=retry with GUARD_BLOCKED when there is no active unit', () => {
    const nullActive = transitionRun(
      makeSnapshot({ state: 'VERIFYING', activeUnitId: null }),
      { type: 'retry_or_advance', mode: 'retry' },
    );
    expect(nullActive.ok).toBe(false);
    if (!nullActive.ok) expect(nullActive.code).toBe('GUARD_BLOCKED');

    const unknownActive = transitionRun(
      makeSnapshot({ state: 'VERIFYING', activeUnitId: 'U-MISSING' }),
      { type: 'retry_or_advance', mode: 'retry' },
    );
    expect(unknownActive.ok).toBe(false);
    if (!unknownActive.ok) expect(unknownActive.code).toBe('GUARD_BLOCKED');
  });

  it('succeeds for mode=advance when a pending unit exists', () => {
    const snapshot = makeSnapshot({
      state: 'VERIFYING',
      units: [
        makeUnit({ unitId: 'U-1', seq: 1, status: 'done' }),
        makeUnit({ unitId: 'U-2', seq: 2, status: 'pending' }),
      ],
    });
    const result = transitionRun(snapshot, { type: 'retry_or_advance', mode: 'advance' });
    expect(result).toEqual({
      ok: true,
      event: 'retry_or_advance',
      from: 'VERIFYING',
      to: 'EXECUTING',
      outcome: null,
    });
  });

  it('succeeds for mode=advance when activeUnitId is null and a pending unit exists', () => {
    const snapshot = makeSnapshot({
      state: 'VERIFYING',
      activeUnitId: null,
      units: [
        makeUnit({ unitId: 'U-1', seq: 1, status: 'done' }),
        makeUnit({ unitId: 'U-2', seq: 2, status: 'pending' }),
      ],
    });
    const result = transitionRun(snapshot, { type: 'retry_or_advance', mode: 'advance' });
    expect(result).toEqual({
      ok: true,
      event: 'retry_or_advance',
      from: 'VERIFYING',
      to: 'EXECUTING',
      outcome: null,
    });
  });

  it('rejects mode=advance with GUARD_BLOCKED when activeUnitId is uncompleted or missing', () => {
    for (const status of ['verifying', 'in_progress', 'pending', 'sketch', 'blocked_by_upstream', 'retired'] as const) {
      const snapshot = makeSnapshot({
        state: 'VERIFYING',
        activeUnitId: 'U-1',
        units: [
          makeUnit({ unitId: 'U-1', seq: 1, status }),
          makeUnit({ unitId: 'U-2', seq: 2, status: 'pending' }),
        ],
      });
      const result = transitionRun(snapshot, { type: 'retry_or_advance', mode: 'advance' });
      expect(result.ok, `expected advance to reject when active unit status is ${status}`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('GUARD_BLOCKED');
      }
    }

    const missingActive = transitionRun(
      makeSnapshot({
        state: 'VERIFYING',
        activeUnitId: 'U-MISSING',
        units: [
          makeUnit({ unitId: 'U-1', seq: 1, status: 'done' }),
          makeUnit({ unitId: 'U-2', seq: 2, status: 'pending' }),
        ],
      }),
      { type: 'retry_or_advance', mode: 'advance' },
    );
    expect(missingActive.ok).toBe(false);
    if (!missingActive.ok) {
      expect(missingActive.code).toBe('GUARD_BLOCKED');
    }
  });

  it('rejects mode=advance with GUARD_BLOCKED when no pending unit exists', () => {
    const snapshot = makeSnapshot({
      state: 'VERIFYING',
      units: [
        makeUnit({ unitId: 'U-1', seq: 1, status: 'done' }),
        makeUnit({ unitId: 'U-2', seq: 2, status: 'sketch', isSketch: true }),
      ],
    });
    const result = transitionRun(snapshot, { type: 'retry_or_advance', mode: 'advance' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });
});

describe('Edge 9: VERIFYING + refine_next_slice -> SCOPING', () => {
  it('succeeds when lastAssessVerdict is REFINE_NEXT_SLICE and currentSlice is a sketch', () => {
    const snapshot = makeSnapshot({
      state: 'VERIFYING',
      lastAssessVerdict: 'REFINE_NEXT_SLICE',
      units: [
        makeUnit({ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, status: 'done' }),
        makeUnit({ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, status: 'sketch' }),
      ],
    });
    const result = transitionRun(snapshot, { type: 'refine_next_slice' });
    expect(result).toEqual({
      ok: true,
      event: 'refine_next_slice',
      from: 'VERIFYING',
      to: 'SCOPING',
      outcome: null,
    });
  });

  it.each<AssessVerdict | null>([
    null,
    'CONTINUE',
    'REMEDIATION_REQUIRED',
    'READY_FOR_100PCT_CLOSEOUT',
    'PAUSE_FOR_HUMAN',
  ])('rejects with GUARD_BLOCKED when lastAssessVerdict is %s', (verdict) => {
    const snapshot = makeSnapshot({
      state: 'VERIFYING',
      lastAssessVerdict: verdict,
      units: [makeUnit({ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, status: 'sketch' })],
    });
    const result = transitionRun(snapshot, { type: 'refine_next_slice' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
    }
  });

  it('rejects with GUARD_BLOCKED when currentSlice is not a sketch or missing', () => {
    const nonSketch = transitionRun(
      makeSnapshot({
        state: 'VERIFYING',
        lastAssessVerdict: 'REFINE_NEXT_SLICE',
        units: [
          makeUnit({ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, status: 'pending' }),
          makeUnit({ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, status: 'sketch' }),
        ],
      }),
      { type: 'refine_next_slice' },
    );
    expect(nonSketch.ok).toBe(false);
    if (!nonSketch.ok) expect(nonSketch.code).toBe('GUARD_BLOCKED');

    const noSlice = transitionRun(
      makeSnapshot({
        state: 'VERIFYING',
        lastAssessVerdict: 'REFINE_NEXT_SLICE',
        units: [makeUnit({ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, status: 'done' })],
      }),
      { type: 'refine_next_slice' },
    );
    expect(noSlice.ok).toBe(false);
    if (!noSlice.ok) expect(noSlice.code).toBe('GUARD_BLOCKED');
  });
});

describe('Edge 10: VERIFYING + breaker_or_redline -> PAUSED', () => {
  it.each<PauseReason>([
    'R3_BREAKER',
    'FLAKY_STORM_EXCEEDED',
    'CONTROL_PLANE_TAMPERED',
    'UNCLOSED_RUN_STALL',
    'C5_DEADLOCK',
    'PHYSICAL_REDLINE',
    'INFRA_UNHEALTHY',
  ])('succeeds for %s', (reason) => {
    const result = transitionRun(makeSnapshot({ state: 'VERIFYING' }), {
      type: 'breaker_or_redline',
      reason,
    });
    expect(result).toEqual({
      ok: true,
      event: 'breaker_or_redline',
      from: 'VERIFYING',
      to: 'PAUSED',
      outcome: null,
    });
  });

  it('succeeds for justified REMEDIATION_LIMIT_REACHED (at or above max)', () => {
    for (const remediationRounds of [3, 4]) {
      const result = transitionRun(
        makeSnapshot({ state: 'VERIFYING', remediationRounds, maxRemediationRounds: 3 }),
        { type: 'breaker_or_redline', reason: 'REMEDIATION_LIMIT_REACHED' },
      );
      expect(result).toEqual({
        ok: true,
        event: 'breaker_or_redline',
        from: 'VERIFYING',
        to: 'PAUSED',
        outcome: null,
      });
    }
  });

  it('succeeds for REMEDIATION_LIMIT_REACHED when duplicateGapDetected is true below max', () => {
    for (const remediationRounds of [0, 1, 2]) {
      const result = transitionRun(
        makeSnapshot({
          state: 'VERIFYING',
          remediationRounds,
          maxRemediationRounds: 3,
          duplicateGapDetected: true,
        }),
        { type: 'breaker_or_redline', reason: 'REMEDIATION_LIMIT_REACHED' },
      );
      expect(result).toEqual({
        ok: true,
        event: 'breaker_or_redline',
        from: 'VERIFYING',
        to: 'PAUSED',
        outcome: null,
      });
    }
  });

  it('rejects unjustified REMEDIATION_LIMIT_REACHED with GUARD_BLOCKED', () => {
    for (const duplicateGapDetected of [undefined, false] as const) {
      const result = transitionRun(
        makeSnapshot({
          state: 'VERIFYING',
          remediationRounds: 2,
          maxRemediationRounds: 3,
          ...(duplicateGapDetected !== undefined ? { duplicateGapDetected } : {}),
        }),
        { type: 'breaker_or_redline', reason: 'REMEDIATION_LIMIT_REACHED' },
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('GUARD_BLOCKED');
      }
    }
  });
});

describe('Edge 11: VERIFYING + all_invariants_closed -> IDLE (outcome: completed)', () => {
  function closedSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
    return makeSnapshot({
      state: 'VERIFYING',
      tier: 2,
      workspaceTreeEpoch: 3,
      units: [makeUnit({ status: 'done' })],
      oracles: [makeOracle({ proofStatus: 'proven', dirtyEpoch: 3, provenEpoch: 3 })],
      pendingAmendments: 0,
      invariantEvidence: makeEvidence({
        controlPlaneOk: true,
        antiSlopOk: true,
        architectureOk: true,
        ledgerOk: true,
        attestationOk: true,
      }),
      ...overrides,
    });
  }

  it('succeeds for T2 when I1-I5 are all closed even without T3 assessment or attestation', () => {
    const snapshot = closedSnapshot({
      tier: 2,
      ultracodeClarified: false,
      lastAssessEpoch: null,
      lastAssessVerdict: null,
      invariantEvidence: makeEvidence({ attestationOk: false }),
    });
    const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
    expect(result).toEqual({
      ok: true,
      event: 'all_invariants_closed',
      from: 'VERIFYING',
      to: 'IDLE',
      outcome: 'completed',
    });
  });

  it('rejects with GUARD_BLOCKED when I1 is open (unit not done, oracle stale/unproven, or pendingAmendments > 0)', () => {
    const unitNotDone = transitionRun(
      closedSnapshot({ units: [makeUnit({ status: 'verifying' })] }),
      { type: 'all_invariants_closed' },
    );
    expect(unitNotDone.ok).toBe(false);
    if (!unitNotDone.ok) {
      expect(unitNotDone.code).toBe('GUARD_BLOCKED');
      expect(unitNotDone.reason).toContain('I1');
    }

    const oracleStale = transitionRun(
      closedSnapshot({
        oracles: [makeOracle({ proofStatus: 'proven', dirtyEpoch: 4, provenEpoch: 3 })],
      }),
      { type: 'all_invariants_closed' },
    );
    expect(oracleStale.ok).toBe(false);
    if (!oracleStale.ok) {
      expect(oracleStale.code).toBe('GUARD_BLOCKED');
      expect(oracleStale.reason).toContain('I1');
    }

    const oracleUnproven = transitionRun(
      closedSnapshot({
        oracles: [makeOracle({ proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null })],
      }),
      { type: 'all_invariants_closed' },
    );
    expect(oracleUnproven.ok).toBe(false);
    if (!oracleUnproven.ok) {
      expect(oracleUnproven.code).toBe('GUARD_BLOCKED');
    }

    const pendingAmendment = transitionRun(
      closedSnapshot({ pendingAmendments: 1 }),
      { type: 'all_invariants_closed' },
    );
    expect(pendingAmendment.ok).toBe(false);
    if (!pendingAmendment.ok) {
      expect(pendingAmendment.code).toBe('GUARD_BLOCKED');
      expect(pendingAmendment.reason).toContain('pendingAmendments');
    }
  });

  it.each<[keyof InvariantEvidence, string]>([
    ['controlPlaneOk', 'I2'],
    ['antiSlopOk', 'I3'],
    ['architectureOk', 'I4'],
    ['ledgerOk', 'I5'],
  ])('rejects with GUARD_BLOCKED when %s is false (%s)', (field, expectedLabel) => {
    const snapshot = closedSnapshot({
      invariantEvidence: makeEvidence({ [field]: false }),
    });
    const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('GUARD_BLOCKED');
      expect(result.reason).toContain(expectedLabel);
    }
  });

  it('succeeds for T3 when I1-I5 closed and all T3 closeout proofs hold', () => {
    for (const lastAssessEpoch of [3, 4]) {
      const snapshot = closedSnapshot({
        tier: 3,
        workspaceTreeEpoch: 3,
        ultracodeClarified: true,
        lastAssessEpoch,
        lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
        invariantEvidence: makeEvidence({ attestationOk: true }),
      });
      const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
      expect(result).toEqual({
        ok: true,
        event: 'all_invariants_closed',
        from: 'VERIFYING',
        to: 'IDLE',
        outcome: 'completed',
      });
    }
  });

  it('rejects T3 with ULTRACODE_ASSESSMENT_REQUIRED when not clarified', () => {
    const snapshot = closedSnapshot({
      tier: 3,
      workspaceTreeEpoch: 3,
      ultracodeClarified: false,
      lastAssessEpoch: 3,
      lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
      invariantEvidence: makeEvidence({ attestationOk: true }),
    });
    const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('ULTRACODE_ASSESSMENT_REQUIRED');
    }
  });

  it('rejects T3 with ULTRACODE_ASSESSMENT_REQUIRED when lastAssessEpoch is null or stale', () => {
    for (const lastAssessEpoch of [null, 2]) {
      const snapshot = closedSnapshot({
        tier: 3,
        workspaceTreeEpoch: 3,
        ultracodeClarified: true,
        lastAssessEpoch,
        lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
        invariantEvidence: makeEvidence({ attestationOk: true }),
      });
      const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('ULTRACODE_ASSESSMENT_REQUIRED');
      }
    }
  });

  it.each<AssessVerdict | null>([
    null,
    'CONTINUE',
    'REFINE_NEXT_SLICE',
    'REMEDIATION_REQUIRED',
    'PAUSE_FOR_HUMAN',
  ])('rejects T3 with ULTRACODE_ASSESSMENT_REQUIRED when lastAssessVerdict is %s', (verdict) => {
    const snapshot = closedSnapshot({
      tier: 3,
      workspaceTreeEpoch: 3,
      ultracodeClarified: true,
      lastAssessEpoch: 3,
      lastAssessVerdict: verdict,
      invariantEvidence: makeEvidence({ attestationOk: true }),
    });
    const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('ULTRACODE_ASSESSMENT_REQUIRED');
    }
  });

  it('rejects T3 with SHELL_WORKFLOW_REJECTED when attestationOk is false', () => {
    const snapshot = closedSnapshot({
      tier: 3,
      workspaceTreeEpoch: 3,
      ultracodeClarified: true,
      lastAssessEpoch: 3,
      lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
      invariantEvidence: makeEvidence({ attestationOk: false }),
    });
    const result = transitionRun(snapshot, { type: 'all_invariants_closed' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('SHELL_WORKFLOW_REJECTED');
    }
  });
});

describe('Edges 12-14: PAUSED exits', () => {
  it('Edge 12: PAUSED + resume_exec -> EXECUTING', () => {
    const result = transitionRun(makeSnapshot({ state: 'PAUSED' }), { type: 'resume_exec' });
    expect(result).toEqual({
      ok: true,
      event: 'resume_exec',
      from: 'PAUSED',
      to: 'EXECUTING',
      outcome: null,
    });
  });

  it('Edge 13: PAUSED + resume_replan -> SCOPING', () => {
    const result = transitionRun(makeSnapshot({ state: 'PAUSED' }), { type: 'resume_replan' });
    expect(result).toEqual({
      ok: true,
      event: 'resume_replan',
      from: 'PAUSED',
      to: 'SCOPING',
      outcome: null,
    });
  });

  it('Edge 14: PAUSED + abort -> IDLE (outcome: aborted)', () => {
    const result = transitionRun(makeSnapshot({ state: 'PAUSED' }), { type: 'abort' });
    expect(result).toEqual({
      ok: true,
      event: 'abort',
      from: 'PAUSED',
      to: 'IDLE',
      outcome: 'aborted',
    });
  });
});
