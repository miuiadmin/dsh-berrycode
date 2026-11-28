import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GENESIS_HASH,
  auditTargets,
  computeEventHash,
  computeGapSignature,
  computeInvariants,
  computeRequirementCoverage,
  currentSlice,
  findDependencyCycles,
  isDocOrConfigGlob,
  isPureDocOrConfigUnit,
  lockPlanGaps,
  sha256Hex,
  verifyAssessmentTruth,
  verifyEventHashChain,
  type EventHashEntry,
} from '../src/coverage-graph.js';
import type {
  AssessmentAuditReport,
  InvariantEvidence,
  OracleRecord,
  RequirementAuditItem,
  RequirementRecord,
  RunSnapshot,
  WorkUnitRecord,
} from '../src/types.js';

function nodeSha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function makeReq(overrides: Partial<RequirementRecord> & Pick<RequirementRecord, 'reqId'>): RequirementRecord {
  return {
    kind: 'REQ',
    status: 'active',
    statement: `Requirement ${overrides.reqId}`,
    revisionIntroduced: 1,
    ...overrides,
  };
}

function makeUnit(overrides: Partial<WorkUnitRecord> & Pick<WorkUnitRecord, 'unitId'>): WorkUnitRecord {
  return {
    parentId: null,
    kind: 'task',
    seq: 1,
    wave: 1,
    isSketch: false,
    title: `Unit ${overrides.unitId}`,
    reqIds: [],
    dependsOn: [],
    allowedWriteGlobs: ['packages/core/src/**/*.ts'],
    retryRung: 0,
    status: 'pending',
    commitSha: null,
    ...overrides,
  };
}

function makeOracle(overrides: Partial<OracleRecord> & Pick<OracleRecord, 'oracleId'>): OracleRecord {
  return {
    reqIds: [],
    kind: 'unit',
    argv: ['pnpm', 'exec', 'vitest', 'run'],
    proofStatus: 'proven',
    dirtyEpoch: 1,
    provenEpoch: 1,
    lastExitCode: 0,
    ...overrides,
  };
}

function allGreenEvidence(overrides: Partial<InvariantEvidence> = {}): InvariantEvidence {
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
    runId: 'run-1',
    tier: 2,
    state: 'SCOPING',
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
    unitsDoneSinceAssess: 0,
    remediationRounds: 0,
    maxRemediationRounds: 3,
    lastAssessEpoch: null,
    lastAssessVerdict: null,
    budget: {
      maxUsd: null,
      spentUsd: 0,
      maxTokens: null,
      spentTokens: 0,
      maxHours: null,
      elapsedHours: 0,
    },
    requirements: [],
    units: [],
    oracles: [],
    invariantEvidence: allGreenEvidence(),
    ...overrides,
  };
}

function makeAuditItem(
  overrides: Partial<RequirementAuditItem> & Pick<RequirementAuditItem, 'reqId'>,
): RequirementAuditItem {
  return {
    status: 'VERIFIED_100',
    evidenceRef: 'oracle:o1',
    gap: '',
    ...overrides,
  };
}

function makeReport(overrides: Partial<AssessmentAuditReport> = {}): AssessmentAuditReport {
  return {
    verdict: 'READY_FOR_100PCT_CLOSEOUT',
    requirementAudit: [],
    evidenceAudit: {
      allOraclesProvenAndFresh: true,
      blockingFindings: [],
    },
    planMandatedDefects: [],
    remediationTasks: [],
    ...overrides,
  };
}

describe('isDocOrConfigGlob & isPureDocOrConfigUnit', () => {
  it('recognizes doc and config paths including negation, ./ prefix, and case-insensitive extensions', () => {
    const docOrConfigGlobs = [
      'README.md',
      './README.md',
      'CHANGELOG.MD',
      'guide.mdx',
      'package.json',
      'config/settings.JSON',
      'ci.yaml',
      'docker-compose.yml',
      'Cargo.toml',
      'notes.txt',
      'app.ini',
      'fixtures/data.csv',
      'docs/ARCHITECTURE.md',
      'docs/sub/anything-without-ext',
      '!docs/foo.md',
      '  ./docs/guide.md  ',
      '.agents/plans/core/design.md',
      '.agents/tools/check-docs.mjs',
      '.claude/skills/example',
      '.codex/config',
      'CLAUDE.md',
      'AGENTS.md',
    ];
    for (const pattern of docOrConfigGlobs) {
      expect(isDocOrConfigGlob(pattern), `expected true for ${pattern}`).toBe(true);
    }
  });

  it('rejects source code globs and empty patterns', () => {
    const codeOrEmptyGlobs = [
      '',
      '   ',
      '!',
      './',
      '!./',
      'src/app.ts',
      'packages/core/src/coverage-graph.ts',
      'src/**/*.tsx',
      'scripts/build.mjs',
      'Makefile',
      '!src/app.ts',
      './src/index.js',
    ];
    for (const pattern of codeOrEmptyGlobs) {
      expect(isDocOrConfigGlob(pattern), `expected false for ${JSON.stringify(pattern)}`).toBe(false);
    }
  });

  it('classifies units accurately in isPureDocOrConfigUnit', () => {
    expect(isPureDocOrConfigUnit(makeUnit({ unitId: 'u-empty', allowedWriteGlobs: [] }))).toBe(false);
    expect(
      isPureDocOrConfigUnit(
        makeUnit({
          unitId: 'u-doc',
          allowedWriteGlobs: ['./README.md', 'docs/**', '.agents/notes/*.md', 'package.json', '!docs/foo.md'],
        }),
      ),
    ).toBe(true);
    expect(
      isPureDocOrConfigUnit(
        makeUnit({
          unitId: 'u-mixed',
          allowedWriteGlobs: ['docs/spec.md', 'src/app.ts'],
        }),
      ),
    ).toBe(false);
    expect(
      isPureDocOrConfigUnit(
        makeUnit({
          unitId: 'u-code',
          allowedWriteGlobs: ['src/app.ts'],
        }),
      ),
    ).toBe(false);
  });
});

describe('computeRequirementCoverage, currentSlice, findDependencyCycles & lockPlanGaps', () => {
  it('requires both a live unit and a behavioral oracle for active REQ/EDGE/AMD/CLAR', () => {
    const reqs = [
      makeReq({ reqId: 'REQ-1', kind: 'REQ' }),
      makeReq({ reqId: 'EDGE-1', kind: 'EDGE' }),
      makeReq({ reqId: 'AMD-1', kind: 'AMD' }),
      makeReq({ reqId: 'CLAR-1', kind: 'CLAR' }),
    ];
    const units = [
      makeUnit({ unitId: 'u1', reqIds: ['REQ-1', 'EDGE-1'] }),
      makeUnit({ unitId: 'u2', reqIds: ['AMD-1', 'CLAR-1'] }),
    ];
    const oracles = [
      makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'AMD-1'] }),
      makeOracle({ oracleId: 'o2', kind: 'integration', reqIds: ['EDGE-1', 'CLAR-1'] }),
    ];
    const snapshot = makeSnapshot({ requirements: reqs, units, oracles });

    const coverages = computeRequirementCoverage(snapshot);
    expect(coverages).toHaveLength(4);
    expect(coverages.every((c) => c.satisfied && !c.pureDocOrConfig)).toBe(true);
    expect(lockPlanGaps(snapshot)).toEqual([]);
  });

  it('rejects static-only oracles with REQ_WITHOUT_BEHAVIORAL_ORACLE', () => {
    const snapshot = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-1', kind: 'REQ' })],
      units: [makeUnit({ unitId: 'u1', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] })],
      oracles: [
        makeOracle({ oracleId: 'o-static', kind: 'static', reqIds: ['REQ-1'] }),
        makeOracle({ oracleId: 'o-ng', kind: 'nongoal_guard', reqIds: ['REQ-1'] }),
        makeOracle({ oracleId: 'o-ce', kind: 'cross_exam', reqIds: ['REQ-1'] }),
      ],
    });

    const [cov] = computeRequirementCoverage(snapshot);
    expect(cov?.boundUnitIds).toEqual(['u1']);
    expect(cov?.boundOracleIds).toEqual(['o-static', 'o-ng', 'o-ce']);
    expect(cov?.behavioralOracleIds).toEqual([]);
    expect(cov?.satisfied).toBe(false);

    const gaps = lockPlanGaps(snapshot);
    expect(gaps.map((g) => g.code)).toEqual(['REQ_WITHOUT_BEHAVIORAL_ORACLE']);
  });

  it('reports REQ_WITHOUT_UNIT when no live unit binds an active requirement (retired units/oracles ignored)', () => {
    const snapshot = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-1' })],
      units: [makeUnit({ unitId: 'u-ret', reqIds: ['REQ-1'], status: 'retired' })],
      oracles: [makeOracle({ oracleId: 'o-ret', kind: 'unit', reqIds: ['REQ-1'], proofStatus: 'retired' })],
    });

    const [cov] = computeRequirementCoverage(snapshot);
    expect(cov?.boundUnitIds).toEqual([]);
    expect(cov?.boundOracleIds).toEqual([]);
    expect(cov?.satisfied).toBe(false);

    const gaps = lockPlanGaps(snapshot);
    expect(gaps.map((g) => g.code)).toEqual(['REQ_WITHOUT_UNIT', 'REQ_WITHOUT_BEHAVIORAL_ORACLE']);
  });

  it('exempts pure doc/config units from the behavioral oracle requirement', () => {
    const docSnapshot = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-DOC' })],
      units: [
        makeUnit({
          unitId: 'u-doc',
          reqIds: ['REQ-DOC'],
          allowedWriteGlobs: ['docs/guide.md', '.agents/notes/note.md'],
        }),
      ],
      oracles: [],
    });

    const [docCov] = computeRequirementCoverage(docSnapshot);
    expect(docCov?.pureDocOrConfig).toBe(true);
    expect(docCov?.satisfied).toBe(true);
    expect(lockPlanGaps(docSnapshot)).toEqual([]);

    // Mixed doc + code units bound to the same requirement are NOT pure doc/config.
    const mixedSnapshot = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-MIX' })],
      units: [
        makeUnit({ unitId: 'u-doc', reqIds: ['REQ-MIX'], allowedWriteGlobs: ['docs/guide.md'] }),
        makeUnit({ unitId: 'u-code', reqIds: ['REQ-MIX'], allowedWriteGlobs: ['src/app.ts'] }),
      ],
      oracles: [],
    });
    const [mixCov] = computeRequirementCoverage(mixedSnapshot);
    expect(mixCov?.pureDocOrConfig).toBe(false);
    expect(mixCov?.satisfied).toBe(false);
    expect(lockPlanGaps(mixedSnapshot).map((g) => g.code)).toEqual(['REQ_WITHOUT_BEHAVIORAL_ORACLE']);
  });

  it('ignores NG, superseded, and waived requirements', () => {
    const snapshot = makeSnapshot({
      requirements: [
        makeReq({ reqId: 'NG-1', kind: 'NG', status: 'active' }),
        makeReq({ reqId: 'REQ-OLD', kind: 'REQ', status: 'superseded' }),
        makeReq({ reqId: 'EDGE-WAIVED', kind: 'EDGE', status: 'waived' }),
        makeReq({ reqId: 'AMD-OLD', kind: 'AMD', status: 'superseded' }),
        makeReq({ reqId: 'CLAR-WAIVED', kind: 'CLAR', status: 'waived' }),
      ],
      units: [],
      oracles: [],
    });

    expect(auditTargets(snapshot)).toEqual([]);
    expect(computeRequirementCoverage(snapshot)).toEqual([]);
    expect(lockPlanGaps(snapshot)).toEqual([]);
  });

  it('enforces T3_NOT_CLARIFIED when tier >= 3 and ultracodeClarified is false', () => {
    const t3Unclarified = makeSnapshot({ tier: 3, ultracodeClarified: false });
    expect(lockPlanGaps(t3Unclarified).map((g) => g.code)).toEqual(['T3_NOT_CLARIFIED']);

    const t3Clarified = makeSnapshot({ tier: 3, ultracodeClarified: true });
    expect(lockPlanGaps(t3Clarified)).toEqual([]);

    const t2Unclarified = makeSnapshot({ tier: 2, ultracodeClarified: false });
    expect(lockPlanGaps(t2Unclarified)).toEqual([]);
  });

  it('checks CURRENT_SLICE_IS_SKETCH against the lowest-seq live non-done slice', () => {
    const sketchCurrent = makeSnapshot({
      units: [
        makeUnit({ unitId: 's0', kind: 'slice', seq: 0, status: 'done', isSketch: false }),
        makeUnit({ unitId: 's1', kind: 'slice', seq: 1, status: 'retired', isSketch: false }),
        makeUnit({ unitId: 's3', kind: 'slice', seq: 3, status: 'sketch', isSketch: true }),
        makeUnit({ unitId: 's2', kind: 'slice', seq: 2, status: 'sketch', isSketch: true }),
      ],
    });
    expect(currentSlice(sketchCurrent)?.unitId).toBe('s2');
    expect(lockPlanGaps(sketchCurrent).map((g) => g.code)).toEqual(['CURRENT_SLICE_IS_SKETCH']);

    // Current slice refined while a future slice remains a sketch -> passes.
    const futureSketchOnly = makeSnapshot({
      units: [
        makeUnit({ unitId: 's1', kind: 'slice', seq: 1, status: 'pending', isSketch: false }),
        makeUnit({ unitId: 's2', kind: 'slice', seq: 2, status: 'sketch', isSketch: true }),
      ],
    });
    expect(currentSlice(futureSketchOnly)?.unitId).toBe('s1');
    expect(lockPlanGaps(futureSketchOnly)).toEqual([]);
  });

  it('enforces SKETCH_REQ_SUPERSET_VIOLATION when a refined unit drops any sketchReqIds entry', () => {
    const dropped = makeSnapshot({
      units: [
        makeUnit({
          unitId: 'u1',
          isSketch: false,
          sketchReqIds: ['REQ-1', 'REQ-2'],
          reqIds: ['REQ-1', 'REQ-3'],
        }),
      ],
    });
    const gaps = lockPlanGaps(dropped);
    expect(gaps.map((g) => g.code)).toEqual(['SKETCH_REQ_SUPERSET_VIOLATION']);
    expect(gaps[0]?.detail).toContain('REQ-2');

    // Superset passes; unrefined sketch is not checked for superset violation.
    const validSuperset = makeSnapshot({
      units: [
        makeUnit({
          unitId: 'u1',
          isSketch: false,
          sketchReqIds: ['REQ-1', 'REQ-2'],
          reqIds: ['REQ-1', 'REQ-2', 'REQ-3'],
        }),
        makeUnit({
          unitId: 'u2',
          isSketch: true,
          sketchReqIds: ['REQ-9'],
          reqIds: [],
        }),
      ],
    });
    expect(lockPlanGaps(validSuperset)).toEqual([]);
  });

  it('detects dependency cycles (2-node cycle and self-loop), passes DAGs, and ignores retired units', () => {
    // Acyclic diamond DAG + unknown external dep reference
    const dagUnits = [
      makeUnit({ unitId: 'u1', dependsOn: ['non-existent-id'] }),
      makeUnit({ unitId: 'u2', dependsOn: ['u1'] }),
      makeUnit({ unitId: 'u3', dependsOn: ['u1'] }),
      makeUnit({ unitId: 'u4', dependsOn: ['u2', 'u3'] }),
    ];
    expect(findDependencyCycles(dagUnits)).toEqual([]);
    expect(lockPlanGaps(makeSnapshot({ units: dagUnits }))).toEqual([]);

    // 2-node cycle (plus a downstream node blocked by the cycle)
    const twoNodeCycle = [
      makeUnit({ unitId: 'u1', dependsOn: ['u2'] }),
      makeUnit({ unitId: 'u2', dependsOn: ['u1'] }),
      makeUnit({ unitId: 'u3', dependsOn: ['u2'] }),
      makeUnit({ unitId: 'u0', dependsOn: [] }),
    ];
    expect(findDependencyCycles(twoNodeCycle)).toEqual(['u1', 'u2', 'u3']);
    expect(lockPlanGaps(makeSnapshot({ units: twoNodeCycle })).map((g) => g.code)).toEqual(['DEPENDENCY_CYCLE']);

    // Self-loop: u1 depends on u1
    const selfLoop = [makeUnit({ unitId: 'u1', dependsOn: ['u1'] })];
    expect(findDependencyCycles(selfLoop)).toEqual(['u1']);
    expect(lockPlanGaps(makeSnapshot({ units: selfLoop })).map((g) => g.code)).toEqual(['DEPENDENCY_CYCLE']);

    // Retired units are ignored even if they form or participate in cycles
    const retiredCycle = [
      makeUnit({ unitId: 'u1', dependsOn: ['u2'], status: 'pending' }),
      makeUnit({ unitId: 'u2', dependsOn: ['u1'], status: 'retired' }),
      makeUnit({ unitId: 'u3', dependsOn: ['u3'], status: 'retired' }),
    ];
    expect(findDependencyCycles(retiredCycle)).toEqual([]);
    expect(lockPlanGaps(makeSnapshot({ units: retiredCycle }))).toEqual([]);
  });
});

describe('computeInvariants', () => {
  function closedSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
    return makeSnapshot({
      requirements: [
        makeReq({ reqId: 'REQ-1', kind: 'REQ' }),
        makeReq({ reqId: 'EDGE-1', kind: 'EDGE' }),
        makeReq({ reqId: 'AMD-1', kind: 'AMD' }),
        makeReq({ reqId: 'CLAR-1', kind: 'CLAR' }),
        makeReq({ reqId: 'NG-1', kind: 'NG' }),
        makeReq({ reqId: 'REQ-OLD', kind: 'REQ', status: 'superseded' }),
      ],
      units: [
        makeUnit({ unitId: 'u1', reqIds: ['REQ-1', 'EDGE-1'], status: 'done' }),
        makeUnit({ unitId: 'u2', reqIds: ['AMD-1', 'CLAR-1'], status: 'done' }),
      ],
      oracles: [
        makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'AMD-1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2 }),
        makeOracle({ oracleId: 'o2', kind: 'integration', reqIds: ['EDGE-1', 'CLAR-1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 3 }),
      ],
      pendingAmendments: 0,
      invariantEvidence: allGreenEvidence(),
      ...overrides,
    });
  }

  it('passes all invariants when audited reqs have done units, fresh proven behavioral oracles, 0 pending amendments, and I2-I5 green', () => {
    const report = computeInvariants(closedSnapshot());
    expect(report).toEqual({
      i1RequirementToProof: true,
      i2NoDrift: true,
      i3NoSlop: true,
      i4Architecture: true,
      i5Sustainability: true,
      allClosed: true,
      uncoveredReqIds: [],
    });
  });

  it('passes I1 for pure doc/config req with a done unit and no behavioral oracle', () => {
    const snapshot = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-DOC' })],
      units: [makeUnit({ unitId: 'u-doc', reqIds: ['REQ-DOC'], status: 'done', allowedWriteGlobs: ['docs/a.md'] })],
      oracles: [],
      pendingAmendments: 0,
    });
    const report = computeInvariants(snapshot);
    expect(report.i1RequirementToProof).toBe(true);
    expect(report.allClosed).toBe(true);
  });

  it('fails I1 if bound unit is only pending or in_progress (not done)', () => {
    for (const status of ['pending', 'in_progress', 'verifying', 'blocked_by_upstream'] as const) {
      const snapshot = closedSnapshot({
        units: [
          makeUnit({ unitId: 'u1', reqIds: ['REQ-1', 'EDGE-1'], status }),
          makeUnit({ unitId: 'u2', reqIds: ['AMD-1', 'CLAR-1'], status: 'done' }),
        ],
      });
      const report = computeInvariants(snapshot);
      expect(report.i1RequirementToProof).toBe(false);
      expect(report.allClosed).toBe(false);
      expect(report.uncoveredReqIds).toEqual(['REQ-1', 'EDGE-1']);
    }
  });

  it('fails I1 if oracle is unverified, stale_by_ripple, or failed', () => {
    for (const proofStatus of ['unverified', 'stale_by_ripple', 'failed'] as const) {
      const snapshot = closedSnapshot({
        oracles: [
          makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'AMD-1'], proofStatus, dirtyEpoch: 2, provenEpoch: 2 }),
          makeOracle({ oracleId: 'o2', kind: 'integration', reqIds: ['EDGE-1', 'CLAR-1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2 }),
        ],
      });
      const report = computeInvariants(snapshot);
      expect(report.i1RequirementToProof).toBe(false);
      expect(report.allClosed).toBe(false);
      expect(report.uncoveredReqIds).toEqual(['REQ-1', 'AMD-1']);
    }
  });

  it('fails I1 if provenEpoch < dirtyEpoch or provenEpoch is null', () => {
    const staleEpoch = closedSnapshot({
      oracles: [
        makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'AMD-1'], proofStatus: 'proven', dirtyEpoch: 5, provenEpoch: 4 }),
        makeOracle({ oracleId: 'o2', kind: 'integration', reqIds: ['EDGE-1', 'CLAR-1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2 }),
      ],
    });
    expect(computeInvariants(staleEpoch).i1RequirementToProof).toBe(false);
    expect(computeInvariants(staleEpoch).uncoveredReqIds).toEqual(['REQ-1', 'AMD-1']);

    const nullEpoch = closedSnapshot({
      oracles: [
        makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'AMD-1'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: null }),
        makeOracle({ oracleId: 'o2', kind: 'integration', reqIds: ['EDGE-1', 'CLAR-1'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1 }),
      ],
    });
    expect(computeInvariants(nullEpoch).i1RequirementToProof).toBe(false);
    expect(computeInvariants(nullEpoch).uncoveredReqIds).toEqual(['REQ-1', 'AMD-1']);
  });

  it('fails I1 when pendingAmendments > 0 even if all reqs are proven', () => {
    const report = computeInvariants(closedSnapshot({ pendingAmendments: 1 }));
    expect(report.uncoveredReqIds).toEqual([]);
    expect(report.i1RequirementToProof).toBe(false);
    expect(report.allClosed).toBe(false);
  });

  it('fails allClosed when any of I2-I5 invariant evidence is false', () => {
    const cases: Array<{ key: keyof InvariantEvidence; field: keyof ReturnType<typeof computeInvariants> }> = [
      { key: 'controlPlaneOk', field: 'i2NoDrift' },
      { key: 'antiSlopOk', field: 'i3NoSlop' },
      { key: 'architectureOk', field: 'i4Architecture' },
      { key: 'ledgerOk', field: 'i5Sustainability' },
    ];
    for (const { key, field } of cases) {
      const report = computeInvariants(closedSnapshot({ invariantEvidence: allGreenEvidence({ [key]: false }) }));
      expect(report.i1RequirementToProof).toBe(true);
      expect(report[field]).toBe(false);
      expect(report.allClosed).toBe(false);
    }
  });
});

describe('verifyAssessmentTruth (P3 anti-shell)', () => {
  const baseReqs: RequirementRecord[] = [
    makeReq({ reqId: 'REQ-1', kind: 'REQ' }),
    makeReq({ reqId: 'EDGE-1', kind: 'EDGE' }),
    makeReq({ reqId: 'NG-1', kind: 'NG' }),
    makeReq({ reqId: 'REQ-WAIVED', kind: 'REQ', status: 'waived' }),
  ];

  const baseOracles: OracleRecord[] = [
    makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1'], proofStatus: 'proven', dirtyEpoch: 3, provenEpoch: 3 }),
    makeOracle({ oracleId: 'o2', kind: 'integration', reqIds: ['EDGE-1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 4 }),
  ];

  const cleanAudit: RequirementAuditItem[] = [
    makeAuditItem({ reqId: 'REQ-1', status: 'VERIFIED_100' }),
    makeAuditItem({ reqId: 'EDGE-1', status: 'VERIFIED_100' }),
  ];

  it('preserves READY_FOR_100PCT_CLOSEOUT with overridden=false for a clean 100% report', () => {
    const result = verifyAssessmentTruth(baseReqs, baseOracles, makeReport({ requirementAudit: cleanAudit }));
    expect(result).toEqual({
      verdict: 'READY_FOR_100PCT_CLOSEOUT',
      declaredVerdict: 'READY_FOR_100PCT_CLOSEOUT',
      overridden: false,
      blockingGaps: [],
      uncoveredReqIds: [],
    });
  });

  it('rejects empty requirementAudit: [] and overrides READY_FOR_100PCT_CLOSEOUT', () => {
    const result = verifyAssessmentTruth(baseReqs, baseOracles, makeReport({ requirementAudit: [] }));
    expect(result.verdict).toBe('REMEDIATION_REQUIRED');
    expect(result.declaredVerdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(result.overridden).toBe(true);
    expect(result.uncoveredReqIds).toEqual(['REQ-1', 'EDGE-1']);
    expect(result.blockingGaps.length).toBeGreaterThanOrEqual(2);

    // Even with zero active reqs, an empty requirementAudit array is rejected as a shell audit.
    const emptyReqsResult = verifyAssessmentTruth([], [], makeReport({ requirementAudit: [] }));
    expect(emptyReqsResult.verdict).toBe('REMEDIATION_REQUIRED');
    expect(emptyReqsResult.overridden).toBe(true);
    expect(emptyReqsResult.blockingGaps).toHaveLength(1);
  });

  it('overrides verdict when an active reqId is missing from requirementAudit', () => {
    const result = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({ requirementAudit: [makeAuditItem({ reqId: 'REQ-1', status: 'VERIFIED_100' })] }),
    );
    expect(result.verdict).toBe('REMEDIATION_REQUIRED');
    expect(result.overridden).toBe(true);
    expect(result.uncoveredReqIds).toEqual(['EDGE-1']);
    expect(result.blockingGaps.some((g) => g.includes('EDGE-1'))).toBe(true);
  });

  it('overrides verdict when any active audited item is PARTIAL, MISSING, or DRIFTED', () => {
    for (const status of ['PARTIAL', 'MISSING', 'DRIFTED'] as const) {
      const result = verifyAssessmentTruth(
        baseReqs,
        baseOracles,
        makeReport({
          requirementAudit: [
            makeAuditItem({ reqId: 'REQ-1', status: 'VERIFIED_100' }),
            makeAuditItem({ reqId: 'EDGE-1', status, gap: `marked ${status}` }),
          ],
        }),
      );
      expect(result.verdict).toBe('REMEDIATION_REQUIRED');
      expect(result.overridden).toBe(true);
      expect(result.blockingGaps.some((g) => g.includes('EDGE-1') && g.includes(status))).toBe(true);
    }
  });

  it('overrides verdict on unproven or stale oracle bound to active req, while ignoring retired or unbound oracles', () => {
    // Unproven oracle
    const unproven = verifyAssessmentTruth(
      baseReqs,
      [
        makeOracle({ oracleId: 'o1', reqIds: ['REQ-1'], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null }),
        baseOracles[1] as OracleRecord,
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(unproven.verdict).toBe('REMEDIATION_REQUIRED');
    expect(unproven.overridden).toBe(true);
    expect(unproven.blockingGaps.some((g) => g.includes('o1'))).toBe(true);

    // Stale oracle (provenEpoch < dirtyEpoch)
    const stale = verifyAssessmentTruth(
      baseReqs,
      [
        makeOracle({ oracleId: 'o1', reqIds: ['REQ-1'], proofStatus: 'proven', dirtyEpoch: 4, provenEpoch: 3 }),
        baseOracles[1] as OracleRecord,
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(stale.verdict).toBe('REMEDIATION_REQUIRED');
    expect(stale.overridden).toBe(true);
    expect(stale.blockingGaps.some((g) => g.includes('o1'))).toBe(true);

    // Retired oracle & oracle bound only to NG/waived req are ignored
    const retiredAndUnbound = verifyAssessmentTruth(
      baseReqs,
      [
        ...baseOracles,
        makeOracle({ oracleId: 'o-retired', reqIds: ['REQ-1'], proofStatus: 'retired', dirtyEpoch: 9, provenEpoch: 1 }),
        makeOracle({ oracleId: 'o-ng', reqIds: ['NG-1', 'REQ-WAIVED'], proofStatus: 'failed', dirtyEpoch: 9, provenEpoch: null }),
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(retiredAndUnbound.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(retiredAndUnbound.overridden).toBe(false);
  });

  it('overrides verdict when evidenceAudit flags issues, or planMandatedDefects / remediationTasks are non-empty', () => {
    const staleEvidence = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        evidenceAudit: { allOraclesProvenAndFresh: false, blockingFindings: [] },
      }),
    );
    expect(staleEvidence.verdict).toBe('REMEDIATION_REQUIRED');
    expect(staleEvidence.overridden).toBe(true);

    const blockingFindings = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: ['missing migration check'] },
      }),
    );
    expect(blockingFindings.verdict).toBe('REMEDIATION_REQUIRED');
    expect(blockingFindings.overridden).toBe(true);

    const planDefects = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        planMandatedDefects: ['unhandled timeout branch'],
      }),
    );
    expect(planDefects.verdict).toBe('REMEDIATION_REQUIRED');
    expect(planDefects.overridden).toBe(true);

    const remTasks = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        remediationTasks: [{ title: 'fix edge case', reqIds: ['EDGE-1'] }],
      }),
    );
    expect(remTasks.verdict).toBe('REMEDIATION_REQUIRED');
    expect(remTasks.overridden).toBe(true);
  });
});

describe('sha256Hex, computeEventHash, verifyEventHashChain & computeGapSignature', () => {
  it('matches node:crypto SHA-256 across empty, ASCII, CJK, emoji surrogate pairs, and block boundaries', () => {
    const samples: string[] = [
      '',
      'abc',
      'The quick brown fox jumps over the lazy dog',
      '覆盖图、真相校验与不可变事件哈希链',
      '🚀',
      'hello 🚀 世界 café naïve 🎉',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(57),
      'b'.repeat(63),
      'b'.repeat(64),
      'b'.repeat(65),
      'c'.repeat(119),
      'c'.repeat(120),
      'c'.repeat(127),
      'c'.repeat(128),
      'c'.repeat(129),
      '🚀'.repeat(16), // 64 UTF-8 bytes
      '中'.repeat(43), // 129 UTF-8 bytes
    ];

    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    for (const input of samples) {
      expect(sha256Hex(input), `mismatch for byteLen=${Buffer.byteLength(input, 'utf8')}`).toBe(nodeSha256(input));
    }
  });

  it('computes event hashes and verifies valid and tampered multi-event chains', () => {
    expect(GENESIS_HASH).toBe('0'.repeat(64));

    const eventsInput = [
      { kind: 'run_started', payloadJson: JSON.stringify({ runId: 'r1', tier: 3 }) },
      { kind: 'plan_locked', payloadJson: JSON.stringify({ units: ['u1', 'u2'] }) },
      { kind: 'oracle_proven', payloadJson: JSON.stringify({ oracleId: 'o1', note: '通过 🚀' }) },
    ];

    const chain: EventHashEntry[] = [];
    let prev = GENESIS_HASH;
    for (const item of eventsInput) {
      const eventHash = computeEventHash(prev, item.kind, item.payloadJson);
      expect(eventHash).toBe(nodeSha256(prev + item.kind + item.payloadJson));
      chain.push({ ...item, eventHash });
      prev = eventHash;
    }

    // Empty chain
    expect(verifyEventHashChain([])).toEqual({ ok: true, headHash: GENESIS_HASH });

    // Valid multi-event chain
    expect(verifyEventHashChain(chain)).toEqual({ ok: true, headHash: prev });

    // Tamper middle event payload
    const tamperedMiddle: EventHashEntry[] = [
      chain[0] as EventHashEntry,
      { ...(chain[1] as EventHashEntry), payloadJson: JSON.stringify({ units: ['u1'] }) },
      chain[2] as EventHashEntry,
    ];
    const check = verifyEventHashChain(tamperedMiddle);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.brokenAtIndex).toBe(1);
      expect(check.actual).toBe(chain[1]?.eventHash);
      expect(check.expected).toBe(
        computeEventHash(chain[0]!.eventHash, tamperedMiddle[1]!.kind, tamperedMiddle[1]!.payloadJson),
      );
    }

    // Tamper first event hash directly
    const tamperedFirst: EventHashEntry[] = [
      { ...(chain[0] as EventHashEntry), eventHash: 'f'.repeat(64) },
      chain[1] as EventHashEntry,
      chain[2] as EventHashEntry,
    ];
    const firstCheck = verifyEventHashChain(tamperedFirst);
    expect(firstCheck.ok).toBe(false);
    if (!firstCheck.ok) {
      expect(firstCheck.brokenAtIndex).toBe(0);
    }
  });

  it('computes order-insensitive, whitespace/case-normalized gap signatures that react to status or gap changes', () => {
    const itemsA: RequirementAuditItem[] = [
      makeAuditItem({ reqId: 'REQ-2', status: 'PARTIAL', gap: '  Missing   Retry\tLogic \n' }),
      makeAuditItem({ reqId: 'REQ-1', status: 'MISSING', gap: 'No Oracle' }),
    ];
    const itemsB: RequirementAuditItem[] = [
      makeAuditItem({ reqId: 'REQ-1', status: 'MISSING', gap: 'no   oracle' }),
      makeAuditItem({ reqId: 'REQ-2', status: 'PARTIAL', gap: 'missing retry logic' }),
    ];

    const sigA = computeGapSignature(itemsA);
    const sigB = computeGapSignature(itemsB);
    expect(sigA).toMatch(/^[0-9a-f]{64}$/);
    expect(sigA).toBe(sigB);

    // Changing status changes signature
    const statusChanged = computeGapSignature([
      makeAuditItem({ reqId: 'REQ-1', status: 'DRIFTED', gap: 'no oracle' }),
      makeAuditItem({ reqId: 'REQ-2', status: 'PARTIAL', gap: 'missing retry logic' }),
    ]);
    expect(statusChanged).not.toBe(sigA);

    // Changing gap content changes signature
    const gapChanged = computeGapSignature([
      makeAuditItem({ reqId: 'REQ-1', status: 'MISSING', gap: 'no unit' }),
      makeAuditItem({ reqId: 'REQ-2', status: 'PARTIAL', gap: 'missing retry logic' }),
    ]);
    expect(gapChanged).not.toBe(sigA);
  });
});
