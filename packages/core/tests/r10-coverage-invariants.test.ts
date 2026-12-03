/**
 * V2-R10 Item 1: Unrefined `is_sketch=1` slices must never close out to IDLE (completed).
 */
import { describe, expect, it } from 'vitest';
import { computeInvariants } from '../src/coverage-graph.js';
import { transitionRun } from '../src/fsm.js';
import type { InvariantEvidence, OracleRecord, RequirementRecord, RunSnapshot, WorkUnitRecord } from '../src/types.js';

const req = (reqId: string): RequirementRecord => ({
  reqId,
  kind: 'REQ',
  status: 'active',
  statement: `Requirement ${reqId}`,
  revisionIntroduced: 1,
});

const unit = (overrides: Partial<WorkUnitRecord> & Pick<WorkUnitRecord, 'unitId'>): WorkUnitRecord => ({
  parentId: null,
  kind: 'task',
  seq: 1,
  wave: 1,
  isSketch: false,
  title: overrides.unitId,
  reqIds: [],
  dependsOn: [],
  allowedWriteGlobs: ['src/**'],
  retryRung: 0,
  status: 'done',
  commitSha: null,
  ...overrides,
});

const oracle = (oracleId: string, reqIds: string[]): OracleRecord => ({
  oracleId,
  reqIds,
  kind: 'unit',
  argv: ['vitest'],
  proofStatus: 'proven',
  dirtyEpoch: 1,
  provenEpoch: 1,
  lastExitCode: 0,
});

const greenEvidence = (): InvariantEvidence => ({
  controlPlaneOk: true,
  antiSlopOk: true,
  architectureOk: true,
  ledgerOk: true,
  attestationOk: true,
});

function snapshotWithSketch(sketchStatus: WorkUnitRecord['status'] = 'sketch', tier: 2 | 3 = 2): RunSnapshot {
  return {
    runId: 'run-sketch-closeout',
    tier,
    state: 'VERIFYING',
    outcome: null,
    workspaceTreeEpoch: 1,
    objectiveRevision: 1,
    ultracodeClarified: true,
    humanAmendAuthorized: false,
    activeUnitId: null,
    activeUnitHasDiff: false,
    cleanWorkspace: true,
    backgroundWriters: 0,
    pendingFirewallRollbacks: 0,
    pendingAmendments: 0,
    unitsDoneSinceAssess: 1,
    remediationRounds: 0,
    maxRemediationRounds: 3,
    lastAssessEpoch: 1,
    lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
    budget: { maxUsd: null, spentUsd: 0, maxTokens: null, spentTokens: 0, maxHours: null, elapsedHours: 0 },
    requirements: [req('REQ-1')],
    units: [
      unit({ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, status: 'done', reqIds: ['REQ-1'] }),
      unit({ unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, status: 'done', reqIds: ['REQ-1'] }),
      unit({ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, status: sketchStatus, reqIds: ['REQ-1'] }),
    ],
    oracles: [oracle('O-1', ['REQ-1'])],
    invariantEvidence: greenEvidence(),
  };
}

describe('R10 Item 1: unrefined sketch slice closeout invariant', () => {
  it('blocks computeInvariants and all_invariants_closed when any live sketch slice remains (T2 & T3)', () => {
    for (const tier of [2, 3] as const) {
      for (const status of ['sketch', 'done'] as const) {
        const snap = snapshotWithSketch(status, tier);
        const inv = computeInvariants(snap);
        expect(inv.i1RequirementToProof).toBe(false);
        expect(inv.allClosed).toBe(false);
        expect(inv.uncoveredReqIds.some((id) => /I-SKETCH|unrefined sketch slice/i.test(id))).toBe(true);

        const tr = transitionRun(snap, { type: 'all_invariants_closed' });
        expect(tr.ok).toBe(false);
        if (!tr.ok) {
          expect(tr.code).toBe('GUARD_BLOCKED');
          expect(tr.reason).toMatch(/I-SKETCH|unrefined sketch slice/i);
        }
      }
    }
  });

  it('passes once the sketch slice is refined or retired', () => {
    const retired = snapshotWithSketch('retired', 3);
    expect(computeInvariants(retired).allClosed).toBe(true);
    expect(transitionRun(retired, { type: 'all_invariants_closed' }).ok).toBe(true);

    const refined: RunSnapshot = {
      ...snapshotWithSketch('done', 3),
      units: [
        unit({ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, status: 'done', reqIds: ['REQ-1'] }),
        unit({ unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, status: 'done', reqIds: ['REQ-1'] }),
        unit({ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: false, status: 'done', reqIds: ['REQ-1'] }),
      ],
    };
    expect(computeInvariants(refined).allClosed).toBe(true);
    expect(transitionRun(refined, { type: 'all_invariants_closed' }).ok).toBe(true);
  });
});
