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
      'docs/**/*.md',
      '!docs/foo.md',
      '  ./docs/guide.md  ',
      '.agents/plans/core/design.md',
      '.agents/notes/*.md',
      '.claude/settings.json',
      '.codex/config.toml',
      'CLAUDE.md',
      'AGENTS.md',
    ];
    for (const pattern of docOrConfigGlobs) {
      expect(isDocOrConfigGlob(pattern), `expected true for ${pattern}`).toBe(true);
    }
  });

  it('rejects source code globs, empty patterns, path traversal, bare prefixes/wildcards, and executable extensions under doc dirs (L0-06)', () => {
    const rejectedGlobs = [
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
      // L0-06: path traversal segments
      '..',
      '../README.md',
      './../docs/guide.md',
      '!../docs/guide.md',
      'docs/../src/app.ts',
      'docs/../README.md',
      'docs/..\\README.md',
      // L0-06: bare directory prefixes, wildcards, and extensionless paths
      'docs/',
      '.agents/',
      '.claude/',
      '.codex/',
      'docs/**',
      '.agents/**',
      'docs/*',
      'docs/sub/anything-without-ext',
      '.claude/skills/example',
      '.codex/config',
      // L0-06: executable extensions inside doc/config directories
      'docs/evil.ts',
      'docs/comp.tsx',
      'docs/run.js',
      '.agents/tools/check-docs.mjs',
      'docs/helper.cjs',
      '.agents/script.py',
      'docs/deploy.sh',
      'docs/main.go',
      'docs/lib.rs',
    ];
    for (const pattern of rejectedGlobs) {
      expect(isDocOrConfigGlob(pattern), `expected false for ${JSON.stringify(pattern)}`).toBe(false);
    }
  });

  it('classifies units accurately in isPureDocOrConfigUnit', () => {
    expect(isPureDocOrConfigUnit(makeUnit({ unitId: 'u-empty', allowedWriteGlobs: [] }))).toBe(false);
    expect(
      isPureDocOrConfigUnit(
        makeUnit({
          unitId: 'u-doc',
          allowedWriteGlobs: ['./README.md', 'docs/**/*.md', '.agents/notes/*.md', 'package.json', '!docs/foo.md'],
        }),
      ),
    ).toBe(true);
    expect(
      isPureDocOrConfigUnit(
        makeUnit({
          unitId: 'u-doc-wildcard',
          allowedWriteGlobs: ['docs/**'],
        }),
      ),
    ).toBe(false);
    expect(
      isPureDocOrConfigUnit(
        makeUnit({
          unitId: 'u-doc-traversal',
          allowedWriteGlobs: ['docs/../README.md'],
        }),
      ),
    ).toBe(false);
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

  it('ignores NG, superseded, and waived requirements in auditTargets and rejects empty active set in lockPlanGaps (L0-04)', () => {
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
    expect(lockPlanGaps(snapshot)).toEqual([
      { code: 'NO_ACTIVE_REQUIREMENTS', detail: '无活跃需求，空集禁止锁盘' },
    ]);
    expect(lockPlanGaps(makeSnapshot())).toEqual([
      { code: 'NO_ACTIVE_REQUIREMENTS', detail: '无活跃需求，空集禁止锁盘' },
    ]);
  });

  const baseActivePlan = () => ({
    requirements: [makeReq({ reqId: 'REQ-BASE' })],
    units: [makeUnit({ unitId: 'u-base', reqIds: ['REQ-BASE'] })],
    oracles: [makeOracle({ oracleId: 'o-base', kind: 'unit', reqIds: ['REQ-BASE'] })],
  });

  it('enforces T3_NOT_CLARIFIED when tier >= 3 and ultracodeClarified is false', () => {
    const t3Unclarified = makeSnapshot({ ...baseActivePlan(), tier: 3, ultracodeClarified: false });
    expect(lockPlanGaps(t3Unclarified).map((g) => g.code)).toEqual(['T3_NOT_CLARIFIED']);

    const t3Clarified = makeSnapshot({ ...baseActivePlan(), tier: 3, ultracodeClarified: true });
    expect(lockPlanGaps(t3Clarified)).toEqual([]);

    const t2Unclarified = makeSnapshot({ ...baseActivePlan(), tier: 2, ultracodeClarified: false });
    expect(lockPlanGaps(t2Unclarified)).toEqual([]);
  });

  it('checks CURRENT_SLICE_IS_SKETCH against the lowest-seq live non-done slice', () => {
    const sketchCurrent = makeSnapshot({
      ...baseActivePlan(),
      units: [
        makeUnit({ unitId: 's0', kind: 'slice', seq: 0, status: 'done', isSketch: false, reqIds: ['REQ-BASE'] }),
        makeUnit({ unitId: 's1', kind: 'slice', seq: 1, status: 'retired', isSketch: false }),
        makeUnit({ unitId: 's3', kind: 'slice', seq: 3, status: 'sketch', isSketch: true }),
        makeUnit({ unitId: 's2', kind: 'slice', seq: 2, status: 'sketch', isSketch: true }),
      ],
    });
    expect(currentSlice(sketchCurrent)?.unitId).toBe('s2');
    expect(lockPlanGaps(sketchCurrent).map((g) => g.code)).toEqual(['CURRENT_SLICE_IS_SKETCH']);

    // Current slice refined while a future slice remains a sketch -> passes.
    const futureSketchOnly = makeSnapshot({
      ...baseActivePlan(),
      units: [
        makeUnit({ unitId: 's1', kind: 'slice', seq: 1, status: 'pending', isSketch: false, reqIds: ['REQ-BASE'] }),
        makeUnit({ unitId: 's2', kind: 'slice', seq: 2, status: 'sketch', isSketch: true }),
      ],
    });
    expect(currentSlice(futureSketchOnly)?.unitId).toBe('s1');
    expect(lockPlanGaps(futureSketchOnly)).toEqual([]);
  });

  it('enforces SKETCH_REQ_SUPERSET_VIOLATION for active sketchReqIds while skipping retired units and inactive reqs (L0-09)', () => {
    const dropped = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-1' }), makeReq({ reqId: 'REQ-2' }), makeReq({ reqId: 'REQ-3' })],
      units: [
        makeUnit({
          unitId: 'u1',
          isSketch: false,
          sketchReqIds: ['REQ-1', 'REQ-2'],
          reqIds: ['REQ-1', 'REQ-3'],
        }),
        makeUnit({ unitId: 'u2', reqIds: ['REQ-2'] }),
      ],
      oracles: [makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'REQ-2', 'REQ-3'] })],
    });
    const gaps = lockPlanGaps(dropped);
    expect(gaps.map((g) => g.code)).toEqual(['SKETCH_REQ_SUPERSET_VIOLATION']);
    expect(gaps[0]?.detail).toContain('REQ-2');

    // Superset passes; unrefined sketch is not checked for superset violation.
    const validSuperset = makeSnapshot({
      requirements: [makeReq({ reqId: 'REQ-1' }), makeReq({ reqId: 'REQ-2' }), makeReq({ reqId: 'REQ-3' })],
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
          sketchReqIds: ['REQ-2'],
          reqIds: ['REQ-1'],
        }),
      ],
      oracles: [makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1', 'REQ-2', 'REQ-3'] })],
    });
    expect(lockPlanGaps(validSuperset)).toEqual([]);

    // L0-09: retired unit and superseded/waived sketchReqIds do not trigger SKETCH_REQ_SUPERSET_VIOLATION.
    const amendedAndRetired = makeSnapshot({
      requirements: [
        makeReq({ reqId: 'REQ-1', status: 'active' }),
        makeReq({ reqId: 'REQ-SUP', status: 'superseded' }),
        makeReq({ reqId: 'REQ-WAIV', status: 'waived' }),
      ],
      units: [
        makeUnit({
          unitId: 'u-live',
          isSketch: false,
          sketchReqIds: ['REQ-1', 'REQ-SUP', 'REQ-WAIV'],
          reqIds: ['REQ-1'],
        }),
        makeUnit({
          unitId: 'u-retired',
          status: 'retired',
          isSketch: false,
          sketchReqIds: ['REQ-1', 'REQ-SUP'],
          reqIds: [],
        }),
      ],
      oracles: [makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1'] })],
    });
    expect(lockPlanGaps(amendedAndRetired)).toEqual([]);
  });

  it('detects dependency cycles (2-node cycle and self-loop), passes DAGs, and ignores retired units', () => {
    const reqs = [makeReq({ reqId: 'REQ-1' })];
    const oracles = [makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1'] })];

    // Acyclic diamond DAG + unknown external dep reference
    const dagUnits = [
      makeUnit({ unitId: 'u1', reqIds: ['REQ-1'], dependsOn: ['non-existent-id'] }),
      makeUnit({ unitId: 'u2', reqIds: ['REQ-1'], dependsOn: ['u1'] }),
      makeUnit({ unitId: 'u3', reqIds: ['REQ-1'], dependsOn: ['u1'] }),
      makeUnit({ unitId: 'u4', reqIds: ['REQ-1'], dependsOn: ['u2', 'u3'] }),
    ];
    expect(findDependencyCycles(dagUnits)).toEqual([]);
    expect(lockPlanGaps(makeSnapshot({ requirements: reqs, units: dagUnits, oracles }))).toEqual([]);

    // 2-node cycle (plus a downstream node blocked by the cycle)
    const twoNodeCycle = [
      makeUnit({ unitId: 'u1', reqIds: ['REQ-1'], dependsOn: ['u2'] }),
      makeUnit({ unitId: 'u2', reqIds: ['REQ-1'], dependsOn: ['u1'] }),
      makeUnit({ unitId: 'u3', reqIds: ['REQ-1'], dependsOn: ['u2'] }),
      makeUnit({ unitId: 'u0', reqIds: ['REQ-1'], dependsOn: [] }),
    ];
    expect(findDependencyCycles(twoNodeCycle)).toEqual(['u1', 'u2', 'u3']);
    expect(lockPlanGaps(makeSnapshot({ requirements: reqs, units: twoNodeCycle, oracles })).map((g) => g.code)).toEqual([
      'DEPENDENCY_CYCLE',
    ]);

    // Self-loop: u1 depends on u1
    const selfLoop = [makeUnit({ unitId: 'u1', reqIds: ['REQ-1'], dependsOn: ['u1'] })];
    expect(findDependencyCycles(selfLoop)).toEqual(['u1']);
    expect(lockPlanGaps(makeSnapshot({ requirements: reqs, units: selfLoop, oracles })).map((g) => g.code)).toEqual([
      'DEPENDENCY_CYCLE',
    ]);

    // Retired units are ignored even if they form or participate in cycles
    const retiredCycle = [
      makeUnit({ unitId: 'u1', reqIds: ['REQ-1'], dependsOn: ['u2'], status: 'pending' }),
      makeUnit({ unitId: 'u2', dependsOn: ['u1'], status: 'retired' }),
      makeUnit({ unitId: 'u3', dependsOn: ['u3'], status: 'retired' }),
    ];
    expect(findDependencyCycles(retiredCycle)).toEqual([]);
    expect(lockPlanGaps(makeSnapshot({ requirements: reqs, units: retiredCycle, oracles }))).toEqual([]);
  });

  it('R2-12: rejects detached live non-doc task units with DETACHED_CODE_UNIT while permitting doc/config, slice, and retired units', () => {
    const reqs = [
      makeReq({ reqId: 'REQ-1', kind: 'REQ', status: 'active' }),
      makeReq({ reqId: 'NG-1', kind: 'NG', status: 'active' }),
      makeReq({ reqId: 'REQ-OLD', kind: 'REQ', status: 'superseded' }),
    ];
    const oracles = [makeOracle({ oracleId: 'o1', kind: 'unit', reqIds: ['REQ-1'] })];
    const baseUnit = makeUnit({ unitId: 'u-main', reqIds: ['REQ-1'] });

    for (const badReqIds of [[], ['NG-1'], ['REQ-OLD'], ['REQ-UNKNOWN']]) {
      const gaps = lockPlanGaps(
        makeSnapshot({
          requirements: reqs,
          units: [baseUnit, makeUnit({ unitId: 'u-detached', reqIds: badReqIds, allowedWriteGlobs: ['src/extra.ts'] })],
          oracles,
        }),
      );
      expect(gaps.map((g) => g.code)).toEqual(['DETACHED_CODE_UNIT']);
      expect(gaps[0]?.detail).toContain('u-detached');
    }

    const allowedSnapshot = makeSnapshot({
      requirements: reqs,
      units: [
        baseUnit,
        makeUnit({ unitId: 'u-doc', kind: 'task', reqIds: [], allowedWriteGlobs: ['docs/notes.md'] }),
        makeUnit({ unitId: 's-1', kind: 'slice', reqIds: [], allowedWriteGlobs: ['src/**'] }),
        makeUnit({ unitId: 'u-ret', kind: 'task', status: 'retired', reqIds: [], allowedWriteGlobs: ['src/old.ts'] }),
      ],
      oracles,
    });
    expect(lockPlanGaps(allowedSnapshot)).toEqual([]);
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

  it('fails I1 on empty active requirement set (L0-04)', () => {
    const emptyReport = computeInvariants(makeSnapshot({ requirements: [], units: [], oracles: [] }));
    expect(emptyReport.i1RequirementToProof).toBe(false);
    expect(emptyReport.allClosed).toBe(false);

    const onlyInactiveOrNg = computeInvariants(
      makeSnapshot({
        requirements: [
          makeReq({ reqId: 'NG-1', kind: 'NG', status: 'active' }),
          makeReq({ reqId: 'REQ-OLD', kind: 'REQ', status: 'superseded' }),
          makeReq({ reqId: 'REQ-WAIV', kind: 'REQ', status: 'waived' }),
        ],
      }),
    );
    expect(onlyInactiveOrNg.i1RequirementToProof).toBe(false);
    expect(onlyInactiveOrNg.allClosed).toBe(false);
  });

  it('blocks I1 when non-retired NG oracle or empty-reqIds nongoal_guard/cross_exam is failed or stale (L0-03)', () => {
    const base = closedSnapshot();

    // Failed nongoal_guard bound to active NG-1
    const failedNg = computeInvariants(
      closedSnapshot({
        oracles: [
          ...base.oracles,
          makeOracle({ oracleId: 'o-ng', kind: 'nongoal_guard', reqIds: ['NG-1'], proofStatus: 'failed', dirtyEpoch: 2, provenEpoch: 2 }),
        ],
      }),
    );
    expect(failedNg.i1RequirementToProof).toBe(false);
    expect(failedNg.allClosed).toBe(false);

    // Stale nongoal_guard with empty reqIds
    const staleEmptyNg = computeInvariants(
      closedSnapshot({
        oracles: [
          ...base.oracles,
          makeOracle({ oracleId: 'o-ng-empty', kind: 'nongoal_guard', reqIds: [], proofStatus: 'proven', dirtyEpoch: 5, provenEpoch: 4 }),
        ],
      }),
    );
    expect(staleEmptyNg.i1RequirementToProof).toBe(false);
    expect(staleEmptyNg.allClosed).toBe(false);

    // Failed cross_exam with empty reqIds
    const failedCrossExam = computeInvariants(
      closedSnapshot({
        oracles: [
          ...base.oracles,
          makeOracle({ oracleId: 'o-ce', kind: 'cross_exam', reqIds: [], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null }),
        ],
      }),
    );
    expect(failedCrossExam.i1RequirementToProof).toBe(false);
    expect(failedCrossExam.allClosed).toBe(false);

    // Failed non-retired static oracle bound to active NG-1
    const failedNgStatic = computeInvariants(
      closedSnapshot({
        oracles: [
          ...base.oracles,
          makeOracle({ oracleId: 'o-ng-static', kind: 'static', reqIds: ['NG-1'], proofStatus: 'failed', dirtyEpoch: 1, provenEpoch: null }),
        ],
      }),
    );
    expect(failedNgStatic.i1RequirementToProof).toBe(false);

    // Proven & fresh nongoal_guard/cross_exam plus retired guard and superseded-only oracle -> passes
    const greenWithGuards = computeInvariants(
      closedSnapshot({
        oracles: [
          ...base.oracles,
          makeOracle({ oracleId: 'o-ng-ok', kind: 'nongoal_guard', reqIds: ['NG-1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2 }),
          makeOracle({ oracleId: 'o-ce-ok', kind: 'cross_exam', reqIds: [], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 3 }),
          makeOracle({ oracleId: 'o-ng-ret', kind: 'nongoal_guard', reqIds: [], proofStatus: 'retired', dirtyEpoch: 9, provenEpoch: null }),
          makeOracle({ oracleId: 'o-old', kind: 'unit', reqIds: ['REQ-OLD'], proofStatus: 'failed', dirtyEpoch: 9, provenEpoch: null }),
        ],
      }),
    );
    expect(greenWithGuards.i1RequirementToProof).toBe(true);
    expect(greenWithGuards.allClosed).toBe(true);
  });

  it('R2-12: marks i1RequirementToProof=false when any live non-doc task unit has zero active audited requirements', () => {
    const base = closedSnapshot();
    for (const badReqIds of [[], ['NG-1'], ['REQ-OLD']]) {
      const report = computeInvariants(
        closedSnapshot({
          units: [
            ...base.units,
            makeUnit({ unitId: 'u-rogue', kind: 'task', status: 'done', reqIds: badReqIds, allowedWriteGlobs: ['src/rogue.ts'] }),
          ],
        }),
      );
      expect(report.i1RequirementToProof).toBe(false);
      expect(report.allClosed).toBe(false);
    }

    const cleanReport = computeInvariants(
      closedSnapshot({
        units: [
          ...base.units,
          makeUnit({ unitId: 'u-doc', kind: 'task', status: 'done', reqIds: [], allowedWriteGlobs: ['docs/readme.md'] }),
          makeUnit({ unitId: 's-1', kind: 'slice', status: 'done', reqIds: [], allowedWriteGlobs: ['src/**'] }),
          makeUnit({ unitId: 'u-ret', kind: 'task', status: 'retired', reqIds: [], allowedWriteGlobs: ['src/dead.ts'] }),
        ],
      }),
    );
    expect(cleanReport.i1RequirementToProof).toBe(true);
    expect(cleanReport.allClosed).toBe(true);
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

    // Even with zero active reqs, an empty requirementAudit array is rejected as a shell audit (L0-04).
    const emptyReqsResult = verifyAssessmentTruth([], [], makeReport({ requirementAudit: [] }));
    expect(emptyReqsResult.verdict).toBe('REMEDIATION_REQUIRED');
    expect(emptyReqsResult.overridden).toBe(true);
    expect(emptyReqsResult.blockingGaps.length).toBeGreaterThanOrEqual(2);

    // L0-04: dummy requirementAudit entries cannot pass when there are zero active audited requirements.
    const dummyWithZeroTargets = verifyAssessmentTruth(
      [makeReq({ reqId: 'NG-1', kind: 'NG' }), makeReq({ reqId: 'REQ-WAIVED', status: 'waived' })],
      [],
      makeReport({ requirementAudit: [makeAuditItem({ reqId: 'DUMMY-1', status: 'VERIFIED_100' })] }),
    );
    expect(dummyWithZeroTargets.verdict).toBe('REMEDIATION_REQUIRED');
    expect(dummyWithZeroTargets.overridden).toBe(true);
    expect(dummyWithZeroTargets.blockingGaps.length).toBeGreaterThanOrEqual(1);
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

    // Retired oracle & non-guard oracle bound only to waived/inactive req are ignored
    const retiredAndWaivedOnly = verifyAssessmentTruth(
      baseReqs,
      [
        ...baseOracles,
        makeOracle({ oracleId: 'o-retired', reqIds: ['REQ-1'], proofStatus: 'retired', dirtyEpoch: 9, provenEpoch: 1 }),
        makeOracle({ oracleId: 'o-retired-ng', kind: 'nongoal_guard', reqIds: [], proofStatus: 'retired', dirtyEpoch: 9, provenEpoch: null }),
        makeOracle({ oracleId: 'o-waived', kind: 'unit', reqIds: ['REQ-WAIVED'], proofStatus: 'failed', dirtyEpoch: 9, provenEpoch: null }),
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(retiredAndWaivedOnly.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(retiredAndWaivedOnly.overridden).toBe(false);

    // L0-03: non-retired oracle bound to active NG, or nongoal_guard/cross_exam with empty reqIds, forces REMEDIATION_REQUIRED
    const failedNgOracle = verifyAssessmentTruth(
      baseReqs,
      [
        ...baseOracles,
        makeOracle({ oracleId: 'o-ng', kind: 'nongoal_guard', reqIds: ['NG-1'], proofStatus: 'failed', dirtyEpoch: 9, provenEpoch: null }),
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(failedNgOracle.verdict).toBe('REMEDIATION_REQUIRED');
    expect(failedNgOracle.overridden).toBe(true);
    expect(failedNgOracle.blockingGaps.some((g) => g.includes('o-ng'))).toBe(true);

    const staleEmptyNg = verifyAssessmentTruth(
      baseReqs,
      [
        ...baseOracles,
        makeOracle({ oracleId: 'o-ng-empty', kind: 'nongoal_guard', reqIds: [], proofStatus: 'proven', dirtyEpoch: 5, provenEpoch: 4 }),
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(staleEmptyNg.verdict).toBe('REMEDIATION_REQUIRED');
    expect(staleEmptyNg.overridden).toBe(true);
    expect(staleEmptyNg.blockingGaps.some((g) => g.includes('o-ng-empty'))).toBe(true);

    const unprovenCrossExam = verifyAssessmentTruth(
      baseReqs,
      [
        ...baseOracles,
        makeOracle({ oracleId: 'o-ce-empty', kind: 'cross_exam', reqIds: [], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null }),
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(unprovenCrossExam.verdict).toBe('REMEDIATION_REQUIRED');
    expect(unprovenCrossExam.overridden).toBe(true);
    expect(unprovenCrossExam.blockingGaps.some((g) => g.includes('o-ce-empty'))).toBe(true);

    // Active NG bound to a non-guard oracle also blocks closeout if failed
    const failedNgStatic = verifyAssessmentTruth(
      baseReqs,
      [
        ...baseOracles,
        makeOracle({ oracleId: 'o-ng-static', kind: 'static', reqIds: ['NG-1'], proofStatus: 'failed', dirtyEpoch: 2, provenEpoch: null }),
      ],
      makeReport({ requirementAudit: cleanAudit }),
    );
    expect(failedNgStatic.verdict).toBe('REMEDIATION_REQUIRED');
    expect(failedNgStatic.overridden).toBe(true);
    expect(failedNgStatic.blockingGaps.some((g) => g.includes('o-ng-static'))).toBe(true);
  });

  it('flags antiSlopClean=false and architectureHealth=DEGRADED, and preserves PAUSE_FOR_HUMAN (L0-05)', () => {
    const slopFailed = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: false, blockingFindings: [] },
      }),
    );
    expect(slopFailed.verdict).toBe('REMEDIATION_REQUIRED');
    expect(slopFailed.overridden).toBe(true);
    expect(slopFailed.blockingGaps.length).toBeGreaterThanOrEqual(1);

    const degradedArch = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        architectureHealth: {
          status: 'DEGRADED',
          entropyRisks: ['god module'],
          duplicatePrimitives: ['hash'],
        },
      }),
    );
    expect(degradedArch.verdict).toBe('REMEDIATION_REQUIRED');
    expect(degradedArch.overridden).toBe(true);
    expect(degradedArch.blockingGaps.some((g) => g.includes('DEGRADED'))).toBe(true);

    const watchArch = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        requirementAudit: cleanAudit,
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'WATCH', entropyRisks: ['minor'] },
      }),
    );
    expect(watchArch.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(watchArch.overridden).toBe(false);

    // PAUSE_FOR_HUMAN must NOT be downgraded to REMEDIATION_REQUIRED even when blockingGaps are present.
    const paused = verifyAssessmentTruth(
      baseReqs,
      baseOracles,
      makeReport({
        verdict: 'PAUSE_FOR_HUMAN',
        requirementAudit: [makeAuditItem({ reqId: 'REQ-1', status: 'PARTIAL', gap: 'needs decision' })],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: false, blockingFindings: [] },
        architectureHealth: { status: 'DEGRADED' },
      }),
    );
    expect(paused.verdict).toBe('PAUSE_FOR_HUMAN');
    expect(paused.declaredVerdict).toBe('PAUSE_FOR_HUMAN');
    expect(paused.overridden).toBe(false);
    expect(paused.blockingGaps.length).toBeGreaterThanOrEqual(3);

    // Verify optional duplicateGapDetected field on RunSnapshot type
    const snapWithDup = makeSnapshot({ duplicateGapDetected: true });
    expect(snapWithDup.duplicateGapDetected).toBe(true);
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

  it('matches node:crypto SHA-256 on lone high/low and reversed surrogates (L0-14)', () => {
    const malformed = ['\ud800', '\udbff', '\ud83dabc', 'prefix\ud800', '\ud83d\ud83d\ude80', '\udc00', 'a\udfffb', '\ude80\ud83d'];
    for (const input of malformed) {
      expect(sha256Hex(input)).toBe(nodeSha256(input));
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

    // R15: an empty chain has nothing to recompute, so it is UNVERIFIED — never "valid" (it used to report GENESIS as ok).
    expect(verifyEventHashChain([])).toEqual({ ok: false, status: 'unverified', count: 0 });

    // Valid multi-event chain (R15 adds the `status` discriminator; the head contract is unchanged)
    expect(verifyEventHashChain(chain)).toMatchObject({ ok: true, status: 'valid', headHash: prev });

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
