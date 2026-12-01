import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FSM_EDGES,
  HIGH_RISK_SEGMENTS,
  MAX_FLAKE_ISOLATIONS,
  MAX_INFRA_RETRIES,
  RUN_STATES,
  allowedEventsFrom,
  globMatches,
  globToRegExp,
  isHighRiskPath,
  reduceFailureRung,
  routeModelForTask,
  transitionRun,
  verifyEventHashChain,
  type BerryErrorCode,
  type FailureCategory,
  type FailureLadderState,
  type LadderDecision,
  type ModelRouteDecision,
  type RunEvent,
  type RunSnapshot,
  type RunState,
  type TaskPhase,
} from '../packages/core/src/index.js';
import { SqliteStateStore } from '../packages/engines/src/index.js';

// =============================================================================
// Matrix 1 — globMatches (Uint8Array DP) vs globToRegExp Differential Parity
// =============================================================================

interface GlobParityCase {
  readonly label: string;
  readonly glob: string;
  readonly path: string;
  readonly expected: boolean;
}

const GLOB_PARITY_CASES: readonly GlobParityCase[] = [
  // ** wildcard
  { label: '** matches nested path', glob: '**', path: 'a/b/c/d.ts', expected: true },
  { label: '** matches empty string', glob: '**', path: '', expected: true },
  // * single-segment wildcard
  { label: '* matches single segment', glob: '*', path: 'index.ts', expected: true },
  { label: '* rejects path with slash', glob: '*', path: 'src/index.ts', expected: false },
  { label: '* matches embedded newline', glob: '*', path: 'a\nb', expected: true },
  // ? single non-slash char
  { label: '? matches single char', glob: '?', path: 'x', expected: true },
  { label: '? rejects slash', glob: '?', path: '/', expected: false },
  // **/a leading recursive dir
  { label: '**/a matches root a', glob: '**/a', path: 'a', expected: true },
  { label: '**/a matches deep x/y/a', glob: '**/a', path: 'x/y/a', expected: true },
  { label: '**/a rejects suffix xa', glob: '**/a', path: 'xa', expected: false },
  // a/**/b middle recursive dir
  { label: 'a/**/b matches zero dirs a/b', glob: 'a/**/b', path: 'a/b', expected: true },
  { label: 'a/**/b matches multi dirs a/x/y/b', glob: 'a/**/b', path: 'a/x/y/b', expected: true },
  { label: 'a/**/b rejects missing slash ab', glob: 'a/**/b', path: 'ab', expected: false },
  // a/** trailing recursive wildcard
  { label: 'a/** matches a/x/y', glob: 'a/**', path: 'a/x/y', expected: true },
  { label: 'a/** rejects bare a', glob: 'a/**', path: 'a', expected: false },
  // a/**/b/**/c chained recursive wildcards
  { label: 'a/**/b/**/c matches compact a/b/c', glob: 'a/**/b/**/c', path: 'a/b/c', expected: true },
  { label: 'a/**/b/**/c matches deep chain', glob: 'a/**/b/**/c', path: 'a/1/2/b/3/4/c', expected: true },
  { label: 'a/**/b/**/c rejects missing b', glob: 'a/**/b/**/c', path: 'a/1/2/c', expected: false },
  // **/*.test.ts
  { label: '**/*.test.ts matches nested test', glob: '**/*.test.ts', path: 'packages/core/tests/fsm.test.ts', expected: true },
  { label: '**/*.test.ts rejects wrong ext', glob: '**/*.test.ts', path: 'packages/core/tests/fsm.test.tsx', expected: false },
  // Next.js / regex metacharacter paths
  { label: 'src/(auth)/[id]/*.tsx matches literal parens/brackets', glob: 'src/(auth)/[id]/*.tsx', path: 'src/(auth)/[id]/page.tsx', expected: true },
  { label: 'src/(auth)/[id]/*.tsx rejects stripped metachars', glob: 'src/(auth)/[id]/*.tsx', path: 'src/auth/123/page.tsx', expected: false },
  { label: 'a+b.c matches literal plus and dot', glob: 'a+b.c', path: 'a+b.c', expected: true },
  { label: 'a+b.c rejects regex quantifier expansion', glob: 'a+b.c', path: 'aabxc', expected: false },
  // Newlines, empty globs, consecutive ***, trailing /
  { label: 'a\\nb matches literal newline', glob: 'a\nb', path: 'a\nb', expected: true },
  { label: 'empty glob matches empty path only', glob: '', path: '', expected: true },
  { label: 'empty glob rejects non-empty path', glob: '', path: 'a', expected: false },
  { label: 'consecutive *** matches nested path', glob: '***', path: 'x/y/z.ts', expected: true },
  { label: 'trailing / matches dir with trailing slash', glob: 'a/**/', path: 'a/x/y/', expected: true },
  { label: 'trailing / rejects path without trailing slash', glob: 'a/**/', path: 'a/x/y', expected: false },
];

const CARTESIAN_TRICKY_GLOBS: readonly string[] = [
  '',
  '**',
  '*',
  '?',
  '**/a',
  'a/**/b',
  'a/**',
  'a/**/b/**/c',
  '**/*.test.ts',
  'src/(auth)/[id]/*.tsx',
  'a+b.c',
  'a\nb',
  '***',
  '***/a',
  'a/**/',
  'src/dir/',
  'src/$v/{a|b}\\c^d.ts',
  '**/?/*.ts',
  'a/*/**/b/?',
];

const CARTESIAN_TRICKY_PATHS: readonly string[] = [
  '',
  '/',
  'a',
  'a/',
  'ab',
  'xa',
  'a/b',
  'a/b/',
  'a/x/y/b',
  'a/b/c',
  'a/1/b/2/3/c',
  'a/1/c',
  'foo.test.ts',
  'foo.test.tsx',
  'packages/core/tests/fsm.test.ts',
  'src/(auth)/[id]/page.tsx',
  'src/(auth)/[id]/nested/page.tsx',
  'src/auth/42/page.tsx',
  'a+b.c',
  'aabxc',
  'a\nb',
  'a/b\nc',
  'src/dir/',
  'src/dir',
  'src/$v/{a|b}\\c^d.ts',
  'x/y/a',
  'a/x/y/',
  'a/z/b/q',
];

describe('Matrix 1 — globMatches (Uint8Array DP) vs globToRegExp Differential Parity', () => {
  it.each(GLOB_PARITY_CASES)('$label ($glob vs $path -> $expected)', ({ glob, path, expected }) => {
    const dpResult = globMatches(glob, path);
    const reResult = globToRegExp(glob).test(path);
    expect(dpResult).toBe(expected);
    expect(reResult).toBe(expected);
    expect(dpResult).toBe(reResult);
  });

  it('maintains 100% differential parity across full Cartesian product of tricky globs and paths', () => {
    let checked = 0;
    for (const glob of CARTESIAN_TRICKY_GLOBS) {
      const re = globToRegExp(glob);
      for (const path of CARTESIAN_TRICKY_PATHS) {
        expect(globMatches(glob, path), `mismatch for glob=${JSON.stringify(glob)} path=${JSON.stringify(path)}`).toBe(re.test(path));
        checked += 1;
      }
    }
    expect(checked).toBe(CARTESIAN_TRICKY_GLOBS.length * CARTESIAN_TRICKY_PATHS.length);
  });
});

// =============================================================================
// Matrix 2 — Failure Ladder Exhaustive State-Space Termination
// =============================================================================

const FAILURE_CATEGORIES: readonly FailureCategory[] = [
  'ENV_INFRA',
  'DETERMINISTIC_CODE_DEFECT',
  'SUSPECTED_FLAKE',
  'FLAKY_REGRESSION',
];
const RETRY_RUNGS = [0, 1, 2, 3] as const;
const INFRA_RETRIES = [0, 1, 2] as const;
const FLAKE_ISOLATIONS = [0, 1, 2, 3] as const;
const SAME_SIGNATURES = [false, true] as const;

const FAILURE_CATEGORY_RUNG_CASES: readonly { readonly category: FailureCategory; readonly retryRung: number }[] =
  FAILURE_CATEGORIES.flatMap((category) => RETRY_RUNGS.map((retryRung) => ({ category, retryRung })));

function expectedLadderResult(
  state: FailureLadderState,
  category: FailureCategory,
  sameFailureSignature: boolean,
): { readonly decision: LadderDecision; readonly code: BerryErrorCode | null; readonly next: FailureLadderState } {
  if (category === 'ENV_INFRA') {
    return state.infraRetries < MAX_INFRA_RETRIES
      ? { decision: 'AUTO_RECOVER_INFRA', code: null, next: { ...state, infraRetries: state.infraRetries + 1 } }
      : { decision: 'BREAKER', code: 'INFRA_UNHEALTHY', next: state };
  }
  if (category === 'SUSPECTED_FLAKE') {
    return state.flakeIsolations < MAX_FLAKE_ISOLATIONS
      ? { decision: 'ISOLATE_DEBT', code: null, next: { ...state, flakeIsolations: state.flakeIsolations + 1 } }
      : { decision: 'BREAKER', code: 'FLAKY_STORM_EXCEEDED', next: state };
  }
  if (category === 'FLAKY_REGRESSION') {
    return state.retryRung >= 2
      ? { decision: 'BREAKER', code: 'ORACLE_FAILED', next: { ...state, retryRung: 3 } }
      : { decision: 'FIX_RACE', code: null, next: { ...state, retryRung: state.retryRung + 1 } };
  }
  if (state.retryRung === 0) {
    return sameFailureSignature
      ? { decision: 'FRESH_SUBAGENT', code: null, next: { ...state, retryRung: 2 } }
      : { decision: 'RETRY_SAME_CONTEXT', code: null, next: { ...state, retryRung: 1 } };
  }
  if (state.retryRung === 1) {
    return { decision: 'FRESH_SUBAGENT', code: null, next: { ...state, retryRung: 2 } };
  }
  return { decision: 'BREAKER', code: 'ORACLE_FAILED', next: { ...state, retryRung: 3 } };
}

describe('Matrix 2 — Failure Ladder Exhaustive State-Space Termination (reduceFailureRung)', () => {
  it.each(FAILURE_CATEGORY_RUNG_CASES)(
    'sweeps $category at retryRung=$retryRung across all infraRetries x flakeIsolations x sameFailureSignature',
    ({ category, retryRung }) => {
      let statesChecked = 0;
      for (const infraRetries of INFRA_RETRIES) {
        for (const flakeIsolations of FLAKE_ISOLATIONS) {
          for (const sameFailureSignature of SAME_SIGNATURES) {
            const state: FailureLadderState = Object.freeze({ retryRung, infraRetries, flakeIsolations });
            const outcome = reduceFailureRung(state, category, { sameFailureSignature });
            const expected = expectedLadderResult(state, category, sameFailureSignature);

            expect(outcome.decision).toBe(expected.decision);
            expect(outcome.code).toBe(expected.code);
            expect(outcome.next).toEqual(expected.next);

            // Non-consuming invariants: ENV_INFRA and SUSPECTED_FLAKE NEVER increment retryRung
            if (category === 'ENV_INFRA' || category === 'SUSPECTED_FLAKE') {
              expect(outcome.next.retryRung).toBe(state.retryRung);
            }
            // Cap invariants: BREAKER always carries the exact BerryErrorCode
            if (outcome.decision === 'BREAKER') {
              const expectedCode: BerryErrorCode =
                category === 'ENV_INFRA'
                  ? 'INFRA_UNHEALTHY'
                  : category === 'SUSPECTED_FLAKE'
                    ? 'FLAKY_STORM_EXCEEDED'
                    : 'ORACLE_FAILED';
              expect(outcome.code).toBe(expectedCode);
            } else {
              expect(outcome.code).toBeNull();
            }
            statesChecked += 1;
          }
        }
      }
      expect(statesChecked).toBe(INFRA_RETRIES.length * FLAKE_ISOLATIONS.length * SAME_SIGNATURES.length);
    },
  );

  it.each(FAILURE_CATEGORIES)(
    'guarantees termination to BREAKER within <= 3 non-breaker steps from every state for %s',
    (category) => {
      const expectedBreakerCode: BerryErrorCode =
        category === 'ENV_INFRA'
          ? 'INFRA_UNHEALTHY'
          : category === 'SUSPECTED_FLAKE'
            ? 'FLAKY_STORM_EXCEEDED'
            : 'ORACLE_FAILED';

      for (const retryRung of RETRY_RUNGS) {
        for (const infraRetries of INFRA_RETRIES) {
          for (const flakeIsolations of FLAKE_ISOLATIONS) {
            for (const sameFailureSignature of SAME_SIGNATURES) {
              let cur: FailureLadderState = { retryRung, infraRetries, flakeIsolations };
              let nonBreakerSteps = 0;
              let terminalCode: BerryErrorCode | null = null;

              for (let iter = 0; iter < 10; iter += 1) {
                const res = reduceFailureRung(cur, category, { sameFailureSignature });
                if (category === 'ENV_INFRA' || category === 'SUSPECTED_FLAKE') {
                  expect(res.next.retryRung).toBe(retryRung);
                }
                cur = res.next;
                if (res.decision === 'BREAKER') {
                  terminalCode = res.code;
                  break;
                }
                nonBreakerSteps += 1;
              }

              expect(terminalCode).toBe(expectedBreakerCode);
              expect(nonBreakerSteps).toBeLessThanOrEqual(3);
            }
          }
        }
      }
    },
  );

  it('keeps retryRung untouched when interleaving ENV_INFRA and SUSPECTED_FLAKE before code defects', () => {
    let state: FailureLadderState = { retryRung: 0, infraRetries: 0, flakeIsolations: 0 };
    const infra1 = reduceFailureRung(state, 'ENV_INFRA');
    expect(infra1.decision).toBe('AUTO_RECOVER_INFRA');
    expect(infra1.next.retryRung).toBe(0);
    state = infra1.next;

    const flake1 = reduceFailureRung(state, 'SUSPECTED_FLAKE');
    expect(flake1.decision).toBe('ISOLATE_DEBT');
    expect(flake1.next.retryRung).toBe(0);
    state = flake1.next;

    const flake2 = reduceFailureRung(state, 'SUSPECTED_FLAKE');
    expect(flake2.next).toEqual({ retryRung: 0, infraRetries: 1, flakeIsolations: 2 });
    state = flake2.next;

    // Duplicate failure signature jumps straight from R0 -> R2, then R3 BREAKER in 1 non-breaker step
    const dedup = reduceFailureRung(state, 'DETERMINISTIC_CODE_DEFECT', { sameFailureSignature: true });
    expect(dedup.decision).toBe('FRESH_SUBAGENT');
    expect(dedup.next).toEqual({ retryRung: 2, infraRetries: 1, flakeIsolations: 2 });

    const breaker = reduceFailureRung(dedup.next, 'DETERMINISTIC_CODE_DEFECT', { sameFailureSignature: true });
    expect(breaker.decision).toBe('BREAKER');
    expect(breaker.code).toBe('ORACLE_FAILED');
    expect(breaker.next.retryRung).toBe(3);
  });
});

// =============================================================================
// Matrix 3 — Model Router Combinatorial Table (routeModelForTask)
// =============================================================================

const TASK_PHASES: readonly TaskPhase[] = ['planning', 'assessment', 'wave0_contract', 'execution', 'firefighting'];
const RISK_MODES = [
  { riskLabel: 'normal', highRisk: false, touchedPaths: ['packages/cli/src/format.ts'] },
  { riskLabel: 'high-risk', highRisk: true, touchedPaths: ['packages/core/src/auth/token.ts'] },
] as const;
const FAMILY_COUNTS = [1, 3] as const;

const MODEL_ROUTER_CASES = TASK_PHASES.flatMap((phase) =>
  RISK_MODES.flatMap((risk) =>
    FAMILY_COUNTS.map((availableFamilies) => ({
      phase,
      riskLabel: risk.riskLabel,
      highRisk: risk.highRisk,
      touchedPaths: risk.touchedPaths,
      availableFamilies,
    })),
  ),
);

function expectedRoute(
  phase: TaskPhase,
  highRisk: boolean,
  mechanical: boolean,
  economyMechanical: boolean,
  availableFamilies: number,
): Pick<ModelRouteDecision, 'role' | 'selection' | 'preferOrthogonalFamily'> {
  const baseRole: ModelRouteDecision['role'] =
    phase === 'planning' || phase === 'wave0_contract'
      ? 'architect'
      : phase === 'assessment'
        ? 'auditor'
        : phase === 'firefighting'
          ? 'implementer_high'
          : mechanical
            ? 'implementer_std'
            : 'implementer_high';

  if (availableFamilies <= 1) {
    return { role: baseRole, selection: 'inherit', preferOrthogonalFamily: false };
  }
  const frontierLocked = phase !== 'execution' || highRisk;
  if (frontierLocked) {
    return {
      role: phase === 'execution' && highRisk ? 'implementer_high' : baseRole,
      selection: 'frontier',
      preferOrthogonalFamily: phase === 'assessment' || phase === 'firefighting',
    };
  }
  if (mechanical && economyMechanical) {
    return { role: 'implementer_eco', selection: 'fast', preferOrthogonalFamily: false };
  }
  return { role: baseRole, selection: 'standard', preferOrthogonalFamily: false };
}

describe('Matrix 3 — Model Router Combinatorial Table (routeModelForTask)', () => {
  it.each(MODEL_ROUTER_CASES)(
    'routes phase=$phase risk=$riskLabel families=$availableFamilies across mechanical x economyMechanical',
    ({ phase, highRisk, touchedPaths, availableFamilies }) => {
      for (const mechanical of [false, true] as const) {
        for (const economyMechanical of [false, true] as const) {
          const decision = routeModelForTask({
            phase,
            touchedPaths,
            mechanical,
            economyMechanical,
            availableFamilies,
          });
          const expected = expectedRoute(phase, highRisk, mechanical, economyMechanical, availableFamilies);

          expect(decision.role).toBe(expected.role);
          expect(decision.selection).toBe(expected.selection);
          expect(decision.preferOrthogonalFamily).toBe(expected.preferOrthogonalFamily);
          expect(decision.reason).toContain(`phase=${phase}`);

          // Biconditional invariant: selection === 'fast' ONLY on non-high-risk mechanical economy execution with multi-family
          const shouldBeFast =
            availableFamilies > 1 && phase === 'execution' && !highRisk && mechanical && economyMechanical;
          expect(decision.selection === 'fast').toBe(shouldBeFast);

          // Single-family always downgrades to inherit and never requests orthogonal family
          if (availableFamilies <= 1) {
            expect(decision.selection).toBe('inherit');
            expect(decision.preferOrthogonalFamily).toBe(false);
          }

          // Multi-family orthogonal preference strictly on assessment and firefighting
          if (availableFamilies > 1) {
            expect(decision.preferOrthogonalFamily).toBe(phase === 'assessment' || phase === 'firefighting');
          }
        }
      }
    },
  );

  it('locks frontier on every HIGH_RISK_SEGMENT including camelCase and Windows separators', () => {
    for (const segment of HIGH_RISK_SEGMENTS) {
      const variants = [
        `packages/core/src/${segment}/handler.ts`,
        `packages\\engines\\src\\user${segment[0]!.toUpperCase()}${segment.slice(1)}Service.ts`,
      ];
      for (const path of variants) {
        expect(isHighRiskPath(path), `expected high-risk detection for ${path}`).toBe(true);
        const decision = routeModelForTask({
          phase: 'execution',
          touchedPaths: [path],
          mechanical: true,
          economyMechanical: true,
          availableFamilies: 3,
        });
        expect(decision.selection).toBe('frontier');
        expect(decision.role).toBe('implementer_high');
        expect(decision.preferOrthogonalFamily).toBe(false);
      }
    }
  });
});

// =============================================================================
// Matrix 4 — FSM Purity & Immutability Matrix (transitionRun)
// =============================================================================

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function makeSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-fsm-purity',
    tier: 3,
    state: 'SCOPING',
    outcome: null,
    workspaceTreeEpoch: 2,
    objectiveRevision: 1,
    ultracodeClarified: true,
    humanAmendAuthorized: true,
    activeUnitId: 'U-1',
    activeUnitHasDiff: true,
    cleanWorkspace: true,
    backgroundWriters: 0,
    pendingFirewallRollbacks: 0,
    pendingAmendments: 0,
    unitsDoneSinceAssess: 1,
    remediationRounds: 0,
    maxRemediationRounds: 2,
    lastAssessEpoch: 2,
    lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
    budget: { maxUsd: 20, spentUsd: 1, maxTokens: 100_000, spentTokens: 5_000, maxHours: 4, elapsedHours: 0.25 },
    requirements: [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Core feature', revisionIntroduced: 1 },
    ],
    units: [
      {
        unitId: 'U-1',
        parentId: null,
        kind: 'task',
        seq: 1,
        wave: 1,
        isSketch: false,
        title: 'Implement core feature',
        reqIds: ['REQ-1'],
        dependsOn: [],
        allowedWriteGlobs: ['src/core.ts'],
        retryRung: 0,
        status: 'done',
        commitSha: 'deadbeef',
      },
    ],
    oracles: [
      {
        oracleId: 'O-1',
        reqIds: ['REQ-1'],
        kind: 'unit',
        argv: ['vitest', 'run'],
        proofStatus: 'proven',
        dirtyEpoch: 2,
        provenEpoch: 2,
        lastExitCode: 0,
      },
    ],
    invariantEvidence: {
      controlPlaneOk: true,
      antiSlopOk: true,
      architectureOk: true,
      ledgerOk: true,
      attestationOk: true,
    },
    ...overrides,
  };
}

const CANONICAL_ALL_EVENTS: readonly RunEvent[] = [
  { type: 'start_run' },
  { type: 'cancel' },
  { type: 'pause_scoping', reason: 'HUMAN_PAUSE' },
  { type: 'plan_locked' },
  { type: 'amend_or_refine', mode: 'amend' },
  { type: 'unit_ready' },
  { type: 'pause_or_stop', reason: 'HUMAN_PAUSE' },
  { type: 'retry_or_advance', mode: 'retry' },
  { type: 'refine_next_slice' },
  { type: 'breaker_or_redline', reason: 'R3_BREAKER' },
  { type: 'all_invariants_closed' },
  { type: 'resume_exec' },
  { type: 'resume_replan' },
  { type: 'abort' },
];

interface FsmValidStateCase {
  readonly state: RunState;
  readonly cases: readonly {
    readonly snapshot: RunSnapshot;
    readonly event: RunEvent;
    readonly expectedTo: RunState;
    readonly expectedOutcome: RunSnapshot['outcome'];
  }[];
}

const FSM_VALID_STATE_CASES: readonly FsmValidStateCase[] = [
  {
    state: 'IDLE',
    cases: [
      { snapshot: makeSnapshot({ state: 'IDLE', tier: 2 }), event: { type: 'start_run' }, expectedTo: 'SCOPING', expectedOutcome: null },
      { snapshot: makeSnapshot({ state: 'IDLE', tier: 3 }), event: { type: 'start_run' }, expectedTo: 'SCOPING', expectedOutcome: null },
    ],
  },
  {
    state: 'SCOPING',
    cases: [
      { snapshot: makeSnapshot({ state: 'SCOPING', cleanWorkspace: true }), event: { type: 'cancel' }, expectedTo: 'IDLE', expectedOutcome: 'cancelled' },
      { snapshot: makeSnapshot({ state: 'SCOPING' }), event: { type: 'pause_scoping', reason: 'HUMAN_PAUSE' }, expectedTo: 'PAUSED', expectedOutcome: null },
      { snapshot: makeSnapshot({ state: 'SCOPING' }), event: { type: 'plan_locked' }, expectedTo: 'EXECUTING', expectedOutcome: null },
    ],
  },
  {
    state: 'EXECUTING',
    cases: [
      { snapshot: makeSnapshot({ state: 'EXECUTING', humanAmendAuthorized: true }), event: { type: 'amend_or_refine', mode: 'amend' }, expectedTo: 'SCOPING', expectedOutcome: null },
      {
        snapshot: makeSnapshot({
          state: 'EXECUTING',
          units: [
            {
              unitId: 'S-2',
              parentId: null,
              kind: 'slice',
              seq: 2,
              wave: 1,
              isSketch: true,
              title: 'Next sketch slice',
              reqIds: ['REQ-1'],
              dependsOn: [],
              allowedWriteGlobs: ['src/next.ts'],
              retryRung: 0,
              status: 'sketch',
              commitSha: null,
            },
          ],
        }),
        event: { type: 'amend_or_refine', mode: 'refine' },
        expectedTo: 'SCOPING',
        expectedOutcome: null,
      },
      { snapshot: makeSnapshot({ state: 'EXECUTING', units: [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Active unit', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/core.ts'], retryRung: 0, status: 'in_progress', commitSha: null }] }), event: { type: 'unit_ready' }, expectedTo: 'VERIFYING', expectedOutcome: null },
      { snapshot: makeSnapshot({ state: 'EXECUTING' }), event: { type: 'pause_or_stop', reason: 'HUMAN_PAUSE' }, expectedTo: 'PAUSED', expectedOutcome: null },
    ],
  },
  {
    state: 'VERIFYING',
    cases: [
      { snapshot: makeSnapshot({ state: 'VERIFYING' }), event: { type: 'retry_or_advance', mode: 'retry' }, expectedTo: 'EXECUTING', expectedOutcome: null },
      {
        snapshot: makeSnapshot({
          state: 'VERIFYING',
          activeUnitId: 'U-1',
          units: [
            {
              unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Done unit',
              reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'done', commitSha: 'abc123',
            },
            {
              unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Pending unit',
              reqIds: ['REQ-1'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/b.ts'], retryRung: 0, status: 'pending', commitSha: null,
            },
          ],
        }),
        event: { type: 'retry_or_advance', mode: 'advance' },
        expectedTo: 'EXECUTING',
        expectedOutcome: null,
      },
      {
        snapshot: makeSnapshot({
          state: 'VERIFYING',
          lastAssessVerdict: 'REFINE_NEXT_SLICE',
          units: [
            {
              unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 1, isSketch: true, title: 'Sketch slice',
              reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/s2.ts'], retryRung: 0, status: 'sketch', commitSha: null,
            },
          ],
        }),
        event: { type: 'refine_next_slice' },
        expectedTo: 'SCOPING',
        expectedOutcome: null,
      },
      { snapshot: makeSnapshot({ state: 'VERIFYING' }), event: { type: 'breaker_or_redline', reason: 'R3_BREAKER' }, expectedTo: 'PAUSED', expectedOutcome: null },
      { snapshot: makeSnapshot({ state: 'VERIFYING' }), event: { type: 'all_invariants_closed' }, expectedTo: 'IDLE', expectedOutcome: 'completed' },
    ],
  },
  {
    state: 'PAUSED',
    cases: [
      { snapshot: makeSnapshot({ state: 'PAUSED' }), event: { type: 'resume_exec' }, expectedTo: 'EXECUTING', expectedOutcome: null },
      { snapshot: makeSnapshot({ state: 'PAUSED' }), event: { type: 'resume_replan' }, expectedTo: 'SCOPING', expectedOutcome: null },
      { snapshot: makeSnapshot({ state: 'PAUSED' }), event: { type: 'abort' }, expectedTo: 'IDLE', expectedOutcome: 'aborted' },
    ],
  },
];

interface FsmInvalidStateCase {
  readonly state: RunState;
  readonly guardBlockedCases: readonly {
    readonly snapshot: RunSnapshot;
    readonly event: RunEvent;
    readonly expectedCode: BerryErrorCode;
  }[];
}

const FSM_INVALID_STATE_CASES: readonly FsmInvalidStateCase[] = [
  {
    state: 'IDLE',
    guardBlockedCases: [
      { snapshot: makeSnapshot({ state: 'IDLE', tier: 1 }), event: { type: 'start_run' }, expectedCode: 'INVALID_TRANSITION' },
    ],
  },
  {
    state: 'SCOPING',
    guardBlockedCases: [
      { snapshot: makeSnapshot({ state: 'SCOPING', cleanWorkspace: false }), event: { type: 'cancel' }, expectedCode: 'GUARD_BLOCKED' },
      { snapshot: makeSnapshot({ state: 'SCOPING', requirements: [] }), event: { type: 'plan_locked' }, expectedCode: 'GUARD_BLOCKED' },
      { snapshot: makeSnapshot({ state: 'SCOPING' }), event: { type: 'pause_scoping', reason: 'BUDGET_EXCEEDED' }, expectedCode: 'GUARD_BLOCKED' },
    ],
  },
  {
    state: 'EXECUTING',
    guardBlockedCases: [
      { snapshot: makeSnapshot({ state: 'EXECUTING', humanAmendAuthorized: false }), event: { type: 'amend_or_refine', mode: 'amend' }, expectedCode: 'GUARD_BLOCKED' },
      { snapshot: makeSnapshot({ state: 'EXECUTING', backgroundWriters: 1, units: [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Active unit', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/core.ts'], retryRung: 0, status: 'in_progress', commitSha: null }] }), event: { type: 'unit_ready' }, expectedCode: 'BACKGROUND_JOB_ACTIVE' },
      { snapshot: makeSnapshot({ state: 'EXECUTING', pendingFirewallRollbacks: 1, units: [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Active unit', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/core.ts'], retryRung: 0, status: 'in_progress', commitSha: null }] }), event: { type: 'unit_ready' }, expectedCode: 'FIREWALL_BLOCKED' },
    ],
  },
  {
    state: 'VERIFYING',
    guardBlockedCases: [
      { snapshot: makeSnapshot({ state: 'VERIFYING', lastAssessVerdict: 'CONTINUE' }), event: { type: 'all_invariants_closed' }, expectedCode: 'ULTRACODE_ASSESSMENT_REQUIRED' },
      {
        snapshot: makeSnapshot({
          state: 'VERIFYING',
          invariantEvidence: { controlPlaneOk: true, antiSlopOk: true, architectureOk: true, ledgerOk: true, attestationOk: false },
        }),
        event: { type: 'all_invariants_closed' },
        expectedCode: 'SHELL_WORKFLOW_REJECTED',
      },
      { snapshot: makeSnapshot({ state: 'VERIFYING' }), event: { type: 'breaker_or_redline', reason: 'REMEDIATION_LIMIT_REACHED' }, expectedCode: 'GUARD_BLOCKED' },
    ],
  },
  {
    state: 'PAUSED',
    guardBlockedCases: [
      { snapshot: makeSnapshot({ state: 'PAUSED' }), event: { type: 'unit_ready' }, expectedCode: 'INVALID_TRANSITION' },
    ],
  },
];

describe('Matrix 4 — FSM Purity & Immutability Matrix (transitionRun)', () => {
  it.each(FSM_VALID_STATE_CASES)(
    'valid transitions from $state never mutate deep-frozen RunSnapshot and are deterministic',
    ({ state, cases }) => {
      for (const { snapshot, event, expectedTo, expectedOutcome } of cases) {
        const frozenSnap = deepFreeze(structuredClone(snapshot));
        const frozenEvent = deepFreeze(structuredClone(event));
        const beforeJson = JSON.stringify(frozenSnap);

        const first = transitionRun(frozenSnap, frozenEvent);
        const second = transitionRun(frozenSnap, frozenEvent);

        expect(first).toEqual({ ok: true, event: event.type, from: state, to: expectedTo, outcome: expectedOutcome });
        expect(second).toEqual(first);
        expect(JSON.stringify(frozenSnap)).toBe(beforeJson);
      }
    },
  );

  it.each(FSM_INVALID_STATE_CASES)(
    'invalid and guard-blocked transitions from $state never mutate deep-frozen RunSnapshot and are deterministic',
    ({ state, guardBlockedCases }) => {
      const allowed = new Set(allowedEventsFrom(state));
      const baseFrozen = deepFreeze(makeSnapshot({ state }));
      const baseBefore = JSON.stringify(baseFrozen);

      // Every disallowed event from this state must deterministically emit INVALID_TRANSITION
      for (const ev of CANONICAL_ALL_EVENTS) {
        if (allowed.has(ev.type)) continue;
        const frozenEv = deepFreeze(structuredClone(ev));
        const r1 = transitionRun(baseFrozen, frozenEv);
        const r2 = transitionRun(baseFrozen, frozenEv);
        expect(r1.ok).toBe(false);
        if (!r1.ok) expect(r1.code).toBe('INVALID_TRANSITION');
        expect(r2).toEqual(r1);
      }
      expect(JSON.stringify(baseFrozen)).toBe(baseBefore);

      // Guard-blocked cases on valid edges
      for (const { snapshot, event, expectedCode } of guardBlockedCases) {
        const frozenSnap = deepFreeze(structuredClone(snapshot));
        const frozenEv = deepFreeze(structuredClone(event));
        const beforeJson = JSON.stringify(frozenSnap);

        const r1 = transitionRun(frozenSnap, frozenEv);
        const r2 = transitionRun(frozenSnap, frozenEv);
        expect(r1.ok).toBe(false);
        if (!r1.ok) expect(r1.code).toBe(expectedCode);
        expect(r2).toEqual(r1);
        expect(JSON.stringify(frozenSnap)).toBe(beforeJson);
      }
    },
  );

  it('deterministically evaluates the full 5x14 state-event Cartesian table on deep-frozen snapshots', () => {
    let evaluated = 0;
    for (const state of RUN_STATES) {
      const frozenSnap = deepFreeze(makeSnapshot({ state }));
      const before = JSON.stringify(frozenSnap);
      for (const event of CANONICAL_ALL_EVENTS) {
        const frozenEv = deepFreeze(structuredClone(event));
        const a = transitionRun(frozenSnap, frozenEv);
        const b = transitionRun(frozenSnap, frozenEv);
        const c = transitionRun(frozenSnap, frozenEv);
        expect(b).toEqual(a);
        expect(c).toEqual(a);
        evaluated += 1;
      }
      expect(JSON.stringify(frozenSnap)).toBe(before);
    }
    expect(evaluated).toBe(RUN_STATES.length * CANONICAL_ALL_EVENTS.length);
  });

  it('keeps FSM_EDGES exact (14 edges covering all 5 RUN_STATES) and consistent with allowedEventsFrom', () => {
    expect(FSM_EDGES).toHaveLength(14);
    for (const state of RUN_STATES) {
      const expected = FSM_EDGES.filter((e) => e.from === state).map((e) => e.event);
      expect(allowedEventsFrom(state)).toEqual(expected);
      expect(expected.length).toBeGreaterThan(0);
    }
  });
});

// =============================================================================
// Matrix 5 — Multi-Generation SQLite Amendment Chain (rev=1->2->3->4)
// =============================================================================

const openStores: SqliteStateStore[] = [];
const tempDirs: string[] = [];

function openTempStore(): { readonly store: SqliteStateStore; readonly dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-comb-inv-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'state.db');
  let tick = 1_700_000_000_000;
  const store = SqliteStateStore.open({
    dbPath,
    now: () => {
      tick += 100;
      return tick;
    },
  });
  openStores.push(store);
  return { store, dbPath };
}

function queryDepIndexRows(dbPath: string): readonly { readonly source_id: string; readonly repo_path: string }[] {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return ro
      .prepare("SELECT source_id, repo_path FROM dep_index WHERE source_kind='oracle' ORDER BY source_id, repo_path")
      .all() as { readonly source_id: string; readonly repo_path: string }[];
  } finally {
    ro.close();
  }
}

function seedRev1Run(store: SqliteStateStore, runId = 'run-amend-chain'): void {
  store.createRun({
    runId,
    workspaceRoot: '/tmp/berry-comb-ws',
    ownerSessionId: 'sess-1',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 3,
    originalObjective: 'Rev 1: Ship XML + CSV + JSON exporters',
    baseCommitSha: '0'.repeat(40),
  });
  store.runInShortTx((tx) => {
    tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'IDLE', to: 'SCOPING', rev: 1 }));
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'XML export', revisionIntroduced: 1 },
    { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'CSV export', revisionIntroduced: 1 },
    { reqId: 'REQ-3', kind: 'REQ', status: 'active', statement: 'JSON core export', revisionIntroduced: 1 },
  ]);
  store.upsertUnits(runId, [
    {
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'XML unit',
      reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/xml.ts'], retryRung: 0, status: 'done', commitSha: '111',
    },
    {
      unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'CSV unit',
      reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/csv.ts'], retryRung: 0, status: 'done', commitSha: '222',
    },
    {
      unitId: 'U-3', parentId: null, kind: 'task', seq: 3, wave: 1, isSketch: false, title: 'JSON unit',
      reqIds: ['REQ-3'], dependsOn: [], allowedWriteGlobs: ['src/json.ts'], retryRung: 0, status: 'done', commitSha: '333',
    },
  ]);
  store.upsertOracles(runId, [
    { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'xml'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    { oracleId: 'O-12', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'xml-csv'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    { oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest', 'csv'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    { oracleId: 'O-3', reqIds: ['REQ-3'], kind: 'unit', argv: ['vitest', 'json'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
  ]);
  store.replaceOracleDepIndex(runId, 'O-1', [
    { repoPath: 'src/xml.ts', fileSha256: 'sha-xml' },
    { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
  ]);
  store.replaceOracleDepIndex(runId, 'O-12', [
    { repoPath: 'src/bridge.ts', fileSha256: 'sha-bridge' },
    { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
  ]);
  store.replaceOracleDepIndex(runId, 'O-2', [
    { repoPath: 'src/csv.ts', fileSha256: 'sha-csv' },
    { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
  ]);
  store.replaceOracleDepIndex(runId, 'O-3', [
    { repoPath: 'src/json.ts', fileSha256: 'sha-json' },
    { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
  ]);
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Matrix 5 — Multi-Generation SQLite Amendment Chain (rev=1->2->3->4) & Cross-Generation dep_index Cleanup', () => {
  it('runs 3 consecutive reconcileAmendment cycles (rev=1->2->3->4), purges retired dep_index rows, preserves active ripple, keeps sentinel green and hash chain valid', () => {
    const { store, dbPath } = openTempStore();
    const runId = 'run-amend-chain';
    seedRev1Run(store, runId);

    // Generation 1 -> 2: supersede REQ-1; O-1 retires, O-12 stays alive because REQ-2 is still active
    const rev2 = store.reconcileAmendment({
      runId,
      newObjective: 'Rev 2: Drop XML, add YAML alongside CSV + JSON',
      supersededReqIds: ['REQ-1'],
      addedReqs: [{ reqId: 'AMD-2', kind: 'AMD', statement: 'YAML export', forbiddenGlobs: ['legacy-xml/**'] }],
      impactedUnitIds: ['U-1'],
    });
    expect(rev2).toEqual({
      objectiveRevision: 2,
      retiredReqIds: ['REQ-1'],
      retiredUnitIds: ['U-1'],
      retiredOracleIds: ['O-1'],
      deletedDepIndexCount: 2,
    });
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Attach rev=2 unit + oracle
    store.upsertUnits(runId, [
      {
        unitId: 'U-amd2', parentId: null, kind: 'task', seq: 4, wave: 2, isSketch: false, title: 'YAML unit',
        reqIds: ['AMD-2'], dependsOn: [], allowedWriteGlobs: ['src/yaml.ts'], retryRung: 0, status: 'done', commitSha: '444', revisionBound: 2,
      },
    ]);
    store.upsertOracles(runId, [
      { oracleId: 'O-amd2', reqIds: ['AMD-2'], kind: 'unit', argv: ['vitest', 'yaml'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.replaceOracleDepIndex(runId, 'O-amd2', [
      { repoPath: 'src/yaml.ts', fileSha256: 'sha-yaml' },
      { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
    ]);

    // Generation 2 -> 3: supersede REQ-2; cross-generation shared oracle O-12 AND O-2 both retire now!
    const rev3 = store.reconcileAmendment({
      runId,
      newObjective: 'Rev 3: Drop CSV, add TOML alongside YAML + JSON',
      supersededReqIds: ['REQ-2'],
      addedReqs: [{ reqId: 'AMD-3', kind: 'AMD', statement: 'TOML export' }],
      impactedUnitIds: ['U-2'],
    });
    expect(rev3).toEqual({
      objectiveRevision: 3,
      retiredReqIds: ['REQ-2'],
      retiredUnitIds: ['U-2'],
      retiredOracleIds: ['O-12', 'O-2'],
      deletedDepIndexCount: 4,
    });
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Attach rev=3 unit + oracle
    store.upsertUnits(runId, [
      {
        unitId: 'U-amd3', parentId: null, kind: 'task', seq: 5, wave: 3, isSketch: false, title: 'TOML unit',
        reqIds: ['AMD-3'], dependsOn: [], allowedWriteGlobs: ['src/toml.ts'], retryRung: 0, status: 'done', commitSha: '555', revisionBound: 3,
      },
    ]);
    store.upsertOracles(runId, [
      { oracleId: 'O-amd3', reqIds: ['AMD-3'], kind: 'unit', argv: ['vitest', 'toml'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.replaceOracleDepIndex(runId, 'O-amd3', [
      { repoPath: 'src/toml.ts', fileSha256: 'sha-toml' },
      { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
    ]);

    // Generation 3 -> 4: supersede earlier amendment AMD-2; O-amd2 retires cleanly
    const rev4 = store.reconcileAmendment({
      runId,
      newObjective: 'Rev 4: Replace YAML with CBOR alongside TOML + JSON',
      supersededReqIds: ['AMD-2'],
      addedReqs: [{ reqId: 'AMD-4', kind: 'AMD', statement: 'CBOR export' }],
      impactedUnitIds: ['U-amd2'],
    });
    expect(rev4).toEqual({
      objectiveRevision: 4,
      retiredReqIds: ['AMD-2'],
      retiredUnitIds: ['U-amd2'],
      retiredOracleIds: ['O-amd2'],
      deletedDepIndexCount: 2,
    });

    // Attach rev=4 unit + oracle
    store.upsertUnits(runId, [
      {
        unitId: 'U-amd4', parentId: null, kind: 'task', seq: 6, wave: 4, isSketch: false, title: 'CBOR unit',
        reqIds: ['AMD-4'], dependsOn: [], allowedWriteGlobs: ['src/cbor.ts'], retryRung: 0, status: 'done', commitSha: '666', revisionBound: 4,
      },
    ]);
    store.upsertOracles(runId, [
      { oracleId: 'O-amd4', reqIds: ['AMD-4'], kind: 'unit', argv: ['vitest', 'cbor'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.replaceOracleDepIndex(runId, 'O-amd4', [
      { repoPath: 'src/cbor.ts', fileSha256: 'sha-cbor' },
      { repoPath: 'src/shared.ts', fileSha256: 'sha-shared' },
    ]);

    // Verify run metadata at objectiveRevision === 4
    const finalRun = store.runInShortTx((tx) => tx.getRun(runId));
    expect(finalRun?.objectiveRevision).toBe(4);
    expect(finalRun?.currentObjective).toBe('Rev 4: Replace YAML with CBOR alongside TOML + JSON');

    // Direct SQLite read-only inspection: 0 residual dep_index rows for ALL retired oracles
    const depRows = queryDepIndexRows(dbPath);
    const retiredIds = new Set(['O-1', 'O-12', 'O-2', 'O-amd2']);
    expect(depRows.filter((row) => retiredIds.has(row.source_id))).toHaveLength(0);
    expect(depRows).toEqual([
      { source_id: 'O-3', repo_path: 'src/json.ts' },
      { source_id: 'O-3', repo_path: 'src/shared.ts' },
      { source_id: 'O-amd3', repo_path: 'src/shared.ts' },
      { source_id: 'O-amd3', repo_path: 'src/toml.ts' },
      { source_id: 'O-amd4', repo_path: 'src/cbor.ts' },
      { source_id: 'O-amd4', repo_path: 'src/shared.ts' },
    ]);

    // Retired paths cause 0 ghost ripples
    expect(store.invalidateOraclesByPaths(runId, ['src/xml.ts', 'src/bridge.ts', 'src/csv.ts', 'src/yaml.ts'])).toEqual([]);

    // Active shared path ripples ONLY active oracles to stale_by_ripple
    const rippled = store.invalidateOraclesByPaths(runId, ['src/shared.ts']);
    expect(rippled).toEqual(['O-3', 'O-amd3', 'O-amd4']);

    const oracles = store.runInShortTx((tx) => tx.listOracles(runId));
    for (const activeId of ['O-3', 'O-amd3', 'O-amd4']) {
      expect(oracles.find((o) => o.oracleId === activeId)).toMatchObject({
        proofStatus: 'stale_by_ripple',
        dirtyEpoch: 2,
      });
    }
    for (const retiredId of retiredIds) {
      expect(oracles.find((o) => o.oracleId === retiredId)).toMatchObject({
        proofStatus: 'retired',
        dirtyEpoch: 0,
      });
    }

    // RAM integrity sentinel remains green
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Immutable event hash chain verifies cleanly across all 4 generations
    const events = store.listEvents(runId);
    expect(events.map((e) => e.kind)).toEqual(['transition', 'amendment', 'amendment', 'amendment']);
    expect(events.slice(1).map((e) => (JSON.parse(e.payloadJson) as { objectiveRevision: number }).objectiveRevision)).toEqual([2, 3, 4]);
    expect(verifyEventHashChain(events)).toEqual({ ok: true, headHash: events[events.length - 1]!.eventHash });
  });

  it('resets remediationRounds on every amendment and ignores already-superseded IDs without double-retiring', () => {
    const { store } = openTempStore();
    const runId = 'run-amend-idempotent';
    seedRev1Run(store, runId);

    for (let gen = 2; gen <= 4; gen += 1) {
      store.updateRunFields(runId, { remediationRounds: 2 });
      const res = store.reconcileAmendment({
        runId,
        newObjective: `Gen ${gen} objective`,
        supersededReqIds: ['REQ-1'],
        addedReqs: [{ reqId: `AMD-${gen}`, kind: 'AMD', statement: `Added at gen ${gen}` }],
        impactedUnitIds: ['U-1'],
      });
      expect(res.objectiveRevision).toBe(gen);
      if (gen === 2) {
        expect(res.retiredReqIds).toEqual(['REQ-1']);
        expect(res.retiredUnitIds).toEqual(['U-1']);
        expect(res.retiredOracleIds).toEqual(['O-1']);
        expect(res.deletedDepIndexCount).toBe(2);
      } else {
        expect(res.retiredReqIds).toEqual([]);
        expect(res.retiredUnitIds).toEqual([]);
        expect(res.retiredOracleIds).toEqual([]);
        expect(res.deletedDepIndexCount).toBe(0);
      }
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.remediationRounds).toBe(0);
    }

    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    const events = store.listEvents(runId);
    expect(verifyEventHashChain(events)).toEqual({ ok: true, headHash: events[events.length - 1]!.eventHash });
  });

  it('supports selective ripple -> re-prove -> later-generation retirement without leaving dep_index ghosts', () => {
    const { store, dbPath } = openTempStore();
    const runId = 'run-amend-ripple-reprove';
    seedRev1Run(store, runId);

    // Rev 1 -> 2: add AMD-2 + O-amd2
    store.reconcileAmendment({
      runId,
      newObjective: 'Rev 2',
      supersededReqIds: ['REQ-1'],
      addedReqs: [{ reqId: 'AMD-2', kind: 'AMD', statement: 'New path' }],
      impactedUnitIds: ['U-1'],
    });
    store.upsertOracles(runId, [
      { oracleId: 'O-amd2', reqIds: ['AMD-2'], kind: 'unit', argv: ['vitest', 'amd2'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.replaceOracleDepIndex(runId, 'O-amd2', [{ repoPath: 'src/amd2.ts', fileSha256: 'sha-amd2' }]);

    // Selective ripple on src/json.ts affects only O-3 (leaves O-amd2 proven)
    expect(store.invalidateOraclesByPaths(runId, ['src/json.ts'])).toEqual(['O-3']);
    const afterRipple = store.runInShortTx((tx) => tx.listOracles(runId));
    expect(afterRipple.find((o) => o.oracleId === 'O-3')?.proofStatus).toBe('stale_by_ripple');
    expect(afterRipple.find((o) => o.oracleId === 'O-amd2')?.proofStatus).toBe('proven');

    // Re-prove O-3 at epoch 1
    store.upsertOracles(runId, [
      { oracleId: 'O-3', reqIds: ['REQ-3'], kind: 'unit', argv: ['vitest', 'json'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 },
    ]);

    // Rev 2 -> 3 -> 4: retire REQ-2, then retire REQ-3
    store.reconcileAmendment({ runId, newObjective: 'Rev 3', supersededReqIds: ['REQ-2'], addedReqs: [], impactedUnitIds: ['U-2'] });
    const rev4 = store.reconcileAmendment({ runId, newObjective: 'Rev 4', supersededReqIds: ['REQ-3'], addedReqs: [], impactedUnitIds: ['U-3'] });
    expect(rev4.objectiveRevision).toBe(4);
    expect(rev4.retiredOracleIds).toEqual(['O-3']);
    expect(rev4.deletedDepIndexCount).toBe(2);

    // Only O-amd2 remains in dep_index
    expect(queryDepIndexRows(dbPath)).toEqual([{ source_id: 'O-amd2', repo_path: 'src/amd2.ts' }]);
    expect(store.invalidateOraclesByPaths(runId, ['src/amd2.ts'])).toEqual(['O-amd2']);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    const events = store.listEvents(runId);
    expect(verifyEventHashChain(events)).toEqual({ ok: true, headHash: events[events.length - 1]!.eventHash });
  });

  it('detects single-byte payload tampering at any generation in the multi-generation event hash chain', () => {
    const { store } = openTempStore();
    const runId = 'run-amend-tamper';
    seedRev1Run(store, runId);

    store.reconcileAmendment({ runId, newObjective: 'Rev 2', supersededReqIds: ['REQ-1'], addedReqs: [], impactedUnitIds: ['U-1'] });
    store.reconcileAmendment({ runId, newObjective: 'Rev 3', supersededReqIds: ['REQ-2'], addedReqs: [], impactedUnitIds: ['U-2'] });
    store.reconcileAmendment({ runId, newObjective: 'Rev 4', supersededReqIds: ['REQ-3'], addedReqs: [], impactedUnitIds: ['U-3'] });

    const events = store.listEvents(runId);
    expect(events).toHaveLength(4);
    expect(verifyEventHashChain(events).ok).toBe(true);

    for (let idx = 0; idx < events.length; idx += 1) {
      const tampered = events.map((ev, i) => (i === idx ? { ...ev, payloadJson: `${ev.payloadJson} ` } : ev));
      const check = verifyEventHashChain(tampered);
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.brokenAtIndex).toBe(idx);
      }
    }
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });
});
