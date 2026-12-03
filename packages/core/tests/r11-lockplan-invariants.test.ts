/**
 * V2-R11 Item 2: lock_plan mutation guard rejects overwriting in_progress/verifying/done units
 * and rejects shrinking sketchReqIds/reqIds on incoming sketch units.
 */
import { describe, expect, it } from 'vitest';
import { findLockPlanMutationGap } from '../src/coverage-graph.js';
import type { RequirementRecord, WorkUnitRecord } from '../src/types.js';

const req = (reqId: string, status: RequirementRecord['status'] = 'active'): RequirementRecord => ({
  reqId,
  kind: 'REQ',
  status,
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
  reqIds: ['REQ-1'],
  dependsOn: [],
  allowedWriteGlobs: ['src/**'],
  retryRung: 0,
  status: 'pending',
  commitSha: null,
  ...overrides,
});

describe('R11 Item 2: findLockPlanMutationGap unit status and sketch req invariants', () => {
  it('rejects overwriting in_progress, verifying (task or slice), and done units without /berry amend', () => {
    for (const status of ['in_progress', 'verifying', 'done'] as const) {
      const existing = unit({ unitId: 'U-1', kind: 'task', status });
      const gap = findLockPlanMutationGap({
        existingReqs: [req('REQ-1')],
        existingUnits: [existing],
        existingOracles: [],
        incomingReqs: [],
        incomingUnits: [{ unitId: 'U-1', isSketch: false, reqIds: ['REQ-1'] }],
        incomingOracles: [],
      });
      expect(gap, `status=${status} should be blocked`).not.toBeNull();
      expect(gap).toMatch(/cannot overwrite|amend/i);
    }

    const verifyingSketchSlice = unit({ unitId: 'S-1', kind: 'slice', isSketch: true, status: 'verifying' });
    expect(
      findLockPlanMutationGap({
        existingReqs: [req('REQ-1')],
        existingUnits: [verifyingSketchSlice],
        existingOracles: [],
        incomingReqs: [],
        incomingUnits: [{ unitId: 'S-1', isSketch: false, reqIds: ['REQ-1'] }],
        incomingOracles: [],
      }),
    ).not.toBeNull();

    // Pending and retired units remain overwritable/replaceable.
    expect(
      findLockPlanMutationGap({
        existingReqs: [req('REQ-1')],
        existingUnits: [unit({ unitId: 'U-1', status: 'pending' }), unit({ unitId: 'U-2', status: 'retired' })],
        existingOracles: [],
        incomingReqs: [],
        incomingUnits: [{ unitId: 'U-1', isSketch: false, reqIds: ['REQ-1'] }, { unitId: 'U-2', isSketch: false, reqIds: ['REQ-1'] }],
        incomingOracles: [],
      }),
    ).toBeNull();
  });

  it('rejects incoming isSketch units that drop any active prev.sketchReqIds or prev.reqIds', () => {
    const existingSketch = unit({
      unitId: 'S-2',
      kind: 'slice',
      isSketch: true,
      status: 'sketch',
      reqIds: ['REQ-1', 'REQ-2'],
      sketchReqIds: ['REQ-1', 'REQ-2'],
    });

    const shrunk = findLockPlanMutationGap({
      existingReqs: [req('REQ-1'), req('REQ-2')],
      existingUnits: [existingSketch],
      existingOracles: [],
      incomingReqs: [],
      incomingUnits: [{ unitId: 'S-2', isSketch: true, reqIds: ['REQ-1'] }],
      incomingOracles: [],
    });
    expect(shrunk).not.toBeNull();
    expect(shrunk).toMatch(/sketch|REQ-2/i);

    // Also blocks when prev only had reqIds (no sketchReqIds property yet) and incoming sketch drops one.
    const existingNoField = unit({
      unitId: 'S-3',
      kind: 'slice',
      isSketch: true,
      status: 'sketch',
      reqIds: ['REQ-1', 'REQ-2'],
    });
    expect(
      findLockPlanMutationGap({
        existingReqs: [req('REQ-1'), req('REQ-2')],
        existingUnits: [existingNoField],
        existingOracles: [],
        incomingReqs: [],
        incomingUnits: [{ unitId: 'S-3', isSketch: true, reqIds: ['REQ-2'] }],
        incomingOracles: [],
      }),
    ).not.toBeNull();

    // Keeping or expanding active reqIds, or omitting superseded reqs, is allowed.
    expect(
      findLockPlanMutationGap({
        existingReqs: [req('REQ-1'), req('REQ-2')],
        existingUnits: [existingSketch],
        existingOracles: [],
        incomingReqs: [],
        incomingUnits: [{ unitId: 'S-2', isSketch: true, reqIds: ['REQ-1', 'REQ-2', 'REQ-3'] }],
        incomingOracles: [],
      }),
    ).toBeNull();

    expect(
      findLockPlanMutationGap({
        existingReqs: [req('REQ-1'), req('REQ-2', 'superseded')],
        existingUnits: [existingSketch],
        existingOracles: [],
        incomingReqs: [],
        incomingUnits: [{ unitId: 'S-2', isSketch: true, reqIds: ['REQ-1'] }],
        incomingOracles: [],
      }),
    ).toBeNull();
  });
});
