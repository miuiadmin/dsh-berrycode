/**
 * UltraCode 宿主直调 Workflow 门禁、四重物理证明（P1–P4）与跨轮返工熔断（Layer 2）。
 * 契约依据：docs/ULTRACODE_SPEC.md §3–§4 与 .agents/plans/dsh-host/design.md §4。
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { auditTargets, computeGapSignature, transitionRun, verifyAssessmentTruth, type AssessmentAuditReport, type AssessVerdict, type BerryErrorCode, type OracleRecord, type PauseReason, type RequirementAuditItem, type RequirementRecord, type RunEvent, type RunRecord, type RunSnapshot, type TruthVerification, type WorkUnitRecord } from '@berrycode/core';
import { resolveSafePath, type SqliteStateStore } from '@berrycode/engines';
import { probeSubagentsService, probeWorkflowEngine, READ_ONLY_AUDIT_TOOLS, type SessionEventMeter } from '../capabilities.js';
import { dshAgentSessionId, unwrapDshAgent, type DshAgent, type DshAgentEventArg, type DshContext, type DshSessionEvent } from '../dsh-types.js';
import type { BerrycodeRuntimeState } from '../service.js';
import { ASSESSMENT_WORKFLOW_META, ASSESSMENT_WORKFLOW_SCRIPT, PREFLIGHT_WORKFLOW_META, PREFLIGHT_WORKFLOW_SCRIPT, type AssessCheckpoint, type BlockingQuestion, type PreflightReport } from './workflow-templates.js';

export type WorkflowExecMode = 'workflow' | 'subagent_fallback' | 'deterministic_fast_path';
export interface AttestationEnvelope { readonly workflowId: string; readonly mode: WorkflowExecMode; readonly minAgents: number; readonly agentsStarted: number; readonly readOnlyViolations: number; readonly readOnlyToolCalls: number; readonly p1AgentsOk: boolean; readonly p2ToolEvidenceOk: boolean; readonly p3TruthOverridden: boolean; readonly p4DiskEvidenceOk: boolean; readonly failures: readonly string[]; }
export interface EvidenceRefCheckResult { readonly ok: boolean; readonly failures: readonly string[]; }
export interface VerifyAttestationInput { readonly workflowId: string; readonly mode?: 'workflow' | 'subagent_fallback'; readonly repoRoot: string; readonly minAgents: number; readonly agentsStarted: number; readonly readOnlyViolations: number; readonly readOnlyToolCalls: number; readonly activeReqs: readonly RequirementRecord[]; readonly oracles: readonly OracleRecord[]; readonly report: AssessmentAuditReport; }
export type AttestationVerificationResult = { readonly ok: true; readonly verdict: AssessVerdict; readonly truth: TruthVerification; readonly envelope: AttestationEnvelope } | { readonly ok: false; readonly errorCode: 'SHELL_WORKFLOW_REJECTED'; readonly detail: string; readonly verdict: 'REMEDIATION_REQUIRED'; readonly truth: TruthVerification; readonly envelope: AttestationEnvelope };
export interface WorkflowGateDeps { readonly state: BerrycodeRuntimeState; readonly store?: SqliteStateStore; readonly meter?: SessionEventMeter; readonly maxRemediationRounds?: number; readonly now?: () => number; readonly checkRecoveryDrift?: (workspaceRoot: string) => Promise<boolean> | boolean; }
export interface PreflightWorkflowInput { readonly runId: string; readonly workspaceRoot: string; readonly objective?: string; readonly agent?: DshAgent; }
export interface AssessmentWorkflowInput { readonly runId: string; readonly workspaceRoot: string; readonly checkpoint: AssessCheckpoint; readonly agent?: DshAgent; readonly affectedSlices?: number; readonly recoveryDrift?: boolean; readonly reuseCatalog?: string; }
export type PreflightGateOutcome = { readonly ok: true; readonly workflowId: string; readonly mode: 'workflow' | 'subagent_fallback'; readonly report: PreflightReport; readonly codebaseSummary: string; readonly blockingQuestions: readonly BlockingQuestion[]; readonly agentsStarted: number } | { readonly ok: false; readonly errorCode: 'SHELL_WORKFLOW_REJECTED'; readonly detail: string; readonly workflowId: string; readonly agentsStarted: number };
export interface RemediationTaskItem { readonly title: string; readonly reason?: string; readonly reqIds: readonly string[]; readonly priority?: 'P0' | 'P1'; }
export type AssessGateOutcome = { readonly ok: true; readonly checkpoint: AssessCheckpoint; readonly mode: WorkflowExecMode; readonly escalated: boolean; readonly workflowId: string; readonly verdict: AssessVerdict; readonly paused: boolean; readonly pauseReason?: PauseReason; readonly remediationRounds: number; readonly gapSignature?: string; readonly remediationTasks?: readonly RemediationTaskItem[]; readonly remediationUnitIds?: readonly string[]; readonly report?: AssessmentAuditReport; readonly truth?: TruthVerification; readonly envelope: AttestationEnvelope } | { readonly ok: false; readonly checkpoint: AssessCheckpoint; readonly mode: WorkflowExecMode; readonly escalated: boolean; readonly workflowId: string; readonly verdict: 'REMEDIATION_REQUIRED'; readonly errorCode: BerryErrorCode; readonly detail: string; readonly envelope?: AttestationEnvelope };

interface HostGateMem { readonly attestedIds: Map<string, Set<string>>; readonly lastGapSigs: Map<string, string>; }
const HOST_MEM = new WeakMap<BerrycodeRuntimeState, HostGateMem>();
const FAST_CHECKPOINTS = new Set<AssessCheckpoint>(['periodic', 'amendment', 'recovery']);
const TOOL_EVENTS = new Set(['tool/call', 'tool/result', 'tool/executed', 'tool/completed', 'tools/post-execute']);
const CLEAN_VERDICTS = new Set<AssessVerdict>(['CONTINUE', 'REFINE_NEXT_SLICE', 'READY_FOR_100PCT_CLOSEOUT']);
const VALID_VERDICTS = new Set<string>(['CONTINUE', 'REFINE_NEXT_SLICE', 'REMEDIATION_REQUIRED', 'READY_FOR_100PCT_CLOSEOUT', 'PAUSE_FOR_HUMAN']);
const VALID_STATUSES = new Set<string>(['VERIFIED_100', 'PARTIAL', 'MISSING', 'DRIFTED']);
const EVIDENCE_REF_RE = /^(.+):(\d+)$/;

const getHostMem = (s: BerrycodeRuntimeState): HostGateMem => { let m = HOST_MEM.get(s); if (!m) { m = { attestedIds: new Map(), lastGapSigs: new Map() }; HOST_MEM.set(s, m); s.onRunCleared((id) => { m!.attestedIds.delete(id); m!.lastGapSigs.delete(id); }); } return m; };
const asRec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const logAssess = (store: SqliteStateStore, runId: string, payload: Record<string, unknown>): void => { store.runInShortTx((tx) => { tx.appendEvent(runId, 'assessment', JSON.stringify(payload)); }); };
const parseStructured = (raw: unknown): Record<string, unknown> => {
  if (typeof raw === 'string') { try { return asRec(JSON.parse(raw)); } catch { return { summary: raw }; } }
  if (Array.isArray(raw)) {
    const txt = raw.filter((b): b is { type?: unknown; text?: unknown } => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string').map((b) => b.text as string).join('\n').trim();
    return txt ? parseStructured(txt) : {};
  }
  const r = asRec(raw);
  return r.structured !== undefined ? parseStructured(r.structured) : r.value !== undefined ? parseStructured(r.value) : r.result !== undefined ? parseStructured(r.result) : r.output !== undefined ? parseStructured(r.output) : r;
};

const recordAttestedWorkflowId = (state: BerrycodeRuntimeState, runId: string, workflowId: string): void => { if (!workflowId || workflowId.startsWith('deterministic-')) return; const mem = getHostMem(state); const ids = mem.attestedIds.get(runId) ?? new Set<string>(); ids.add(workflowId); mem.attestedIds.set(runId, ids); };
/** 通用 workflow 工具隔离：仅由宿主直调 runHostAssessmentWorkflow 且通过证明的 workflowId 返回 true。 */
export const isHostAttestedWorkflowId = (state: BerrycodeRuntimeState, runId: string, workflowId: string): boolean => Boolean(workflowId) && !workflowId.startsWith('deterministic-') && (HOST_MEM.get(state)?.attestedIds.get(runId)?.has(workflowId) ?? false);
export const clearRunGapSignature = (state: BerrycodeRuntimeState, runId: string): void => { HOST_MEM.get(state)?.lastGapSigs.delete(runId); };

/** P4：校验每条 VERIFIED_100 的 evidenceRef（path:line）在仓内真实存在且 1 <= line <= fileLineCount。 */
export function verifyEvidenceRefsOnDisk(repoRoot: string, items: readonly RequirementAuditItem[]): EvidenceRefCheckResult {
  const failures: string[] = []; const lineCounts = new Map<string, number>();
  for (const item of items) {
    if (item.status !== 'VERIFIED_100') continue;
    const ref = item.evidenceRef?.trim() ?? ''; const m = EVIDENCE_REF_RE.exec(ref);
    const rawPath = m?.[1]?.trim() ?? ''; const line = m?.[2] ? Number(m[2]) : 0;
    if (!rawPath || !Number.isSafeInteger(line) || line < 1) { failures.push(`P4: ${item.reqId} invalid evidenceRef "${ref}"`); continue; }
    const safe = resolveSafePath(repoRoot, rawPath);
    if (!safe.insideRepo || safe.nestedSubmodule) { failures.push(`P4: ${item.reqId} escapes repoRoot "${rawPath}"`); continue; }
    let count = lineCounts.get(safe.resolvedPath);
    if (count === undefined) {
      try {
        if (!statSync(safe.resolvedPath).isFile()) { failures.push(`P4: ${item.reqId} not a file "${rawPath}"`); continue; }
        const text = readFileSync(safe.resolvedPath, 'utf8');
        count = text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
        lineCounts.set(safe.resolvedPath, count);
      } catch { failures.push(`P4: ${item.reqId} file not found "${rawPath}"`); continue; }
    }
    if (line > count) failures.push(`P4: ${item.reqId} line ${line} out of range (1..${count}) in "${rawPath}"`);
  }
  return { ok: failures.length === 0, failures };
}

/** 四重物理证明（P1–P4）：P1/P2/P4 失败一律 SHELL_WORKFLOW_REJECTED；P3 按 SQLite 真相覆写 verdict。 */
export function verifyAttestationEnvelope(input: VerifyAttestationInput): AttestationVerificationResult {
  const failures: string[] = [];
  const p1AgentsOk = input.agentsStarted >= input.minAgents && input.readOnlyViolations === 0;
  if (input.agentsStarted < input.minAgents) failures.push(`P1: agentsStarted=${input.agentsStarted} < ${input.minAgents}`);
  if (input.readOnlyViolations > 0) failures.push(`P1: readOnlyViolations=${input.readOnlyViolations}`);
  const p2ToolEvidenceOk = input.readOnlyToolCalls >= input.minAgents;
  if (!p2ToolEvidenceOk) failures.push(`P2: readOnlyToolCalls=${input.readOnlyToolCalls} < ${input.minAgents}`);
  const truth = verifyAssessmentTruth(input.activeReqs, input.oracles, input.report);
  const p4 = verifyEvidenceRefsOnDisk(input.repoRoot, input.report.requirementAudit);
  if (!p4.ok) failures.push(...p4.failures);
  const envelope: AttestationEnvelope = { workflowId: input.workflowId, mode: input.mode ?? 'workflow', minAgents: input.minAgents, agentsStarted: input.agentsStarted, readOnlyViolations: input.readOnlyViolations, readOnlyToolCalls: input.readOnlyToolCalls, p1AgentsOk, p2ToolEvidenceOk, p3TruthOverridden: truth.overridden, p4DiskEvidenceOk: p4.ok, failures };
  return !p1AgentsOk || !p2ToolEvidenceOk || !p4.ok ? { ok: false, errorCode: 'SHELL_WORKFLOW_REJECTED', detail: failures.join('; '), verdict: 'REMEDIATION_REQUIRED', truth, envelope } : { ok: true, verdict: truth.verdict, truth, envelope };
}

async function executeHostAudit(ctx: DshContext, deps: WorkflowGateDeps, spec: { readonly prefix: string; readonly script: string; readonly meta: { readonly name: string; readonly description: string }; readonly args: Record<string, unknown>; readonly cwd: string; readonly agent?: DshAgent; readonly fallbackRoles: readonly { readonly name: string; readonly description: string; readonly prompt: string }[]; readonly mergeFallback: (parts: readonly Record<string, unknown>[]) => Record<string, unknown> }) {
  const spawned = new Set<string>(), spawnedSids = new Set<string>(), baseCounts = new Map<string, number>(), seenCalls = new Set<string>(), callNames = new Map<string, string>(), extraIds: string[] = [];
  const specSid = dshAgentSessionId(spec.agent);
  let eventReadOnlyCalls = 0, readOnlyViolations = 0, explicitStarted: number | undefined, raw: Record<string, unknown> = {}, error: string | null = null;
  const offAgent = ctx.on?.('agent/created', (raw: DshAgentEventArg) => {
    const child = unwrapDshAgent(raw);
    if (!child?.id || child.id === spec.agent?.id) return;
    const childSid = dshAgentSessionId(child);
    spawned.add(child.id); baseCounts.set(child.id, deps.meter?.getReadOnlyToolCount(child.id) ?? 0); deps.state.childPolicies.set(child.id, 'readonly');
    if (childSid) { spawnedSids.add(childSid); deps.state.childPolicies.set(childSid, 'readonly'); deps.state.childAgentToSession.set(child.id, childSid); }
    if (specSid) { deps.state.childToRootSession.set(child.id, specSid); if (childSid) deps.state.childToRootSession.set(childSid, specSid); }
  });
  const offEv = ctx.on?.('session/event', (first: DshSessionEvent, second?: DshSessionEvent) => {
    const isPair = second !== undefined;
    const rawEv = (second ?? first) as DshSessionEvent & { readonly data?: Record<string, unknown> };
    const data = rawEv.data ?? rawEv.payload;
    if (rawEv.type === 'firewall/violation') { readOnlyViolations += 1; return; }
    if (!TOOL_EVENTS.has(rawEv.type)) return;
    const aid = (isPair ? asStr((first as unknown as { readonly id?: unknown })?.id) : '') || asStr(rawEv.agentId) || asStr(data?.agentId);
    if (aid && ((spec.agent?.id && aid === spec.agent.id) || (specSid && aid === specSid))) return;
    if (rawEv.type === 'tool/call') {
      const cid = asStr(data?.callId) || asStr(data?.toolCallId), nm = (asStr(rawEv.toolName) || asStr(data?.toolName) || asStr(data?.name)).toLowerCase();
      if (cid && nm) callNames.set(cid, nm);
      if (isPair) return;
    }
    const msg = asRec(data?.message), errObj = asRec(data?.error);
    const cid = asStr(msg.toolCallId) || asStr(data?.callId) || asStr(data?.toolCallId) || asStr(data?.token);
    const tool = (asStr(rawEv.toolName) || asStr(data?.toolName) || asStr(data?.name) || (cid ? callNames.get(cid) ?? '' : '')).toLowerCase();
    if (rawEv.type === 'tool/result' && cid) callNames.delete(cid);
    if ((asStr(errObj.code) === 'FIREWALL_BLOCKED' && (!tool || !READ_ONLY_AUDIT_TOOLS.has(tool))) || (rawEv.status === 'denied' && data?.policy === 'readonly')) { readOnlyViolations += 1; return; }
    if (!tool) return;
    if (tool === 'structured_output') return;
    if (!READ_ONLY_AUDIT_TOOLS.has(tool)) { if (!aid || spawned.size === 0 || spawned.has(aid) || spawnedSids.has(aid)) readOnlyViolations += 1; return; }
    if (rawEv.status === 'denied' || rawEv.status === 'error' || data?.isError === true || msg.isError === true || Boolean(data?.error)) return;
    if (cid) { const k = `${aid}:${cid}`; if (seenCalls.has(k)) return; seenCalls.add(k); }
    eventReadOnlyCalls += 1;
  });
  const wfEngine = probeWorkflowEngine(ctx, spec.agent);
  let workflowId = `${spec.prefix}-${randomUUID().slice(0, 8)}`, mode: 'workflow' | 'subagent_fallback' = 'workflow';
  try {
    if (wfEngine) {
      const run = await wfEngine.start({ script: spec.script, meta: spec.meta, args: spec.args, ...(spec.agent ? { parent: spec.agent } : {}) });
      workflowId = run.id;
      try {
        const wfRes = await run.result, wfRec = asRec(wfRes);
        explicitStarted = typeof wfRec.agentsStarted === 'number' ? wfRec.agentsStarted : run.agentsStarted;
        if (typeof wfRec.stopReason === 'string' && wfRec.stopReason !== 'completed') error = asStr(wfRec.error) || wfRec.stopReason;
        else raw = parseStructured(wfRes);
      } finally { await run.dispose?.(); }
    } else {
      const sub = probeSubagentsService(ctx, spec.agent); mode = 'subagent_fallback'; workflowId = `subagent-${spec.prefix}-${randomUUID().slice(0, 8)}`;
      if (!sub?.startActivation) { explicitStarted = 0; error = 'workflowEngine and subagents unavailable; self-assessment forbidden'; }
      else {
        const isReal = Boolean(spec.agent?.session), parentDepth = spec.agent?.session?.header?.delegationDepth ?? 0, ac = new AbortController();
        const settled = await Promise.allSettled(spec.fallbackRoles.map(async (r) => {
          const act = await sub.startActivation!(isReal
            ? { provider: 'spawn', label: r.description, prompt: [{ type: 'text', text: r.prompt }], cwd: spec.cwd, parent: spec.agent!, signal: ac.signal, delivery: 'caller', maxDepth: parentDepth + 1 }
            : { ...(spec.agent ? { parent: spec.agent } : {}), name: r.name, description: r.description, prompt: r.prompt, cwd: spec.cwd, maxDepth: 0, readOnly: true });
          if (act == null) return null;
          const rec = asRec(act), id = asStr(rec.childId) || asStr(rec.agentId) || asStr(rec.id);
          if (id) { extraIds.push(id); deps.state.childPolicies.set(id, 'readonly'); const sid = dshAgentSessionId(spec.agent); if (sid) deps.state.childToRootSession.set(id, sid); }
          if (rec.result && typeof (rec.result as { then?: unknown }).then === 'function') {
            try { return await (rec.result as Promise<unknown>); } finally { await (rec as { dispose?: () => Promise<void> | void }).dispose?.(); }
          }
          return act;
        }));
        explicitStarted = settled.filter((s) => s.status === 'fulfilled' && s.value != null).length;
        raw = spec.mergeFallback(settled.map((s) => (s.status !== 'fulfilled' || s.value == null ? {} : parseStructured(s.value))));
      }
    }
  } catch (err) { error = err instanceof Error ? err.message : String(err); } finally { if (typeof offAgent === 'function') offAgent(); if (typeof offEv === 'function') offEv(); }
  const agentsStarted = typeof explicitStarted === 'number' ? Math.max(explicitStarted, spawned.size) : spawned.size;
  let meterDelta = 0;
  if (deps.meter) for (const id of new Set([...spawned, ...extraIds])) meterDelta += Math.max(0, deps.meter.getReadOnlyToolCount(id) - (baseCounts.get(id) ?? 0));
  return { workflowId, mode, raw, error, agentsStarted, readOnlyToolCalls: Math.max(eventReadOnlyCalls, meterDelta), readOnlyViolations };
}

type NormalizedAuditReport = Omit<AssessmentAuditReport, 'remediationTasks'> & { readonly remediationTasks?: readonly RemediationTaskItem[] };

function normalizeAuditReport(raw: Record<string, unknown>): NormalizedAuditReport {
  const requirementAudit: RequirementAuditItem[] = (Array.isArray(raw.requirementAudit) ? raw.requirementAudit : []).map((x) => { const r = asRec(x); const st = asStr(r.status); return { reqId: asStr(r.reqId), status: (VALID_STATUSES.has(st) ? st : 'MISSING') as RequirementAuditItem['status'], evidenceRef: asStr(r.evidenceRef), gap: asStr(r.gap) }; }).filter((i) => i.reqId.length > 0);
  const v = asStr(raw.verdict); const ev = asRec(raw.evidenceAudit); const ah = asRec(raw.architectureHealth); const ahSt = asStr(ah.status);
  const remediationTasks: RemediationTaskItem[] | undefined = Array.isArray(raw.remediationTasks) ? raw.remediationTasks.map((t) => { const r = asRec(t); const reason = asStr(r.reason); const pr = asStr(r.priority); return { title: asStr(r.title), ...(reason ? { reason } : {}), reqIds: Array.isArray(r.reqIds) ? (r.reqIds as unknown[]).map(String) : [], ...(pr === 'P0' || pr === 'P1' ? { priority: pr as 'P0' | 'P1' } : {}) }; }) : undefined;
  return {
    verdict: (VALID_VERDICTS.has(v) ? v : 'REMEDIATION_REQUIRED') as AssessVerdict, requirementAudit,
    ...(Object.keys(ev).length > 0 ? { evidenceAudit: { ...(typeof ev.allOraclesProvenAndFresh === 'boolean' ? { allOraclesProvenAndFresh: ev.allOraclesProvenAndFresh } : {}), ...(typeof ev.antiSlopClean === 'boolean' ? { antiSlopClean: ev.antiSlopClean } : {}), ...(Array.isArray(ev.blockingFindings) ? { blockingFindings: ev.blockingFindings.map(String) } : {}) } } : {}),
    ...(Object.keys(ah).length > 0 ? { architectureHealth: { ...(ahSt === 'CLEAN' || ahSt === 'WATCH' || ahSt === 'DEGRADED' ? { status: ahSt } : {}), ...(Array.isArray(ah.entropyRisks) ? { entropyRisks: ah.entropyRisks.map(String) } : {}), ...(Array.isArray(ah.duplicatePrimitives) ? { duplicatePrimitives: ah.duplicatePrimitives.map(String) } : {}) } } : {}),
    ...(Array.isArray(raw.planMandatedDefects) ? { planMandatedDefects: raw.planMandatedDefects.map(String) } : {}),
    ...(remediationTasks ? { remediationTasks } : {}),
  };
}

const makeSnap = (run: RunRecord, reqs: readonly RequirementRecord[], units: readonly WorkUnitRecord[], oracles: readonly OracleRecord[], remediationRounds: number, maxRemediationRounds: number, duplicateGapDetected: boolean): RunSnapshot => ({
  runId: run.runId, tier: run.tier, state: run.state, outcome: run.outcome, workspaceTreeEpoch: run.workspaceTreeEpoch, objectiveRevision: run.objectiveRevision, ultracodeClarified: run.ultracodeClarified, humanAmendAuthorized: false, activeUnitId: run.activeUnitId, activeUnitHasDiff: false, cleanWorkspace: true, backgroundWriters: 0, pendingFirewallRollbacks: 0, pendingAmendments: 0, unitsDoneSinceAssess: run.unitsDoneSinceAssess, remediationRounds, maxRemediationRounds, duplicateGapDetected, lastAssessEpoch: run.lastAssessEpoch, lastAssessVerdict: run.lastAssessVerdict, budget: { maxUsd: run.maxBudgetUsd, spentUsd: run.spentUsd, maxTokens: null, spentTokens: run.spentTokens, maxHours: run.maxHours, elapsedHours: 0 }, requirements: reqs, units, oracles, invariantEvidence: { controlPlaneOk: true, antiSlopOk: true, architectureOk: true, ledgerOk: true, attestationOk: false },
});

function pauseRun(store: SqliteStateStore, state: BerrycodeRuntimeState, run: RunRecord, reqs: readonly RequirementRecord[], units: readonly WorkUnitRecord[], oracles: readonly OracleRecord[], reason: PauseReason, nextRounds: number, maxRounds: number, duplicateGap: boolean, extra: Record<string, unknown> = {}): void {
  const ev: RunEvent | null = run.state === 'VERIFYING' ? { type: 'breaker_or_redline', reason } : run.state === 'EXECUTING' ? { type: 'pause_or_stop', reason } : run.state === 'SCOPING' ? { type: 'pause_scoping', reason } : null;
  state.pauseReasons.set(run.runId, reason);
  if (!ev) return;
  const tr = transitionRun(makeSnap(run, reqs, units, oracles, nextRounds, maxRounds, duplicateGap), ev);
  if (tr.ok) store.runInShortTx((tx) => { tx.updateRunState(run.runId, tr.to, tr.outcome); tx.appendEvent(run.runId, 'transition', JSON.stringify({ event: tr.event, from: tr.from, to: tr.to, reason, pauseReason: reason, ...extra })); });
}

function getLastGapSignature(state: BerrycodeRuntimeState, store: SqliteStateStore, runId: string): string | null {
  const cached = HOST_MEM.get(state)?.lastGapSigs.get(runId); if (cached) return cached;
  for (const ev of [...store.listEvents(runId)].reverse()) {
    if (ev.kind === 'amendment') return null;
    if (ev.kind !== 'assessment') continue;
    try { const p = JSON.parse(ev.payloadJson) as Record<string, unknown>; if (p.mode !== 'deterministic_fast_path' && typeof p.verdict === 'string' && CLEAN_VERDICTS.has(p.verdict as AssessVerdict)) return null; if (typeof p.gapSignature === 'string' && p.gapSignature) return p.gapSignature; } catch { /* ignore */ }
  }
  return null;
}

/** 宿主直调前置调研 Workflow（3 路只读 + 1 路汇总；无 workflowEngine 时降级 3 并发只读 subagents）。 */
export async function runHostPreflightWorkflow(ctx: DshContext, deps: WorkflowGateDeps, input: PreflightWorkflowInput): Promise<PreflightGateOutcome> {
  const objective = input.objective ?? (deps.store ?? deps.state.stores.get(input.workspaceRoot))?.runInShortTx((tx) => tx.getRun(input.runId)?.currentObjective) ?? '';
  const exec = await executeHostAudit(ctx, deps, {
    prefix: 'preflight', script: PREFLIGHT_WORKFLOW_SCRIPT, meta: PREFLIGHT_WORKFLOW_META, cwd: input.workspaceRoot, args: { runId: input.runId, workspaceRoot: input.workspaceRoot, objective }, ...(input.agent ? { agent: input.agent } : {}),
    fallbackRoles: (['codebase-mapper', 'requirement-decomposer', 'ambiguity-triager'] as const).map((name) => ({ name, description: `Preflight ${name}`, prompt: `READ-ONLY ${name} for ${objective}` })),
    mergeFallback: (parts) => ({ codebaseSummary: parts.map((p) => asStr(p.codebaseSummary || p.summary)).filter(Boolean).join('\n'), candidateRequirements: parts.flatMap((p) => (Array.isArray(p.candidateRequirements) ? p.candidateRequirements : [])), autoResolvedDecisions: parts.flatMap((p) => (Array.isArray(p.autoResolvedDecisions) ? p.autoResolvedDecisions : [])), blockingQuestions: parts.flatMap((p) => (Array.isArray(p.blockingQuestions) ? p.blockingQuestions : [])) }),
  });
  if (exec.error || exec.agentsStarted < 3 || exec.readOnlyViolations > 0) return { ok: false, errorCode: 'SHELL_WORKFLOW_REJECTED', detail: exec.error ?? `Preflight P1 failed: agentsStarted=${exec.agentsStarted}, readOnlyViolations=${exec.readOnlyViolations}`, workflowId: exec.workflowId, agentsStarted: exec.agentsStarted };
  const blockingQuestions = (Array.isArray(exec.raw.blockingQuestions) ? exec.raw.blockingQuestions : []).slice(0, 8) as BlockingQuestion[];
  const report: PreflightReport = { codebaseSummary: asStr(exec.raw.codebaseSummary), candidateRequirements: (Array.isArray(exec.raw.candidateRequirements) ? exec.raw.candidateRequirements : []) as PreflightReport['candidateRequirements'], autoResolvedDecisions: (Array.isArray(exec.raw.autoResolvedDecisions) ? exec.raw.autoResolvedDecisions : []) as PreflightReport['autoResolvedDecisions'], blockingQuestions };
  deps.state.preflightReceipts.set(input.runId, { runId: input.runId, workflowId: exec.workflowId, blockingQuestionCount: blockingQuestions.length, autoResolvedDecisions: report.autoResolvedDecisions, completedAt: (deps.now ?? Date.now)() });
  return { ok: true, workflowId: exec.workflowId, mode: exec.mode, report, codebaseSummary: report.codebaseSummary, blockingQuestions, agentsStarted: exec.agentsStarted };
}

/** 分层检查点路由 + 宿主直调进度评估 Workflow + 四重物理证明（P1–P4）+ 跨轮返工熔断。 */
export async function runHostAssessmentWorkflow(ctx: DshContext, deps: WorkflowGateDeps, input: AssessmentWorkflowInput): Promise<AssessGateOutcome> {
  const fail = (mode: WorkflowExecMode, escalated: boolean, workflowId: string, errorCode: BerryErrorCode, detail: string, envelope?: AttestationEnvelope): AssessGateOutcome => ({ ok: false, checkpoint: input.checkpoint, mode, escalated, workflowId, verdict: 'REMEDIATION_REQUIRED', errorCode, detail, ...(envelope ? { envelope } : {}) });
  const store = deps.store ?? deps.state.stores.get(input.workspaceRoot);
  if (!store) return fail('workflow', false, '', 'GUARD_BLOCKED', 'State store not found');
  const sentinel = store.assertIntegritySentinel(); if (!sentinel.ok) return fail('workflow', false, '', 'CONTROL_PLANE_TAMPERED', sentinel.detail);
  const snap = store.runInShortTx((tx) => ({ run: tx.getRun(input.runId), reqs: tx.listRequirements(input.runId), units: tx.listUnits(input.runId), oracles: tx.listOracles(input.runId) }));
  if (!snap.run) return fail('workflow', false, '', 'GUARD_BLOCKED', `Run ${input.runId} not found`);
  const { run, reqs, units, oracles } = snap;
  const activeReqs = reqs.filter((r) => r.status === 'active'); const liveOracles = oracles.filter((o) => o.proofStatus !== 'retired');
  const isFast = FAST_CHECKPOINTS.has(input.checkpoint);
  const hasStale = liveOracles.some((o) => o.proofStatus === 'stale_by_ripple' || (o.proofStatus === 'proven' && (o.provenEpoch === null || o.provenEpoch < o.dirtyEpoch)));
  const drift = input.recoveryDrift === true || (input.checkpoint === 'recovery' && Boolean(await deps.checkRecoveryDrift?.(input.workspaceRoot)));
  const escalated = isFast && (hasStale || run.unitsDoneSinceAssess >= 12 || (input.affectedSlices ?? 0) >= 2 || drift);
  if (isFast && !escalated) {
    const workflowId = `deterministic-${input.checkpoint}-${run.workspaceTreeEpoch}-${randomUUID().slice(0, 6)}`;
    const hasSketch = units.some((u) => u.kind === 'slice' && u.isSketch && u.status !== 'retired' && u.status !== 'done');
    const verdict: AssessVerdict = hasSketch && !units.some((u) => u.status === 'pending' || u.status === 'in_progress' || u.status === 'verifying') ? 'REFINE_NEXT_SLICE' : 'CONTINUE';
    store.updateRunFields(run.runId, { unitsDoneSinceAssess: 0, lastAssessEpoch: run.workspaceTreeEpoch, lastAssessVerdict: verdict, lastAssessWorkflowId: workflowId });
    logAssess(store, run.runId, { checkpoint: input.checkpoint, mode: 'deterministic_fast_path', escalated: false, workflowId, verdict, epoch: run.workspaceTreeEpoch });
    return { ok: true, checkpoint: input.checkpoint, mode: 'deterministic_fast_path', escalated: false, workflowId, verdict, paused: false, remediationRounds: run.remediationRounds, envelope: { workflowId, mode: 'deterministic_fast_path', minAgents: 0, agentsStarted: 0, readOnlyViolations: 0, readOnlyToolCalls: 0, p1AgentsOk: true, p2ToolEvidenceOk: true, p3TruthOverridden: false, p4DiskEvidenceOk: true, failures: [] } };
  }
  const reuseCatalog = input.reuseCatalog ?? deps.state.reuseCatalogs.get(run.runId);
  const priorRulings = store.listLedgerNotes(input.workspaceRoot, 'ruling_precedent');
  const pendingSketchSlices = units.filter((u) => u.kind === 'slice' && u.isSketch && u.status !== 'retired' && u.status !== 'done');
  const concreteReqIds = new Set(units.filter((u) => u.status !== 'retired' && !(u.kind === 'slice' && u.isSketch)).flatMap((u) => u.reqIds));
  const deferredSketchReqs = input.checkpoint === 'slice_closeout' && pendingSketchSlices.length > 0 ? new Set(pendingSketchSlices.flatMap((s) => s.reqIds).filter((id) => !concreteReqIds.has(id))) : new Set<string>();
  const scopedReqs = deferredSketchReqs.size > 0 ? activeReqs.filter((r) => !deferredSketchReqs.has(r.reqId)) : activeReqs;
  const scopedOracles = deferredSketchReqs.size > 0 ? liveOracles.filter((o) => o.reqIds.length === 0 || !o.reqIds.every((id) => deferredSketchReqs.has(id))) : liveOracles;
  const wfArgs = { runId: run.runId, checkpoint: input.checkpoint, workspaceRoot: input.workspaceRoot, workspaceTreeEpoch: run.workspaceTreeEpoch, remediationRound: run.remediationRounds, requirements: scopedReqs, oracles: scopedOracles, units, priorRulings, ...(pendingSketchSlices.length > 0 ? { pendingSketchSlices: pendingSketchSlices.map((s) => s.unitId) } : {}), ...(reuseCatalog ? { reuseCatalog } : {}) };
  const exec = await executeHostAudit(ctx, deps, {
    prefix: 'assess', script: ASSESSMENT_WORKFLOW_SCRIPT, meta: ASSESSMENT_WORKFLOW_META, cwd: input.workspaceRoot, args: wfArgs, ...(input.agent ? { agent: input.agent } : {}),
    fallbackRoles: [{ name: 'requirement-100pct-auditor', description: 'Audit requirements 100%', prompt: `READ-ONLY requirement-100pct-auditor ${JSON.stringify(wfArgs)}` }, { name: 'evidence-architecture-examiner', description: 'Audit evidence & architecture', prompt: `READ-ONLY evidence-architecture-examiner ${JSON.stringify(wfArgs)}` }],
    mergeFallback: ([p1 = {}, p2 = {}]) => ({ ...p2, ...p1, ...(p2.evidenceAudit ? { evidenceAudit: p2.evidenceAudit } : {}), ...(p2.architectureHealth ? { architectureHealth: p2.architectureHealth } : {}), ...(p2.planMandatedDefects ? { planMandatedDefects: p2.planMandatedDefects } : {}), ...(p2.remediationTasks ? { remediationTasks: p2.remediationTasks } : {}) }),
  });
  if (exec.error) return fail(exec.mode, escalated, exec.workflowId, 'SHELL_WORKFLOW_REJECTED', exec.error);
  const report = normalizeAuditReport(exec.raw);
  const att = verifyAttestationEnvelope({ workflowId: exec.workflowId, mode: exec.mode, repoRoot: input.workspaceRoot, minAgents: 2, agentsStarted: exec.agentsStarted, readOnlyViolations: exec.readOnlyViolations, readOnlyToolCalls: exec.readOnlyToolCalls, activeReqs: scopedReqs, oracles: deferredSketchReqs.size > 0 ? scopedOracles : oracles, report });
  if (!att.ok) { logAssess(store, run.runId, { checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, ok: false, errorCode: att.errorCode, detail: att.detail, epoch: run.workspaceTreeEpoch }); return fail(exec.mode, escalated, exec.workflowId, att.errorCode, att.detail, att.envelope); }
  const mem = getHostMem(deps.state); const remTasks = report.remediationTasks ?? []; const maxRounds = deps.maxRemediationRounds ?? 3;
  if (att.verdict === 'REMEDIATION_REQUIRED') {
    if ((input.checkpoint === 'amendment' && run.state === 'SCOPING') || (input.checkpoint === 'recovery' && report.verdict === 'CONTINUE' && remTasks.length === 0 && units.some((u) => u.status === 'pending' || u.status === 'in_progress' || u.status === 'verifying'))) {
      store.updateRunFields(run.runId, { lastAssessEpoch: run.workspaceTreeEpoch, lastAssessVerdict: 'REMEDIATION_REQUIRED', lastAssessWorkflowId: exec.workflowId });
      logAssess(store, run.runId, { checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, ok: true, verdict: 'REMEDIATION_REQUIRED', advisory: true, remediationRounds: run.remediationRounds, paused: false, epoch: run.workspaceTreeEpoch });
      return { ok: true, checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, verdict: 'REMEDIATION_REQUIRED', paused: false, remediationRounds: run.remediationRounds, ...(remTasks.length > 0 ? { remediationTasks: remTasks } : {}), report, truth: att.truth, envelope: att.envelope };
    }
    const gapSig = computeGapSignature(report.requirementAudit); const prevSig = getLastGapSignature(deps.state, store, run.runId);
    const nextRounds = run.remediationRounds + 1;
    const duplicateGap = prevSig !== null && gapSig === prevSig; const tripped = nextRounds >= maxRounds || duplicateGap;
    mem.lastGapSigs.set(run.runId, gapSig); const finalVerdict: AssessVerdict = tripped ? 'PAUSE_FOR_HUMAN' : 'REMEDIATION_REQUIRED';
    store.updateRunFields(run.runId, { remediationRounds: nextRounds, lastAssessEpoch: run.workspaceTreeEpoch, lastAssessVerdict: finalVerdict, lastAssessWorkflowId: exec.workflowId });
    let outTasks: readonly RemediationTaskItem[] = remTasks; let remUnitIds: readonly string[] = [];
    if (tripped) {
      pauseRun(store, deps.state, run, reqs, units, oracles, 'REMEDIATION_LIMIT_REACHED', nextRounds, maxRounds, duplicateGap, { gapSignature: gapSig, duplicateGap, remediationRounds: nextRounds, maxRemediationRounds: maxRounds });
    } else {
      const auditedIds = new Set(auditTargets({ requirements: scopedReqs }).map((r) => r.reqId));
      const activeNgIds = new Set(scopedReqs.filter((r) => r.kind === 'NG').map((r) => r.reqId));
      const ngOracleReqIds = new Set(scopedOracles.filter((o) => o.proofStatus !== 'proven' || o.provenEpoch === null || o.provenEpoch < o.dirtyEpoch).flatMap((o) => o.reqIds).filter((id) => activeNgIds.has(id)));
      const gapReqIds = [...new Set([...att.truth.uncoveredReqIds, ...report.requirementAudit.filter((i) => i.status !== 'VERIFIED_100').map((i) => i.reqId)].filter((id) => auditedIds.has(id)))];
      const fallbackReqIds = gapReqIds.length > 0 ? [...new Set([...gapReqIds, ...ngOracleReqIds])] : [...new Set([...auditedIds, ...ngOracleReqIds])];
      const persistTasks: readonly RemediationTaskItem[] = remTasks.length > 0 ? remTasks
        : run.state === 'VERIFYING' ? [{ title: `Resolve assessment gaps: ${(att.truth.blockingGaps[0] ?? 'remediation required').slice(0, 120)}`, reason: att.truth.blockingGaps.join('; ').slice(0, 400), reqIds: fallbackReqIds, priority: 'P0' as const }] : [];
      outTasks = persistTasks;
      if (persistTasks.length > 0) {
        const baseSeq = units.reduce((m, u) => Math.max(m, u.seq), 0);
        const remUnits = persistTasks.map((t, idx) => {
          const bound = [...new Set(t.reqIds.filter((id) => auditedIds.has(id) || ngOracleReqIds.has(id)))];
          const reqIds = bound.some((id) => auditedIds.has(id)) ? bound : [...new Set([...fallbackReqIds, ...bound])];
          return { unitId: `rem-${run.runId}-${run.workspaceTreeEpoch}-${nextRounds}-${idx}-${randomUUID().slice(0, 6)}`, parentId: null, kind: 'task' as const, seq: baseSeq + idx + 1, wave: 1, isSketch: false, title: t.title || `Remediation task ${idx + 1}`, scopeSummary: t.reason ?? '', reqIds, dependsOn: [] as readonly string[], allowedWriteGlobs: [] as readonly string[], revisionBound: run.objectiveRevision, retryRung: 0, status: 'pending' as const, commitSha: null };
        });
        store.upsertUnits(run.runId, remUnits);
        remUnitIds = remUnits.map((u) => u.unitId);
        if (run.state === 'VERIFYING') {
          const tr = transitionRun(makeSnap(run, reqs, [...units, ...remUnits], oracles, nextRounds, maxRounds, false), { type: 'retry_or_advance', mode: 'advance' });
          if (tr.ok) store.runInShortTx((tx) => { tx.updateRunState(run.runId, tr.to, tr.outcome); tx.appendEvent(run.runId, 'transition', JSON.stringify({ event: tr.event, from: tr.from, to: tr.to, reason: 'REMEDIATION_REQUIRED', remediationRounds: nextRounds, remediationUnits: remUnitIds })); });
        }
      }
    }
    logAssess(store, run.runId, { checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, ok: true, verdict: finalVerdict, gapSignature: gapSig, duplicateGap, remediationRounds: nextRounds, paused: tripped, epoch: run.workspaceTreeEpoch });
    return { ok: true, checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, verdict: finalVerdict, paused: tripped, ...(tripped ? { pauseReason: 'REMEDIATION_LIMIT_REACHED' as const } : {}), remediationRounds: nextRounds, gapSignature: gapSig, ...(outTasks.length > 0 ? { remediationTasks: outTasks } : {}), ...(remUnitIds.length > 0 ? { remediationUnitIds: remUnitIds } : {}), report, truth: att.truth, envelope: att.envelope };
  }
  if (att.verdict === 'PAUSE_FOR_HUMAN') {
    store.updateRunFields(run.runId, { lastAssessEpoch: run.workspaceTreeEpoch, lastAssessVerdict: 'PAUSE_FOR_HUMAN', lastAssessWorkflowId: exec.workflowId });
    pauseRun(store, deps.state, run, reqs, units, oracles, 'HUMAN_PAUSE', run.remediationRounds, maxRounds, false);
    logAssess(store, run.runId, { checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, ok: true, verdict: 'PAUSE_FOR_HUMAN', paused: true, pauseReason: 'HUMAN_PAUSE', epoch: run.workspaceTreeEpoch });
    return { ok: true, checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, verdict: 'PAUSE_FOR_HUMAN', paused: true, pauseReason: 'HUMAN_PAUSE', remediationRounds: run.remediationRounds, ...(remTasks.length > 0 ? { remediationTasks: remTasks } : {}), report, truth: att.truth, envelope: att.envelope };
  }
  const partialSlice = input.checkpoint === 'slice_closeout' && pendingSketchSlices.length > 0;
  const finalVerdict: AssessVerdict = partialSlice && att.verdict === 'READY_FOR_100PCT_CLOSEOUT' ? 'REFINE_NEXT_SLICE' : att.verdict, clean = CLEAN_VERDICTS.has(finalVerdict);
  if (clean) {
    mem.lastGapSigs.delete(run.runId); if (!partialSlice) recordAttestedWorkflowId(deps.state, run.runId, exec.workflowId);
    if (input.checkpoint === 'slice_closeout') {
      const doneSlices = units.filter((u) => { const kids = u.kind === 'slice' && u.status === 'verifying' ? units.filter((c) => c.parentId === u.unitId && c.kind === 'task' && c.status !== 'retired') : []; return kids.length > 0 && kids.every((c) => c.status === 'done'); }).map((u) => ({ ...u, status: 'done' as const }));
      if (doneSlices.length > 0) store.upsertUnits(run.runId, doneSlices);
    }
  }
  store.updateRunFields(run.runId, { ...(clean ? { remediationRounds: 0, unitsDoneSinceAssess: 0 } : {}), lastAssessEpoch: run.workspaceTreeEpoch, lastAssessVerdict: finalVerdict, lastAssessWorkflowId: exec.workflowId });
  logAssess(store, run.runId, { checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, ok: true, verdict: finalVerdict, epoch: run.workspaceTreeEpoch });
  return { ok: true, checkpoint: input.checkpoint, mode: exec.mode, escalated, workflowId: exec.workflowId, verdict: finalVerdict, paused: false, remediationRounds: clean ? 0 : run.remediationRounds, report, truth: att.truth, envelope: att.envelope };
}
