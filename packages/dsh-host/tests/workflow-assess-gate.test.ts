import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssessmentAuditReport, OracleRecord, RequirementRecord } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isHostAttestedWorkflowId,
  runHostAssessmentWorkflow,
  runHostPreflightWorkflow,
  verifyAttestationEnvelope,
  verifyEvidenceRefsOnDisk,
} from '../src/bridges/workflow-assess-gate.js';
import {
  ASSESSMENT_WORKFLOW_META,
  ASSESSMENT_WORKFLOW_SCRIPT,
  PREFLIGHT_WORKFLOW_META,
  PREFLIGHT_WORKFLOW_SCRIPT,
  projectAssessmentRolePayloads,
  type AssessCheckpoint,
} from '../src/bridges/workflow-templates.js';
import { attachSessionEventMeter, READ_ONLY_AUDIT_TOOLS } from '../src/capabilities.js';
import type {
  DshAgent,
  DshContext,
  DshSessionEvent,
  DshSubagentsService,
  DshWorkflowEngine,
} from '../src/dsh-types.js';
import { BerrycodeRuntimeState } from '../src/service.js';

const trackedStates: BerrycodeRuntimeState[] = [];
const tempDirs: string[] = [];

function createState(): BerrycodeRuntimeState {
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  trackedStates.push(state);
  return state;
}

function createTempRepo(files: Record<string, string> = { 'src/real.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n' }): string {
  const dir = mkdtempSync(join(tmpdir(), 'berrycode-wf-gate-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

interface MockHost {
  readonly ctx: DshContext;
  readonly emitSessionEvent: (ev: DshSessionEvent) => void;
  readonly emitPairSessionEvent: (session: { readonly id: string }, ev: DshSessionEvent) => void;
  readonly emitAgentCreated: (child: DshAgent) => void;
}

function createMockHost(opts: {
  readonly workflowEngine?: DshWorkflowEngine;
  readonly presetWorkflowEngine?: DshWorkflowEngine;
  readonly subagents?: DshSubagentsService;
} = {}): MockHost {
  const sessionListeners: Array<(...args: unknown[]) => void> = [];
  const agentListeners: Array<(child: DshAgent) => void> = [];
  const services = new Map<string, unknown>();
  if (opts.workflowEngine) services.set('workflowEngine', opts.workflowEngine);
  if (opts.subagents) services.set('subagents', opts.subagents);
  if (opts.presetWorkflowEngine) {
    services.set('agentPresets', {
      serviceFor: (_agent: DshAgent | undefined, name: string) =>
        name === 'workflowEngine' ? opts.presetWorkflowEngine : undefined,
    });
  }

  const ctx = {
    get: (name: string) => services.get(name),
    on: (event: string, listener: (...args: never[]) => unknown) => {
      if (event === 'session/event') {
        const fn = listener as unknown as (...args: unknown[]) => void;
        sessionListeners.push(fn);
        return () => { const i = sessionListeners.indexOf(fn); if (i >= 0) sessionListeners.splice(i, 1); };
      }
      if (event === 'agent/created') {
        const fn = listener as unknown as (child: DshAgent) => void;
        agentListeners.push(fn);
        return () => { const i = agentListeners.indexOf(fn); if (i >= 0) agentListeners.splice(i, 1); };
      }
      return undefined;
    },
  } as unknown as DshContext;

  return {
    ctx,
    emitSessionEvent: (ev) => { for (const fn of [...sessionListeners]) fn(ev); },
    emitPairSessionEvent: (session, ev) => { for (const fn of [...sessionListeners]) fn(session, ev); },
    emitAgentCreated: (child) => { for (const fn of [...agentListeners]) fn(child); },
  };
}

function seedRun(state: BerrycodeRuntimeState, repoRoot: string, opts: {
  readonly runId?: string;
  readonly runState?: 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
  readonly unitsDoneSinceAssess?: number;
  readonly remediationRounds?: number;
  readonly oracleStatus?: OracleRecord['proofStatus'];
  readonly oracleDirtyEpoch?: number;
  readonly oracleProvenEpoch?: number | null;
  readonly hasPendingSketch?: boolean;
} = {}): { store: SqliteStateStore; runId: string; reqs: RequirementRecord[]; oracles: OracleRecord[] } {
  const runId = opts.runId ?? 'run-ultracode-1';
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(repoRoot, store);
  state.latchSessionRun('sess-root', runId, repoRoot, 3);
  store.createRun({
    runId,
    workspaceRoot: repoRoot,
    ownerSessionId: 'sess-root',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 3,
    state: opts.runState ?? 'VERIFYING',
    originalObjective: 'Ship UltraCode workflow assessment gate',
    baseCommitSha: '0000000000000000',
  });
  store.updateRunFields(runId, {
    ultracodeClarified: true,
    workspaceTreeEpoch: 2,
    unitsDoneSinceAssess: opts.unitsDoneSinceAssess ?? 0,
    remediationRounds: opts.remediationRounds ?? 0,
  });
  const reqs: RequirementRecord[] = [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Implement core gate', revisionIntroduced: 1 },
  ];
  const oracles: OracleRecord[] = [
    {
      oracleId: 'ORC-1',
      reqIds: ['REQ-1'],
      kind: 'unit',
      argv: ['vitest', 'run'],
      proofStatus: opts.oracleStatus ?? 'proven',
      dirtyEpoch: opts.oracleDirtyEpoch ?? 2,
      provenEpoch: opts.oracleProvenEpoch === undefined ? 2 : opts.oracleProvenEpoch,
      lastExitCode: 0,
    },
  ];
  store.upsertRequirements(runId, reqs);
  store.upsertUnits(runId, [
    {
      unitId: 'U-1',
      parentId: null,
      kind: 'task',
      seq: 1,
      wave: 1,
      isSketch: false,
      title: 'Implement gate',
      reqIds: ['REQ-1'],
      dependsOn: [],
      allowedWriteGlobs: ['src/**'],
      retryRung: 0,
      status: 'done',
      commitSha: 'abc123',
    },
    ...(opts.hasPendingSketch ? [{
      unitId: 'S-2',
      parentId: null,
      kind: 'slice' as const,
      seq: 2,
      wave: 2,
      isSketch: true,
      title: 'Next sketch slice',
      reqIds: ['REQ-1'],
      dependsOn: ['U-1'],
      allowedWriteGlobs: ['src/**'],
      retryRung: 0,
      status: 'sketch' as const,
      commitSha: null,
    }] : []),
  ]);
  store.upsertOracles(runId, oracles);
  return { store, runId, reqs, oracles };
}

function makeCleanReport(evidenceRef = 'src/real.ts:3'): AssessmentAuditReport {
  return {
    verdict: 'READY_FOR_100PCT_CLOSEOUT',
    requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef, evidenceSymbol: 'export const c = 3', gap: '' }],
    evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
    planMandatedDefects: [],
    remediationTasks: [],
  };
}

afterEach(() => {
  while (trackedStates.length > 0) trackedStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('workflow templates', () => {
  it('deduplicates identical preflight reports but retains distinct reports with a shared clipped prefix', async () => {
    const shared = 'COMMON_REPORT_' + 'x'.repeat(800);
    const distinct = shared + 'distinct-suffix';
    const inputs = new Map<string, string>([
      ['codebase-mapper', shared], ['requirement-decomposer', shared], ['ambiguity-triager', distinct],
    ]);
    const prompts = new Map<string, string>();
    const run = new Function('args', 'phase', 'parallel', 'agent', 'return (async () => {\n' + PREFLIGHT_WORKFLOW_SCRIPT + '\n})();');
    await run(
      { workspaceRoot: '/fixture', objective: 'Confirm readiness' }, () => {},
      (jobs: Array<() => Promise<unknown>>) => Promise.all(jobs.map((job) => job())),
      async (prompt: string, opts: { label: string }) => {
        prompts.set(opts.label, prompt);
        return inputs.get(opts.label);
      },
    );
    const synthesis = prompts.get('preflight-synthesizer')!;
    expect(synthesis).toContain('[codebase] [decomposed]\nCOMMON_REPORT_');
    expect(synthesis).toContain('[triaged]\nCOMMON_REPORT_');
    expect(synthesis.match(/COMMON_REPORT_/g)).toHaveLength(2);
    expect(synthesis).not.toContain('distinct-suffix');
  });
  it('defines syntactically valid host-authoritative preflight & assessment scripts with exact schemas', () => {
    expect(PREFLIGHT_WORKFLOW_META.name).toBe('ultracode-preflight-discovery');
    expect(ASSESSMENT_WORKFLOW_META.name).toBe('ultracode-progress-assessment');

    // Both scripts must compile cleanly as async workflow bodies
    expect(() => new Function('args', 'phase', 'parallel', 'agent', `return (async () => {\n${PREFLIGHT_WORKFLOW_SCRIPT}\n})();`)).not.toThrow();
    expect(() => new Function('args', 'phase', 'parallel', 'agent', `return (async () => {\n${ASSESSMENT_WORKFLOW_SCRIPT}\n})();`)).not.toThrow();

    for (const token of ['codebase-mapper', 'requirement-decomposer', 'ambiguity-triager', 'codebaseSummary', 'candidateRequirements', 'autoResolvedDecisions', 'blockingQuestions', 'multi_select']) {
      expect(PREFLIGHT_WORKFLOW_SCRIPT).toContain(token);
    }
    for (const token of ['requirement-100pct-auditor', 'evidence-architecture-examiner', 'checkpoint', 'evaluatedTreeEpoch', 'completionPct', 'verdict', 'requirementAudit', 'evidenceAudit', 'architectureHealth', 'planMandatedDefects', 'remediationTasks']) {
      expect(ASSESSMENT_WORKFLOW_SCRIPT).toContain(token);
    }
  });

  it('W57-AUD-03: ASSESSMENT_WORKFLOW_SCRIPT passes literal ^[^:]+:\\d+$ in requirement-100pct-auditor prompt at runtime', async () => {
    const prompts = new Map<string, string>();
    const run = new Function('args', 'phase', 'parallel', 'agent', `return (async () => {\n${ASSESSMENT_WORKFLOW_SCRIPT}\n})();`);
    await run(
      { checkpoint: 'final_100pct', workspaceTreeEpoch: 1, requirements: [], oracles: [], units: [] },
      () => {},
      async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((fn) => fn())),
      async (prompt: string, opts: { label?: string }) => {
        prompts.set(opts.label ?? '', prompt);
        return null;
      },
    );
    const reqPrompt = prompts.get('requirement-100pct-auditor') ?? '';
    expect(reqPrompt).toContain('^[^:]+:\\d+$');
    expect(reqPrompt).not.toContain('^[^:]+:d+$');
  });

  it('V2-R11: each auditor receives only its projected fields; host fallback mirror matches the script payload', async () => {
    const args = {
      runId: 'run-x', workspaceRoot: '/abs/secret-root', checkpoint: 'final_100pct', workspaceTreeEpoch: 7, remediationRound: 0,
      requirements: [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Do A', revisionIntroduced: 1, forbiddenGlobs: [] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 7, lastExitCode: 0 }],
      units: [{ unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'T-TITLE', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'done', commitSha: null }],
      priorRulings: [{ noteId: 'rule-1' }],
      baseDiffStat: '1 file changed\nsrc/a.ts',
    };
    const prompts = new Map<string, string>();
    const run = new Function('args', 'phase', 'parallel', 'agent', `return (async () => {\n${ASSESSMENT_WORKFLOW_SCRIPT}\n})();`);
    await run(args, () => {}, async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((fn) => fn())),
      async (prompt: string, opts: { label?: string }) => { prompts.set(opts.label ?? '', prompt); return null; });
    const body = (label: string): unknown => {
      const m = /<<<UNTRUSTED:assessment-plan:\w+>>>\n([\s\S]*)\n<<<END_UNTRUSTED/.exec(prompts.get(label) ?? '');
      return JSON.parse(m?.[1] ?? 'null');
    };
    const mirror = projectAssessmentRolePayloads(args);
    expect(body('requirement-100pct-auditor')).toEqual(mirror.req);
    expect(body('evidence-architecture-examiner')).toEqual(mirror.ev);
    expect(mirror.req).toEqual({ checkpoint: 'final_100pct', requirements: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Do A', files: ['src/a.ts'] }] });
    expect(mirror.ev).toMatchObject({ epoch: 7, remediationRound: 0, baseDiffStat: '1 file changed\nsrc/a.ts' });
    for (const p of prompts.values()) {
      for (const dropped of ['run-x', '/abs/secret-root', 'rule-1', 'T-TITLE', 'revisionIntroduced', 'retryRung']) expect(p).not.toContain(dropped);
    }
    expect(projectAssessmentRolePayloads({ ...args, remediationRound: 1 }).ev.units).toEqual([
      { unitId: 'u-1', status: 'done', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
    ]);
  });
});

describe('host-direct workflowEngine invocation & generic workflow isolation', () => {
  it.each([1, 9])('invokes the built-in script and records every preflight candidate (%i)', async (questionCount) => {
    const state = createState();
    const repo = createTempRepo();
    const { runId } = seedRun(state, repo, { runState: 'SCOPING' });
    let emit!: (ev: DshSessionEvent) => void;
    const startSpy = vi.fn(async () => {
      for (let i = 1; i <= 3; i += 1) {
        emit({ type: 'tool/executed', agentId: `pf-reader-${i}`, toolName: 'read', payload: { callId: `pf-read-${i}` } });
      }
      return {
        id: 'wf-preflight-host-1',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Mapped packages/dsh-host',
          candidateRequirements: [{ id: 'REQ-1', kind: 'REQ', statement: 'Ship gate', source: 'objective' }],
          autoResolvedDecisions: [{ topic: 'Storage', decision: 'SQLite', evidence: 'sqlite-store.ts:1' }],
          blockingQuestions: Array.from({ length: questionCount }, (_, index) => ({
            id: `Q${index + 1}`,
            header: 'Rollout',
            question: `Enable strict mode for group ${index + 1}?`,
            multi_select: false,
            recommendedOptionId: 'A',
            options: [
              { id: 'A', label: 'Yes', description: 'Enable strict mode for this group' },
              { id: 'B', label: 'No', description: 'Keep the current policy' },
            ],
            ...(index > 0 ? { dependsOn: { questionId: 'Q1', optionId: 'A' } } : {}),
          })),
        }),
      };
    });
    const host = createMockHost({ presetWorkflowEngine: { start: startSpy } });
    emit = host.emitSessionEvent;
    const parentAgent: DshAgent = { id: 'lead-1', sessionId: 'sess-root', workspaceRoot: repo };

    const out = await runHostPreflightWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, agent: parentAgent });

    expect(out.ok).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
    const call = startSpy.mock.calls[0]?.[0];
    expect(call?.script).toBe(PREFLIGHT_WORKFLOW_SCRIPT);
    expect(call?.meta).toEqual(PREFLIGHT_WORKFLOW_META);
    expect(call?.parent).toBe(parentAgent);
    expect(state.preflightReceipts.get(runId)).toMatchObject({
      runId,
      workflowId: 'wf-preflight-host-1',
      blockingQuestionCount: questionCount,
    });
    expect(out.blockingQuestions).toHaveLength(questionCount);
    if (questionCount > 1) {
      expect(out.blockingQuestions?.at(-1)).toMatchObject({
        id: `Q${questionCount}`,
        dependsOn: { questionId: 'Q1', optionId: 'A' },
      });
    }
  });

  it('rejects preflight when agentsStarted < 3 without writing preflightReceipts', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { runId } = seedRun(state, repo, { runState: 'SCOPING' });
    const host = createMockHost({
      workflowEngine: { start: async () => ({ id: 'wf-pre-shell', agentsStarted: 2, result: Promise.resolve({ codebaseSummary: 'x', blockingQuestions: [] }) }) },
    });

    const out = await runHostPreflightWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
    expect(state.preflightReceipts.has(runId)).toBe(false);
  });

  it('passes built-in ASSESSMENT_WORKFLOW_SCRIPT, marks host workflowId attested, and isolates generic workflow IDs', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { unitsDoneSinceAssess: 5, remediationRounds: 1 });
    let emit!: (ev: DshSessionEvent) => void;
    const startSpy = vi.fn(async () => {
      emit({ type: 'tool/executed', agentId: 'auditor-1', toolName: 'read', payload: { callId: 'c1' } });
      emit({ type: 'tool/executed', agentId: 'auditor-2', toolName: 'grep', payload: { callId: 'c2' } });
      return { id: 'wf-assess-host-1', agentsStarted: 2, result: Promise.resolve(makeCleanReport('src/real.ts:3')) };
    });
    const host = createMockHost({ workflowEngine: { start: startSpy } });
    emit = host.emitSessionEvent;

    const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });

    expect(out.ok).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy.mock.calls[0]?.[0]?.script).toBe(ASSESSMENT_WORKFLOW_SCRIPT);
    expect(startSpy.mock.calls[0]?.[0]?.meta).toEqual(ASSESSMENT_WORKFLOW_META);
    expect(out.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(isHostAttestedWorkflowId(state, runId, 'wf-assess-host-1')).toBe(true);
    expect(isHostAttestedWorkflowId(state, runId, 'wf-model-generic-999')).toBe(false);
    expect(isHostAttestedWorkflowId(state, 'other-run', 'wf-assess-host-1')).toBe(false);

    const updatedRun = store.runInShortTx((tx) => tx.getRun(runId))!;
    expect(updatedRun.lastAssessVerdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(updatedRun.lastAssessWorkflowId).toBe('wf-assess-host-1');
    expect(updatedRun.lastAssessEpoch).toBe(2);
    expect(updatedRun.remediationRounds).toBe(0);
    expect(updatedRun.unitsDoneSinceAssess).toBe(0);
    expect(store.listEvents(runId).some((e) => e.kind === 'assessment')).toBe(true);
  });
});

describe('4-proof AttestationEnvelope (P1-P4)', () => {
  it('P1: rejects 0 or 1 subagent shell workflow AND read-only tool violations with SHELL_WORKFLOW_REJECTED without persisting verdict', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo);

    for (const agentsStarted of [0, 1]) {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'glob' });
            return { id: `wf-shell-${agentsStarted}`, agentsStarted, result: Promise.resolve(makeCleanReport()) };
          },
        },
      });
      emit = host.emitSessionEvent;
      const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
        expect(out.envelope?.p1AgentsOk).toBe(false);
      }
      expect(isHostAttestedWorkflowId(state, runId, `wf-shell-${agentsStarted}`)).toBe(false);
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.lastAssessVerdict).toBeNull();
    }

    // Read-only violation (child invokes write) also fails P1
    let emitViolation!: (ev: DshSessionEvent) => void;
    const hostV = createMockHost({
      workflowEngine: {
        start: async () => {
          emitViolation({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emitViolation({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          emitViolation({ type: 'tool/executed', agentId: 'a2', toolName: 'write' });
          return { id: 'wf-ro-violation', agentsStarted: 2, result: Promise.resolve(makeCleanReport()) };
        },
      },
    });
    emitViolation = hostV.emitSessionEvent;
    const outV = await runHostAssessmentWorkflow(hostV.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'manual' });
    expect(outV.ok).toBe(false);
    if (!outV.ok) {
      expect(outV.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
      expect(outV.envelope?.readOnlyViolations).toBeGreaterThan(0);
      expect(outV.envelope?.p1AgentsOk).toBe(false);
    }
  });

  it('P2: rejects 0 read-only tool calls (memory-only shell) with SHELL_WORKFLOW_REJECTED and never persists verdict', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo);
    const host = createMockHost({
      workflowEngine: {
        start: async () => ({ id: 'wf-mem-only', agentsStarted: 2, result: Promise.resolve(makeCleanReport()) }),
      },
    });

    const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
      expect(out.envelope?.p1AgentsOk).toBe(true);
      expect(out.envelope?.p2ToolEvidenceOk).toBe(false);
      expect(out.envelope?.readOnlyToolCalls).toBe(0);
    }
    expect(isHostAttestedWorkflowId(state, runId, 'wf-mem-only')).toBe(false);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.lastAssessVerdict).toBeNull();
  });

  it('P3: overrides empty requirementAudit: [] and stale oracle from READY_FOR_100PCT_CLOSEOUT to REMEDIATION_REQUIRED', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { runId, reqs, oracles } = seedRun(state, repo);

    // Direct verifyAttestationEnvelope check for empty requirementAudit: []
    const emptyAtt = verifyAttestationEnvelope({
      workflowId: 'wf-empty-audit',
      repoRoot: repo,
      minAgents: 2,
      agentsStarted: 2,
      readOnlyViolations: 0,
      readOnlyToolCalls: 2,
      activeReqs: reqs,
      oracles,
      report: { verdict: 'READY_FOR_100PCT_CLOSEOUT', requirementAudit: [] },
    });
    expect(emptyAtt.ok).toBe(true);
    expect(emptyAtt.verdict).toBe('REMEDIATION_REQUIRED');
    expect(emptyAtt.envelope.p3TruthOverridden).toBe(true);

    // End-to-end stale oracle check
    const staleState = createState();
    const { store: staleStore, runId: staleRunId } = seedRun(staleState, repo, {
      runId: 'run-stale-1',
      oracleStatus: 'proven',
      oracleDirtyEpoch: 5,
      oracleProvenEpoch: 2,
    });
    let emit!: (ev: DshSessionEvent) => void;
    const host = createMockHost({
      workflowEngine: {
        start: async () => {
          emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return { id: 'wf-stale-oracle', agentsStarted: 2, result: Promise.resolve(makeCleanReport()) };
        },
      },
    });
    emit = host.emitSessionEvent;

    const out = await runHostAssessmentWorkflow(host.ctx, { state: staleState }, { runId: staleRunId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.verdict).toBe('REMEDIATION_REQUIRED');
      expect(out.envelope.p3TruthOverridden).toBe(true);
      expect(out.remediationRounds).toBe(1);
    }
    expect(staleStore.runInShortTx((tx) => tx.getRun(staleRunId))?.lastAssessVerdict).toBe('REMEDIATION_REQUIRED');
  });

  it('P4: rejects hallucinated src/ghost.ts:999, out-of-range line numbers, invalid format, and escapes; accepts real file:line', async () => {
    const repo = createTempRepo({ 'src/real.ts': 'line1\nline2\nline3\n' });

    expect(verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/ghost.ts:999', gap: '' }]).ok).toBe(false);
    expect(verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/real.ts:99', gap: '' }]).ok).toBe(false);
    expect(verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/real.ts:0', gap: '' }]).ok).toBe(false);
    expect(verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: '', gap: '' }]).ok).toBe(false);
    expect(verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: '../outside.ts:1', gap: '' }]).ok).toBe(false);
    expect(verifyEvidenceRefsOnDisk(repo, [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/real.ts:3', evidenceSymbol: 'line3', gap: '' }]).ok).toBe(true);

    // End-to-end rejection on hallucinated path and out-of-range line
    const state = createState();
    const { store, runId } = seedRun(state, repo);
    for (const badRef of ['src/ghost.ts:999', 'src/real.ts:999']) {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return { id: `wf-p4-${badRef}`, agentsStarted: 2, result: Promise.resolve(makeCleanReport(badRef)) };
          },
        },
      });
      emit = host.emitSessionEvent;
      const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
        expect(out.envelope?.p4DiskEvidenceOk).toBe(false);
      }
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.lastAssessVerdict).toBeNull();
    }
  });
});

describe('tiered checkpoint routing (A1-A6)', () => {
  it('takes 0-Token <500ms deterministic fast-path for healthy A2/A3/A4 checkpoints', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { runId } = seedRun(state, repo, { unitsDoneSinceAssess: 4 });
    const startSpy = vi.fn();
    const host = createMockHost({ workflowEngine: { start: startSpy } });

    for (const checkpoint of ['periodic', 'amendment', 'recovery'] as const) {
      const t0 = performance.now();
      const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint });
      const elapsedMs = performance.now() - t0;
      expect(out.ok).toBe(true);
      expect(out.mode).toBe('deterministic_fast_path');
      expect(out.escalated).toBe(false);
      expect(out.verdict).toBe('CONTINUE');
      expect(elapsedMs).toBeLessThan(500);
    }
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('auto-escalates A2/A3/A4 to sync LLM workflow on stale_by_ripple, units_done_since_assess >= 12, affectedSlices >= 2, or recoveryDrift', async () => {
    const cases: Array<{
      readonly label: string;
      readonly checkpoint: AssessCheckpoint;
      readonly seedOpts: Parameters<typeof seedRun>[2];
      readonly inputExtra?: { readonly affectedSlices?: number; readonly recoveryDrift?: boolean };
    }> = [
      { label: 'stale_by_ripple', checkpoint: 'periodic', seedOpts: { oracleStatus: 'stale_by_ripple' } },
      { label: 'units >= 12', checkpoint: 'periodic', seedOpts: { unitsDoneSinceAssess: 12 } },
      { label: 'affectedSlices >= 2', checkpoint: 'amendment', seedOpts: {}, inputExtra: { affectedSlices: 2 } },
      { label: 'recoveryDrift', checkpoint: 'recovery', seedOpts: {}, inputExtra: { recoveryDrift: true } },
    ];

    for (const tc of cases) {
      const state = createState();
      const repo = createTempRepo();
      const { runId } = seedRun(state, repo, { runId: `run-${tc.label}`, ...tc.seedOpts });
      let emit!: (ev: DshSessionEvent) => void;
      const startSpy = vi.fn(async () => {
        emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
        emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
        return { id: `wf-esc-${tc.label}`, agentsStarted: 2, result: Promise.resolve(makeCleanReport()) };
      });
      const host = createMockHost({ workflowEngine: { start: startSpy } });
      emit = host.emitSessionEvent;

      const out = await runHostAssessmentWorkflow(host.ctx, { state }, {
        runId,
        workspaceRoot: repo,
        checkpoint: tc.checkpoint,
        ...tc.inputExtra,
      });
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(out.ok).toBe(true);
      expect(out.mode).toBe('workflow');
      expect(out.escalated).toBe(true);
    }
  });

  it('always runs sync LLM workflow for A1 (slice_closeout), A5 (manual), and A6 (final_100pct)', async () => {
    for (const checkpoint of ['slice_closeout', 'manual', 'final_100pct'] as const) {
      const state = createState();
      const repo = createTempRepo();
      const { runId } = seedRun(state, repo, { runId: `run-${checkpoint}` });
      let emit!: (ev: DshSessionEvent) => void;
      const startSpy = vi.fn(async () => {
        emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
        emit({ type: 'tool/executed', agentId: 'a2', toolName: 'glob' });
        return { id: `wf-${checkpoint}`, agentsStarted: 2, result: Promise.resolve(makeCleanReport()) };
      });
      const host = createMockHost({ workflowEngine: { start: startSpy } });
      emit = host.emitSessionEvent;

      const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint });
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(out.ok).toBe(true);
      expect(out.mode).toBe('workflow');
    }
  });
});

describe('subagents fallback when workflowEngine is absent', () => {
  it('launches 2 concurrent read-only ctx.subagents.startActivation and runs identical P1-P4 proofs', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { runId } = seedRun(state, repo);
    let emit!: (ev: DshSessionEvent) => void;
    let activeNow = 0;
    let maxConcurrent = 0;
    const activationSpy = vi.fn(async (opts: { readonly name?: string; readonly readOnly?: boolean; readonly maxDepth?: number }) => {
      activeNow += 1;
      maxConcurrent = Math.max(maxConcurrent, activeNow);
      await new Promise((r) => setTimeout(r, 10));
      emit({ type: 'tool/executed', agentId: `sub-${opts.name}`, toolName: 'read' });
      activeNow -= 1;
      if (opts.name === 'requirement-100pct-auditor') {
        return { agentId: `sub-${opts.name}`, result: { verdict: 'READY_FOR_100PCT_CLOSEOUT', requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/real.ts:2', evidenceSymbol: 'export const b = 2', gap: '' }] } };
      }
      return { agentId: `sub-${opts.name}`, result: { evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] }, planMandatedDefects: [], remediationTasks: [] } };
    });
    const host = createMockHost({ subagents: { startActivation: activationSpy } });
    emit = host.emitSessionEvent;
    const meter = attachSessionEventMeter(host.ctx, { resolveRunId: () => runId });

    const out = await runHostAssessmentWorkflow(host.ctx, { state, meter }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    meter.dispose();

    expect(out.ok).toBe(true);
    expect(out.mode).toBe('subagent_fallback');
    expect(out.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(activationSpy).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(2);
    for (const call of activationSpy.mock.calls) {
      expect(call[0]?.readOnly).toBe(true);
      expect(call[0]?.maxDepth).toBe(0);
    }
    expect(isHostAttestedWorkflowId(state, runId, out.workflowId)).toBe(true);
  });

  it('rejects subagent fallback via P2/P4 when no read-only tools are called or file:line is hallucinated, and forbids self-check when both engines absent', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { runId } = seedRun(state, repo);

    // Fallback with 0 tool calls -> P2 fails
    const noToolHost = createMockHost({
      subagents: {
        startActivation: async () => makeCleanReport('src/real.ts:2'),
      },
    });
    const p2Fail = await runHostAssessmentWorkflow(noToolHost.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(p2Fail.ok).toBe(false);
    if (!p2Fail.ok) expect(p2Fail.errorCode).toBe('SHELL_WORKFLOW_REJECTED');

    // Fallback with hallucinated path -> P4 fails
    let emit!: (ev: DshSessionEvent) => void;
    const p4Host = createMockHost({
      subagents: {
        startActivation: async (opts) => {
          emit({ type: 'tool/executed', agentId: `sub-${opts.name}`, toolName: 'read' });
          return makeCleanReport('src/ghost.ts:999');
        },
      },
    });
    emit = p4Host.emitSessionEvent;
    const p4Fail = await runHostAssessmentWorkflow(p4Host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(p4Fail.ok).toBe(false);
    if (!p4Fail.ok) {
      expect(p4Fail.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
      expect(p4Fail.envelope?.p4DiskEvidenceOk).toBe(false);
    }

    // Both workflowEngine and subagents absent -> NEVER self-checks
    const emptyHost = createMockHost();
    const noEngine = await runHostAssessmentWorkflow(emptyHost.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(noEngine.ok).toBe(false);
    if (!noEngine.ok) expect(noEngine.errorCode).toBe('SHELL_WORKFLOW_REJECTED');

    // Preflight fallback launches 3 concurrent read-only activations
    let preEmit!: (ev: DshSessionEvent) => void;
    const preSpy = vi.fn(async (opts: { readonly name?: string; readonly readOnly?: boolean }) => (preEmit({ type: 'tool/executed', agentId: `pre-${opts.name}`, toolName: 'read', payload: { callId: `pre-${opts.name}` } }), {
      codebaseSummary: `summary-${opts.name}`,
      candidateRequirements: [],
      autoResolvedDecisions: [],
      blockingQuestions: [],
    }));
    const preHost = createMockHost({ subagents: { startActivation: preSpy } });
    preEmit = preHost.emitSessionEvent;
    const preOut = await runHostPreflightWorkflow(preHost.ctx, { state }, { runId, workspaceRoot: repo });
    expect(preOut.ok).toBe(true);
    expect(preSpy).toHaveBeenCalledTimes(3);
    for (const c of preSpy.mock.calls) expect(c[0]?.readOnly).toBe(true);
  });
});

describe('cross-round remediation breaker', () => {
  it('forces PAUSED (REMEDIATION_LIMIT_REACHED) on duplicate gapSignature across rounds', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });

    const runRound = async (gapText: string, wfId: string) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return {
              id: wfId,
              agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'REMEDIATION_REQUIRED',
                requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: gapText }],
              }),
            };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, maxRemediationRounds: 3 }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    };

    const r1 = await runRound('Missing edge validation', 'wf-rem-1');
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.verdict).toBe('REMEDIATION_REQUIRED');
      expect(r1.paused).toBe(false);
      expect(r1.remediationRounds).toBe(1);
    }
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    // Same gap (even with different whitespace/casing) -> identical gapSignature -> immediate PAUSED!
    const r2 = await runRound('  missing   edge validation  ', 'wf-rem-2');
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.verdict).toBe('PAUSE_FOR_HUMAN');
      expect(r2.paused).toBe(true);
      expect(r2.pauseReason).toBe('REMEDIATION_LIMIT_REACHED');
      expect(r2.remediationRounds).toBe(2);
    }
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('REMEDIATION_LIMIT_REACHED');
  });

  it('forces PAUSED (REMEDIATION_LIMIT_REACHED) when remediation_rounds reaches maxRemediationRounds with distinct gaps', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });

    const runGap = async (round: number) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return {
              id: `wf-max-${round}`,
              agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'REMEDIATION_REQUIRED',
                requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: `Distinct gap #${round}` }],
              }),
            };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, maxRemediationRounds: 3 }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    };

    const r1 = await runGap(1);
    const r2 = await runGap(2);
    const r3 = await runGap(3);

    expect(r1.ok && !r1.paused && r1.verdict === 'REMEDIATION_REQUIRED' && r1.remediationRounds === 1).toBe(true);
    expect(r2.ok && !r2.paused && r2.verdict === 'REMEDIATION_REQUIRED' && r2.remediationRounds === 2).toBe(true);
    expect(r3.ok && r3.paused && r3.verdict === 'PAUSE_FOR_HUMAN' && r3.pauseReason === 'REMEDIATION_LIMIT_REACHED' && r3.remediationRounds === 3).toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.remediationRounds).toBe(3);
    expect(state.pauseReasons.get(runId)).toBe('REMEDIATION_LIMIT_REACHED');
  });

  it('HOST-06: periodic deterministic fast-path preserves remediationRounds & lastGapSigs, is never host-attested, and duplicate gap still trips PAUSED on round 2 (< max 3)', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });

    const runGapRound = async (gapText: string, wfId: string) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return {
              id: wfId,
              agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'REMEDIATION_REQUIRED',
                requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: gapText }],
              }),
            };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, maxRemediationRounds: 3 }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    };

    // Round 1: full P1-P4 LLM assessment returns REMEDIATION_REQUIRED (must NOT be host-attested for closeout)
    const r1 = await runGapRound('Missing timeout guard', 'wf-host06-rem-1');
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.verdict).toBe('REMEDIATION_REQUIRED');
      expect(r1.paused).toBe(false);
      expect(r1.remediationRounds).toBe(1);
    }
    expect(isHostAttestedWorkflowId(state, runId, 'wf-host06-rem-1')).toBe(false);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.remediationRounds).toBe(1);

    // Intervening periodic deterministic fast-path must NOT reset remediationRounds, must NOT clear lastGapSigs, and must NOT be host-attested
    const fastStartSpy = vi.fn();
    const fastHost = createMockHost({ workflowEngine: { start: fastStartSpy } });
    const fastOut = await runHostAssessmentWorkflow(fastHost.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'periodic' });
    expect(fastStartSpy).not.toHaveBeenCalled();
    expect(fastOut.ok).toBe(true);
    if (fastOut.ok) {
      expect(fastOut.mode).toBe('deterministic_fast_path');
      expect(fastOut.workflowId.startsWith('deterministic-periodic-')).toBe(true);
      expect(fastOut.remediationRounds).toBe(1);
    }
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.remediationRounds).toBe(1);
    expect(isHostAttestedWorkflowId(state, runId, fastOut.workflowId)).toBe(false);

    // Re-enter VERIFYING after attempting remediation, then Round 2 with duplicate gapSignature trips PAUSED(REMEDIATION_LIMIT_REACHED) on round 2 (< max 3) via FSM Edge 10 duplicateGapDetected: true
    store.updateRunFields(runId, { state: 'VERIFYING' });
    const r2 = await runGapRound('  missing   timeout guard  ', 'wf-host06-rem-2');
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.verdict).toBe('PAUSE_FOR_HUMAN');
      expect(r2.paused).toBe(true);
      expect(r2.pauseReason).toBe('REMEDIATION_LIMIT_REACHED');
      expect(r2.remediationRounds).toBe(2);
    }
    expect(isHostAttestedWorkflowId(state, runId, 'wf-host06-rem-2')).toBe(false);
    const pausedRun = store.runInShortTx((tx) => tx.getRun(runId))!;
    expect(pausedRun.state).toBe('PAUSED');
    expect(pausedRun.remediationRounds).toBe(2);
    expect(state.pauseReasons.get(runId)).toBe('REMEDIATION_LIMIT_REACHED');
    const transitions = store.listEvents(runId).filter((e) => e.kind === 'transition');
    const lastTr = JSON.parse(transitions[transitions.length - 1]!.payloadJson) as Record<string, unknown>;
    expect(lastTr).toMatchObject({
      event: 'breaker_or_redline',
      from: 'VERIFYING',
      to: 'PAUSED',
      reason: 'REMEDIATION_LIMIT_REACHED',
      duplicateGap: true,
      remediationRounds: 2,
      maxRemediationRounds: 3,
    });
  });

  it('HOST-06: only clean P1-P4 LLM workflow resets remediationRounds, clears lastGapSigs, and becomes host-attested; cold-cache replay ignores fast-path events', async () => {
    const state1 = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state1, repo, { runState: 'VERIFYING' });

    const runWorkflow = async (st: BerrycodeRuntimeState, wfId: string, report: AssessmentAuditReport) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return { id: wfId, agentsStarted: 2, result: Promise.resolve(report) };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state: st, store, maxRemediationRounds: 3 }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    };

    // Round 1 REMEDIATION_REQUIRED -> periodic fast-path -> cold BerrycodeRuntimeState still trips duplicate gap on round 2
    const r1 = await runWorkflow(state1, 'wf-cold-1', {
      verdict: 'REMEDIATION_REQUIRED',
      requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Uncovered branch' }],
    });
    expect(r1.ok && r1.remediationRounds === 1).toBe(true);
    const fastOut = await runHostAssessmentWorkflow(createMockHost().ctx, { state: state1, store }, { runId, workspaceRoot: repo, checkpoint: 'periodic' });
    expect(fastOut.ok && fastOut.mode === 'deterministic_fast_path' && fastOut.remediationRounds === 1).toBe(true);

    // Cold state (empty HOST_MEM) replays event log and still detects duplicate gap despite intervening fast-path
    const stateCold = createState();
    const r2Cold = await runWorkflow(stateCold, 'wf-cold-2', {
      verdict: 'REMEDIATION_REQUIRED',
      requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Uncovered branch' }],
    });
    expect(r2Cold.ok && r2Cold.paused && r2Cold.pauseReason === 'REMEDIATION_LIMIT_REACHED' && r2Cold.remediationRounds === 2).toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');

    // Separate run: full P1-P4 clean verdict resets remediationRounds and becomes host-attested
    const stateClean = createState();
    const { store: cleanStore, runId: cleanRunId } = seedRun(stateClean, repo, { runId: 'run-clean-reset', runState: 'VERIFYING', remediationRounds: 2 });
    let emitClean!: (ev: DshSessionEvent) => void;
    const cleanHost = createMockHost({
      workflowEngine: {
        start: async () => {
          emitClean({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emitClean({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return { id: 'wf-clean-pass', agentsStarted: 2, result: Promise.resolve(makeCleanReport('src/real.ts:2')) };
        },
      },
    });
    emitClean = cleanHost.emitSessionEvent;
    const cleanOut = await runHostAssessmentWorkflow(cleanHost.ctx, { state: stateClean, store: cleanStore }, { runId: cleanRunId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(cleanOut.ok && cleanOut.verdict === 'READY_FOR_100PCT_CLOSEOUT' && cleanOut.remediationRounds === 0).toBe(true);
    expect(cleanStore.runInShortTx((tx) => tx.getRun(cleanRunId))?.remediationRounds).toBe(0);
    expect(isHostAttestedWorkflowId(stateClean, cleanRunId, 'wf-clean-pass')).toBe(true);
  });

  it('R2-07: preserves antiSlopClean=false and architectureHealth=DEGRADED in normalizeAuditReport and mergeFallback', async () => {
    const repo = createTempRepo();
    const stateWf = createState();
    const { store: storeWf, runId: runWf } = seedRun(stateWf, repo, { runId: 'run-r207-wf', runState: 'VERIFYING' });
    let emitWf!: (ev: DshSessionEvent) => void;
    const wfHost = createMockHost({
      workflowEngine: {
        start: async () => {
          emitWf({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emitWf({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return {
            id: 'wf-r207-degraded', agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'READY_FOR_100PCT_CLOSEOUT',
              requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/real.ts:1', evidenceSymbol: 'export const a = 1', gap: '' }],
              evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: false, blockingFindings: [] },
              architectureHealth: { status: 'DEGRADED', entropyRisks: ['layer violation'], duplicatePrimitives: ['dupFn'] },
              planMandatedDefects: [], remediationTasks: [],
            }),
          };
        },
      },
    });
    emitWf = wfHost.emitSessionEvent;
    const wfOut = await runHostAssessmentWorkflow(wfHost.ctx, { state: stateWf, store: storeWf }, { runId: runWf, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(wfOut.ok).toBe(true);
    if (wfOut.ok) {
      expect(wfOut.verdict).toBe('REMEDIATION_REQUIRED');
      expect(wfOut.envelope.p3TruthOverridden).toBe(true);
      expect(wfOut.truth?.blockingGaps).toEqual(expect.arrayContaining(['evidenceAudit 自报反注水未通过', 'architectureHealth 状态为 DEGRADED']));
      expect(wfOut.report?.evidenceAudit?.antiSlopClean).toBe(false);
      expect(wfOut.report?.architectureHealth).toEqual({ status: 'DEGRADED', entropyRisks: ['layer violation'], duplicatePrimitives: ['dupFn'] });
      expect(isHostAttestedWorkflowId(stateWf, runWf, wfOut.workflowId)).toBe(false);
    }

    // Subagent fallback: p1 returns CLEAN architectureHealth, p2 returns DEGRADED -> p2 must win in mergeFallback
    const stateSub = createState();
    const { store: storeSub, runId: runSub } = seedRun(stateSub, repo, { runId: 'run-r207-sub', runState: 'VERIFYING' });
    let emitSub!: (ev: DshSessionEvent) => void;
    const subHost = createMockHost({
      subagents: {
        startActivation: async (opts) => {
          emitSub({ type: 'tool/executed', agentId: `sub-${opts.name}`, toolName: 'read' });
          if (opts.name === 'requirement-100pct-auditor') {
            return { agentId: `sub-${opts.name}`, result: { verdict: 'READY_FOR_100PCT_CLOSEOUT', requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/real.ts:1', evidenceSymbol: 'export const a = 1', gap: '' }], architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] } } };
          }
          return { agentId: `sub-${opts.name}`, result: { evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] }, architectureHealth: { status: 'DEGRADED', entropyRisks: ['cycle'], duplicatePrimitives: [] }, planMandatedDefects: [], remediationTasks: [] } };
        },
      },
    });
    emitSub = subHost.emitSessionEvent;
    const subOut = await runHostAssessmentWorkflow(subHost.ctx, { state: stateSub, store: storeSub }, { runId: runSub, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(subOut.ok).toBe(true);
    if (subOut.ok) {
      expect(subOut.verdict).toBe('REMEDIATION_REQUIRED');
      expect(subOut.envelope.p3TruthOverridden).toBe(true);
      expect(subOut.report?.architectureHealth?.status).toBe('DEGRADED');
      expect(isHostAttestedWorkflowId(stateSub, runSub, subOut.workflowId)).toBe(false);
    }
  });

  it('DOC-09 & AUD2-13: injects priorRulings and cached reuseCatalog into wfArgs (with input override)', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });
    state.reuseCatalogs.set(runId, 'src/real.ts: a, b');
    store.upsertLedgerNote(repo, { noteId: 'rule-1', kind: 'ruling_precedent', scopePath: 'src', title: 'Ruling 1', summary: 'Keep single parser', status: 'active' });
    store.upsertLedgerNote(repo, { noteId: 'dec-1', kind: 'decision', scopePath: 'src', title: 'Other', summary: 'Not a ruling', status: 'active' });

    const seenArgs: Record<string, unknown>[] = [];
    let emit!: (ev: DshSessionEvent) => void;
    const host = createMockHost({
      workflowEngine: {
        start: async (opts) => {
          seenArgs.push((opts.args ?? {}) as Record<string, unknown>);
          emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return { id: `wf-bundle-${seenArgs.length}`, agentsStarted: 2, result: Promise.resolve(makeCleanReport('src/real.ts:2')) };
        },
      },
    });
    emit = host.emitSessionEvent;

    const r1 = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'manual' });
    expect(r1.ok).toBe(true);
    expect(seenArgs[0]?.reuseCatalog).toBe('src/real.ts: a, b');
    expect(seenArgs[0]?.priorRulings).toEqual([expect.objectContaining({ noteId: 'rule-1', kind: 'ruling_precedent' })]);

    const r2 = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'manual', reuseCatalog: 'src/override.ts: x' });
    expect(r2.ok).toBe(true);
    expect(seenArgs[1]?.reuseCatalog).toBe('src/override.ts: x');
  });

  it('DC-04: persists remediationTasks as pending WorkUnitRecords and transitions VERIFYING->EXECUTING when not tripped', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });
    let emit!: (ev: DshSessionEvent) => void;
    const host = createMockHost({
      workflowEngine: {
        start: async () => {
          emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return {
            id: 'wf-dc04-1',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'REMEDIATION_REQUIRED',
              requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Missing null guard' }],
              remediationTasks: [
                { title: 'Add null guard', reason: 'Guard null input in gate', reqIds: ['REQ-1'], priority: 'P0' },
                { title: 'Add unit test', reason: 'Cover null branch', reqIds: ['REQ-1'], priority: 'P1' },
              ],
            }),
          };
        },
      },
    });
    emit = host.emitSessionEvent;

    const out = await runHostAssessmentWorkflow(host.ctx, { state, maxRemediationRounds: 3 }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.verdict).toBe('REMEDIATION_REQUIRED');
      expect(out.paused).toBe(false);
      expect(out.pauseReason).toBeUndefined();
      expect(out.remediationTasks).toEqual([
        { title: 'Add null guard', reason: 'Guard null input in gate', reqIds: ['REQ-1'], priority: 'P0' },
        { title: 'Add unit test', reason: 'Cover null branch', reqIds: ['REQ-1'], priority: 'P1' },
      ]);
    }
    const runAfter = store.runInShortTx((tx) => tx.getRun(runId))!;
    expect(runAfter.state).toBe('EXECUTING');
    const remUnits = store.runInShortTx((tx) => tx.listUnits(runId)).filter((u) => u.unitId.startsWith('rem-'));
    expect(remUnits).toEqual([
      expect.objectContaining({ unitId: expect.stringMatching(new RegExp(`^rem-${runId}-2-1-0-[0-9a-f]{6}$`)), kind: 'task', title: 'Add null guard', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'], dependsOn: [], wave: 1, isSketch: false, retryRung: 0, status: 'pending' }),
      expect.objectContaining({ unitId: expect.stringMatching(new RegExp(`^rem-${runId}-2-1-1-[0-9a-f]{6}$`)), kind: 'task', title: 'Add unit test', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'], dependsOn: [], wave: 1, isSketch: false, retryRung: 0, status: 'pending' }),
    ]);
    const trEvs = store.listEvents(runId).filter((e) => e.kind === 'transition');
    expect(JSON.parse(trEvs[trEvs.length - 1]!.payloadJson)).toMatchObject({ event: 'retry_or_advance', from: 'VERIFYING', to: 'EXECUTING' });
  });

  it('DC-05: direct PAUSE_FOR_HUMAN transitions run to PAUSED in SQLite with HUMAN_PAUSE reason and transition event', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });
    let emit!: (ev: DshSessionEvent) => void;
    const host = createMockHost({
      workflowEngine: {
        start: async () => {
          emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return {
            id: 'wf-dc05-pause',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'PAUSE_FOR_HUMAN',
              requirementAudit: [{ reqId: 'REQ-1', status: 'DRIFTED', evidenceRef: 'src/real.ts:1', gap: 'Breaking API fork' }],
            }),
          };
        },
      },
    });
    emit = host.emitSessionEvent;

    const out = await runHostAssessmentWorkflow(host.ctx, { state }, { runId, workspaceRoot: repo, checkpoint: 'manual' });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.verdict).toBe('PAUSE_FOR_HUMAN');
      expect(out.paused).toBe(true);
      expect(out.pauseReason).toBe('HUMAN_PAUSE');
    }
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('HUMAN_PAUSE');
    const trEvs = store.listEvents(runId).filter((e) => e.kind === 'transition');
    expect(JSON.parse(trEvs[trEvs.length - 1]!.payloadJson)).toMatchObject({
      event: 'breaker_or_redline',
      from: 'VERIFYING',
      to: 'PAUSED',
      reason: 'HUMAN_PAUSE',
      pauseReason: 'HUMAN_PAUSE',
    });
  });

  it('A1 slice_closeout gate: promotes verifying slices with all done child tasks to done only on clean slice_closeout verdict', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runState: 'VERIFYING' });
    store.upsertUnits(runId, [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'Slice 1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'verifying', commitSha: null },
      { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Task 1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: false, title: 'Slice 2', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'verifying', commitSha: null },
      { unitId: 'U-2', parentId: 'S-2', kind: 'task', seq: 2, wave: 2, isSketch: false, title: 'Task 2', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
    ]);

    const runAssess = async (checkpoint: AssessCheckpoint, verdict: 'CONTINUE' | 'REFINE_NEXT_SLICE' | 'REMEDIATION_REQUIRED') => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return {
              id: `wf-a1-${checkpoint}-${verdict}`,
              agentsStarted: 2,
              result: Promise.resolve(verdict === 'REMEDIATION_REQUIRED'
                ? { verdict, requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Still partial' }] }
                : { ...makeCleanReport('src/real.ts:2'), verdict }),
            };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, store }, { runId, workspaceRoot: repo, checkpoint });
    };

    const statusOf = (id: string) => store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === id)?.status;

    // Non-slice_closeout clean assessment must NOT promote verifying slice S-1
    expect((await runAssess('manual', 'CONTINUE')).ok).toBe(true);
    expect(statusOf('S-1')).toBe('verifying');

    // slice_closeout with REMEDIATION_REQUIRED must NOT promote S-1
    expect((await runAssess('slice_closeout', 'REMEDIATION_REQUIRED')).ok).toBe(true);
    expect(statusOf('S-1')).toBe('verifying');

    // slice_closeout with clean verdict promotes S-1 (all tasks done) to done, while leaving S-2 (pending child task) verifying
    const closed = await runAssess('slice_closeout', 'REFINE_NEXT_SLICE');
    expect(closed.ok && closed.verdict === 'REFINE_NEXT_SLICE').toBe(true);
    expect(statusOf('S-1')).toBe('done');
    expect(statusOf('S-2')).toBe('verifying');
  });

  it('W7-02 / W7-03 / W7-05: globally unique remediation unitIds across runs & reset rounds, fallback unit in VERIFYING when remTasks empty, and audited reqId binding (no detached units)', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId: run1 } = seedRun(state, repo, { runId: 'run-w7-a', runState: 'VERIFYING' });
    store.upsertRequirements(run1, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Primary req', revisionIntroduced: 1 },
      { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'Non-goal', revisionIntroduced: 1 },
    ]);

    const runMockAssess = async (targetRunId: string, wfId: string, report: Record<string, unknown>) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return { id: wfId, agentsStarted: 2, result: Promise.resolve(report) };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, store, maxRemediationRounds: 3 }, { runId: targetRunId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    };

    // W7-03: VERIFYING + P3 override (optimistic READY_FOR_100PCT_CLOSEOUT with stale oracle & empty remediationTasks) synthesizes fallback pending unit & transitions VERIFYING->EXECUTING
    store.upsertOracles(run1, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '-e', '1'], proofStatus: 'stale_by_ripple', dirtyEpoch: 2, provenEpoch: 1, lastExitCode: 0 }]);
    const fallbackOut = await runMockAssess(run1, 'wf-w703', { ...makeCleanReport('src/real.ts:2'), remediationTasks: [] });
    expect(fallbackOut.ok && fallbackOut.verdict === 'REMEDIATION_REQUIRED').toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun(run1))?.state).toBe('EXECUTING');
    const uAfterW703 = store.runInShortTx((tx) => tx.listUnits(run1)).filter((u) => u.unitId.startsWith('rem-'));
    expect(uAfterW703).toHaveLength(1);
    expect(uAfterW703[0]?.reqIds).toEqual(['REQ-1']);

    // W7-05: auditor task with reqIds: [] or NG/unknown IDs binds to active audited reqIds (never detached)
    store.upsertOracles(run1, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '-e', '1'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2, lastExitCode: 0 }]);
    store.upsertUnits(run1, [{ ...uAfterW703[0]!, status: 'done' }]);
    const cleanReset = await runMockAssess(run1, 'wf-w702-clean', makeCleanReport('src/real.ts:2'));
    expect(cleanReset.ok && cleanReset.verdict === 'READY_FOR_100PCT_CLOSEOUT').toBe(true);
    expect(store.runInShortTx((tx) => tx.getRun(run1))?.remediationRounds).toBe(0);

    // W7-02 (same run after clean reset) + W7-05 (detached task reqIds: ['NG-1', 'UNKNOWN'])
    const rem2 = await runMockAssess(run1, 'wf-w705', {
      verdict: 'REMEDIATION_REQUIRED',
      requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Arch cleanup needed' }],
      remediationTasks: [{ title: 'Fix arch entropy', reqIds: ['NG-1', 'UNKNOWN'] }, { title: 'Clean anti-slop', reqIds: [] }],
    });
    expect(rem2.ok && rem2.verdict === 'REMEDIATION_REQUIRED').toBe(true);
    const run1RemUnits = store.runInShortTx((tx) => tx.listUnits(run1)).filter((u) => u.unitId.startsWith('rem-'));
    expect(run1RemUnits).toHaveLength(3); // first completed rem unit preserved, 2 new unique units added
    expect(new Set(run1RemUnits.map((u) => u.unitId)).size).toBe(3);
    for (const u of run1RemUnits) expect(u.reqIds).toEqual(['REQ-1']);

    // W7-02 (cross-run in same repo SQLite DB): second run creates its own rem-* unit without PRIMARY KEY collision
    store.runInShortTx((tx) => { tx.updateRunState(run1, 'IDLE', 'completed'); });
    const run2 = 'run-w7-b';
    store.createRun({ runId: run2, workspaceRoot: repo, ownerSessionId: 's-2', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'VERIFYING', originalObjective: 'Second run', baseCommitSha: '0'.repeat(40) });
    store.upsertRequirements(run2, [{ reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'Second req', revisionIntroduced: 1 }]);
    store.upsertUnits(run2, [{ unitId: 'U-R2', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T2', reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' }]);
    store.upsertOracles(run2, [{ oracleId: 'O-R2', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '-e', '1'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    const run2Out = await runMockAssess(run2, 'wf-w702-run2', {
      verdict: 'REMEDIATION_REQUIRED',
      requirementAudit: [{ reqId: 'REQ-2', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Second run gap' }],
      remediationTasks: [{ title: 'Fix second run', reqIds: ['REQ-2'] }],
    });
    expect(run2Out.ok && run2Out.verdict === 'REMEDIATION_REQUIRED').toBe(true);
    const run2Rem = store.runInShortTx((tx) => tx.listUnits(run2)).filter((u) => u.unitId.startsWith('rem-'));
    expect(run2Rem).toHaveLength(1);
    expect(run2Rem[0]?.unitId.startsWith(`rem-${run2}-`)).toBe(true);
  });

  it('W10-06: preserves active NG reqIds of non-proven/stale oracles in remediation units and synthesized fallback while keeping an audited reqId', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runId: 'run-w1006', runState: 'VERIFYING' });
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Primary req', revisionIntroduced: 1 },
      { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'Do not touch legacy auth', revisionIntroduced: 1 },
    ]);
    store.upsertOracles(runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '-e', '1'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 },
      { oracleId: 'O-NG', reqIds: ['NG-1'], kind: 'nongoal_guard', argv: ['node', '-e', '1'], proofStatus: 'failed', dirtyEpoch: 1, provenEpoch: null, lastExitCode: 1 },
    ]);

    const runMockAssess = async (wfId: string, report: Record<string, unknown>) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return { id: wfId, agentsStarted: 2, result: Promise.resolve(report) };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, store, maxRemediationRounds: 3 }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    };

    // 1. Synthesized fallback (remTasks: []) when REQ-1 is VERIFIED_100 + O-1 fresh, but O-NG is failed -> fallback includes both REQ-1 and NG-1
    const fb = await runMockAssess('wf-w1006-fb', { ...makeCleanReport('src/real.ts:2'), remediationTasks: [] });
    expect(fb.ok && fb.verdict === 'REMEDIATION_REQUIRED').toBe(true);
    const remFb = store.runInShortTx((tx) => tx.listUnits(runId)).filter((u) => u.unitId.startsWith('rem-'));
    expect(remFb).toHaveLength(1);
    expect(remFb[0]?.reqIds).toEqual(['REQ-1', 'NG-1']);

    // 2. Explicit remediationTasks with ['REQ-1', 'NG-1'] and ['NG-1'] alone both retain NG-1 and keep REQ-1 (never detached)
    const exp = await runMockAssess('wf-w1006-exp', {
      verdict: 'REMEDIATION_REQUIRED',
      requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'Fix NG guard' }],
      remediationTasks: [
        { title: 'Fix paired req and NG', reqIds: ['REQ-1', 'NG-1'] },
        { title: 'Re-run NG guard only', reqIds: ['NG-1'] },
      ],
    });
    expect(exp.ok && exp.verdict === 'REMEDIATION_REQUIRED').toBe(true);
    const remAll = store.runInShortTx((tx) => tx.listUnits(runId)).filter((u) => u.unitId.startsWith('rem-'));
    expect(remAll).toHaveLength(3);
    expect(remAll[1]?.reqIds).toEqual(['REQ-1', 'NG-1']);
    expect(remAll[2]?.reqIds).toEqual(['REQ-1', 'NG-1']);
  });

  it('W13-01: treats amendment checkpoint in SCOPING as advisory (no round bump, no pause, no rem-* units) and clears gap signature on amend', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runId: 'run-w1301', runState: 'VERIFYING' });
    const runMockAssess = async (checkpoint: 'final_100pct' | 'amendment', affectedSlices = 0) => {
      let emit!: (ev: DshSessionEvent) => void;
      const host = createMockHost({
        workflowEngine: {
          start: async () => {
            emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
            return {
              id: `wf-w1301-${checkpoint}-${Math.random().toString(36).slice(2, 6)}`, agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'REMEDIATION_REQUIRED',
                requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'same gap' }],
                remediationTasks: [{ title: 'Fix REQ-1', reqIds: ['REQ-1'] }],
              }),
            };
          },
        },
      });
      emit = host.emitSessionEvent;
      return runHostAssessmentWorkflow(host.ctx, { state, store, maxRemediationRounds: 2 }, { runId, workspaceRoot: repo, checkpoint, affectedSlices });
    };

    // Trip a real VERIFYING remediation round (round=1, records gapSignature)
    const r1 = await runMockAssess('final_100pct');
    expect(r1.ok && r1.verdict === 'REMEDIATION_REQUIRED' && r1.remediationRounds === 1).toBe(true);
    const remCountBefore = store.runInShortTx((tx) => tx.listUnits(runId)).filter((u) => u.unitId.startsWith('rem-')).length;
    expect(remCountBefore).toBe(1);

    // Move to SCOPING at round=1 (nextRounds would hit maxRounds=2 AND duplicateGap would match)
    store.runInShortTx((tx) => tx.updateRunState(runId, 'SCOPING', null));
    const adv = await runMockAssess('amendment', 2);
    expect(adv.ok).toBe(true);
    if (adv.ok) {
      expect(adv.verdict).toBe('REMEDIATION_REQUIRED');
      expect(adv.paused).toBe(false);
      expect(adv.remediationRounds).toBe(1);
      expect(adv.remediationTasks).toHaveLength(1);
    }
    expect(store.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({ state: 'SCOPING', remediationRounds: 1 });
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).filter((u) => u.unitId.startsWith('rem-'))).toHaveLength(remCountBefore);

    // Human-authorized reconcileAmendment resets remediationRounds=0 and clears gap signature history
    store.reconcileAmendment({ runId, newObjective: 'Amended obj', supersededReqIds: [], addedReqs: [], impactedUnitIds: [] });
    const freshState = createState(); // force SQLite event fallback path
    store.runInShortTx((tx) => tx.updateRunState(runId, 'VERIFYING', null));
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.remediationRounds).toBe(0);
    let emit2!: (ev: DshSessionEvent) => void;
    const host2 = createMockHost({
      workflowEngine: {
        start: async () => {
          emit2({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emit2({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return {
            id: 'wf-w1301-post-amend', agentsStarted: 2,
            result: Promise.resolve({ verdict: 'REMEDIATION_REQUIRED', requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/real.ts:1', gap: 'same gap' }], remediationTasks: [{ title: 'Fix', reqIds: ['REQ-1'] }] }),
          };
        },
      },
    });
    emit2 = host2.emitSessionEvent;
    const postAmend = await runHostAssessmentWorkflow(host2.ctx, { state: freshState, store, maxRemediationRounds: 2 }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(postAmend.ok && postAmend.paused === false && postAmend.remediationRounds === 1).toBe(true);
  });

  it('W57-01: exempts DSH structured_output from P1 readOnlyViolations without inflating P2 readOnlyToolCalls or meter', async () => {
    expect(READ_ONLY_AUDIT_TOOLS.has('structured_output')).toBe(false);

    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runId: 'run-w5701', runState: 'VERIFYING' });

    // 1. Zero-inspection shell auditors calling ONLY structured_output: P1 passes (0 violations), P2 FAILS (0 read-only calls)
    let hostZero!: MockHost;
    hostZero = createMockHost({
      workflowEngine: {
        start: async () => {
          hostZero.emitAgentCreated({ id: 'child-1', session: { id: 'csid-1' } } as DshAgent);
          hostZero.emitAgentCreated({ id: 'child-2', session: { id: 'csid-2' } } as DshAgent);
          hostZero.emitPairSessionEvent({ id: 'csid-1' }, { type: 'tool/call', data: { callId: 'so-1', name: 'structured_output' } } as unknown as DshSessionEvent);
          hostZero.emitPairSessionEvent({ id: 'csid-1' }, { type: 'tool/result', data: { message: { toolCallId: 'so-1', isError: false } } } as unknown as DshSessionEvent);
          hostZero.emitPairSessionEvent({ id: 'csid-2' }, { type: 'tool/call', data: { callId: 'so-2', name: 'structured_output' } } as unknown as DshSessionEvent);
          hostZero.emitPairSessionEvent({ id: 'csid-2' }, { type: 'tool/result', data: { message: { toolCallId: 'so-2', isError: false } } } as unknown as DshSessionEvent);
          return { id: 'wf-w5701-zero', agentsStarted: 2, result: Promise.resolve(makeCleanReport('src/real.ts:2')) };
        },
      },
    });
    const meterZero = attachSessionEventMeter(hostZero.ctx, { resolveRunId: () => runId });
    const zeroOut = await runHostAssessmentWorkflow(hostZero.ctx, { state, store, meter: meterZero }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(meterZero.getReadOnlyToolCount('csid-1')).toBe(0);
    expect(meterZero.getReadOnlyToolCount('csid-2')).toBe(0);
    meterZero.dispose();
    expect(zeroOut.ok).toBe(false);
    if (!zeroOut.ok) {
      expect(zeroOut.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
      expect(zeroOut.envelope?.readOnlyViolations).toBe(0);
      expect(zeroOut.envelope?.p1AgentsOk).toBe(true);
      expect(zeroOut.envelope?.readOnlyToolCalls).toBe(0);
      expect(zeroOut.envelope?.p2ToolEvidenceOk).toBe(false);
    }

    // 2. Real auditors emitting read/grep + structured_output: P1 passes (0 violations), P2 counts ONLY read/grep (= 2, not 4)
    let hostReal!: MockHost;
    hostReal = createMockHost({
      workflowEngine: {
        start: async () => {
          hostReal.emitAgentCreated({ id: 'child-3', session: { id: 'csid-3' } } as DshAgent);
          hostReal.emitAgentCreated({ id: 'child-4', session: { id: 'csid-4' } } as DshAgent);
          hostReal.emitPairSessionEvent({ id: 'csid-3' }, { type: 'tool/call', data: { callId: 'r-1', name: 'read' } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-3' }, { type: 'tool/result', data: { message: { toolCallId: 'r-1', isError: false } } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-3' }, { type: 'tool/call', data: { callId: 'so-3', name: 'structured_output' } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-3' }, { type: 'tool/result', data: { message: { toolCallId: 'so-3', isError: false } } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-4' }, { type: 'tool/call', data: { callId: 'g-1', name: 'grep' } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-4' }, { type: 'tool/result', data: { message: { toolCallId: 'g-1', isError: false } } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-4' }, { type: 'tool/call', data: { callId: 'so-4', name: 'structured_output' } } as unknown as DshSessionEvent);
          hostReal.emitPairSessionEvent({ id: 'csid-4' }, { type: 'tool/result', data: { message: { toolCallId: 'so-4', isError: false } } } as unknown as DshSessionEvent);
          return { id: 'wf-w5701-real', agentsStarted: 2, result: Promise.resolve(makeCleanReport('src/real.ts:2')) };
        },
      },
    });
    const meterReal = attachSessionEventMeter(hostReal.ctx, { resolveRunId: () => runId });
    const realOut = await runHostAssessmentWorkflow(hostReal.ctx, { state, store, meter: meterReal }, { runId, workspaceRoot: repo, checkpoint: 'final_100pct' });
    expect(meterReal.getReadOnlyToolCount('csid-3')).toBe(1);
    expect(meterReal.getReadOnlyToolCount('csid-4')).toBe(1);
    meterReal.dispose();
    expect(realOut.ok).toBe(true);
    if (realOut.ok) {
      expect(realOut.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
      expect(realOut.envelope.readOnlyViolations).toBe(0);
      expect(realOut.envelope.readOnlyToolCalls).toBe(2);
      expect(realOut.envelope.p1AgentsOk).toBe(true);
      expect(realOut.envelope.p2ToolEvidenceOk).toBe(true);
    }

    // 3. Preflight synthesizer emitting structured_output does not trigger P1 violation
    let hostPre!: MockHost;
    hostPre = createMockHost({
      workflowEngine: {
        start: async () => {
          hostPre.emitAgentCreated({ id: 'pre-synth', session: { id: 'psid-4' } } as DshAgent);
          hostPre.emitPairSessionEvent({ id: 'psid-4' }, { type: 'tool/call', data: { callId: 'so-pre', name: 'structured_output' } } as unknown as DshSessionEvent);
          hostPre.emitPairSessionEvent({ id: 'psid-4' }, { type: 'tool/result', data: { message: { toolCallId: 'so-pre', isError: false } } } as unknown as DshSessionEvent);
          for (let i = 1; i <= 3; i += 1) {
            hostPre.emitSessionEvent({ type: 'tool/executed', agentId: `pre-reader-${i}`, toolName: 'read', payload: { callId: `pre-read-${i}` } });
          }
          return { id: 'wf-w5701-pre', agentsStarted: 4, result: Promise.resolve({ codebaseSummary: 'ok', candidateRequirements: [], autoResolvedDecisions: [], blockingQuestions: [] }) };
        },
      },
    });
    const preOut = await runHostPreflightWorkflow(hostPre.ctx, { state, store }, { runId, workspaceRoot: repo });
    expect(preOut.ok).toBe(true);
  });

  it('V013-SLICE-EMPTY-REQ-ORACLE-06/07/08: keeps empty-reqIds required oracles, scopes remediation units to active slice, and normalizes partial READY_FOR_100PCT_CLOSEOUT to REFINE_NEXT_SLICE without attesting', async () => {
    const state = createState();
    const repo = createTempRepo();
    const { store, runId } = seedRun(state, repo, { runId: 'run-v013-slice', runState: 'VERIFYING' });
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Slice 1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'Slice 2 future', revisionIntroduced: 1 },
    ]);
    store.upsertUnits(runId, [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'verifying', commitSha: null },
      { unitId: 'T-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true, title: 'S2', reqIds: ['REQ-2'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
    ]);
    store.upsertOracles(runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2, lastExitCode: 0 },
      { oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest'], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null },
      { oracleId: 'O-NG', reqIds: [], kind: 'nongoal_guard', argv: ['vitest'], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null },
    ]);

    const seenOracleIds: string[][] = [];
    let emit!: (ev: DshSessionEvent) => void;
    const host = createMockHost({
      workflowEngine: {
        start: async (opts) => {
          const orcs = ((opts.args?.oracles ?? []) as Array<{ oracleId: string }>).map((o) => o.oracleId);
          seenOracleIds.push(orcs);
          emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
          emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          return { id: `wf-slice-${seenOracleIds.length}`, agentsStarted: 2, result: Promise.resolve(makeCleanReport('src/real.ts:2')) };
        },
      },
    });
    emit = host.emitSessionEvent;

    // 1) Unproven nongoal_guard with reqIds:[] MUST be kept in scopedOracles (O-2 excluded) and force REMEDIATION_REQUIRED; synthesized remediation unit MUST NOT bind REQ-2
    const remOut = await runHostAssessmentWorkflow(host.ctx, { state, store }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    expect(seenOracleIds[0]).toEqual(expect.arrayContaining(['O-1', 'O-NG']));
    expect(seenOracleIds[0]).not.toContain('O-2');
    expect(remOut.ok).toBe(true);
    if (remOut.ok) {
      expect(remOut.verdict).toBe('REMEDIATION_REQUIRED');
      expect(remOut.remediationUnitIds).toHaveLength(1);
      const remUnit = store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === remOut.remediationUnitIds![0]);
      expect(remUnit?.reqIds).toEqual(['REQ-1']);
    }

    // 2) Once O-NG is proven, auditor returning READY_FOR_100PCT_CLOSEOUT at partial slice_closeout normalizes to REFINE_NEXT_SLICE and does NOT attest closeout
    store.upsertOracles(runId, [{ oracleId: 'O-NG', reqIds: [], kind: 'nongoal_guard', argv: ['vitest'], proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2, lastExitCode: 0 }]);
    store.updateRunFields(runId, { state: 'VERIFYING' });
    const cleanOut = await runHostAssessmentWorkflow(host.ctx, { state, store }, { runId, workspaceRoot: repo, checkpoint: 'slice_closeout' });
    expect(cleanOut.ok).toBe(true);
    if (cleanOut.ok) {
      expect(cleanOut.verdict).toBe('REFINE_NEXT_SLICE');
      expect(isHostAttestedWorkflowId(state, runId, cleanOut.workflowId)).toBe(false);
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.lastAssessVerdict).toBe('REFINE_NEXT_SLICE');
    }
  });
});
