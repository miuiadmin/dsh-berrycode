/**
 * UltraCode 宿主直调 Workflow 门禁、四重物理证明（P1–P4）与跨轮返工熔断（Layer 2；docs/ULTRACODE_SPEC.md §3–§4）。
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import {
  auditTargets,
  computeGapSignature,
  PREFLIGHT_DISCOVERY_LIST_MAX_ITEMS,
  transitionRun,
  verifyAssessmentTruth,
  type AssessmentAuditReport,
  type AssessVerdict,
  type BerryErrorCode,
  type OracleRecord,
  type PauseReason,
  type RequirementAuditItem,
  type RequirementRecord,
  type RunEvent,
  type RunRecord,
  type TruthVerification,
  type WorkUnitRecord,
} from '@berrycode/core';
import { resolveSafePath, type SqliteStateStore } from '@berrycode/engines';
import {
  probeSubagentsService,
  probeWorkflowEngine,
  READ_ONLY_AUDIT_TOOLS,
  TOOL_EVENT_TYPES,
  type SessionEventMeter,
} from '../capabilities.js';
import {
  dshAgentParentId,
  dshAgentSessionId,
  disposeDsh,
  unwrapDshAgent,
  type DshAgent,
  type DshAgentEventArg,
  type DshContext,
  type DshDisposable,
  type DshPluginConfig,
  type DshSessionEvent,
} from '../dsh-types.js';
import { asRec, asStr, buildRunSnapshot, type BerrycodeRuntimeState } from '../service.js';
import { fenceUntrusted } from '../untrusted-fence.js';
import { resolveCurrentSliceId, resolveRemediationWriteGlobs } from '../v2-enforcement.js';
import {
  belongsToAuditParent,
  buildCompactBaseDiffStat,
  collectAuditReadTotals,
  evaluateP2ReadEvidence,
  resolveWorkflowAuditorRoutes,
  verifyDiskLineAndSymbol,
} from './v2-assess-helpers.js';
import {
  ASSESSMENT_ROLE_SPECS,
  ASSESSMENT_WORKFLOW_META,
  ASSESSMENT_WORKFLOW_SCRIPT,
  PREFLIGHT_ROLE_SPECS,
  PREFLIGHT_WORKFLOW_META,
  PREFLIGHT_WORKFLOW_SCRIPT,
  projectAssessmentRolePayloads,
  type AssessCheckpoint,
  type AuditRoleSpec,
  type BlockingQuestion,
  type PreflightReport,
} from './workflow-templates.js';
import { clearPendingReadonlySpawn, markPendingReadonlySpawn, withPendingReadonlySpawn } from './workflow-readonly-surface.js';
import { restrictReadonlyChildOnce } from './tool-surface-restrict.js';

export type WorkflowExecMode = 'workflow' | 'subagent_fallback' | 'deterministic_fast_path';

export interface AttestationEnvelope {
  readonly workflowId: string;
  readonly mode: WorkflowExecMode;
  readonly minAgents: number;
  readonly agentsStarted: number;
  readonly readOnlyViolations: number;
  readonly readOnlyToolCalls: number;
  readonly p1AgentsOk: boolean;
  readonly p2ToolEvidenceOk: boolean;
  readonly p3TruthOverridden: boolean;
  readonly p4DiskEvidenceOk: boolean;
  readonly failures: readonly string[];
}

export interface EvidenceRefCheckResult {
  readonly ok: boolean;
  readonly failures: readonly string[];
}

export interface VerifyAttestationInput {
  readonly workflowId: string;
  readonly mode?: 'workflow' | 'subagent_fallback';
  readonly repoRoot: string;
  readonly minAgents: number;
  readonly minReadAgents?: number;
  readonly roles?: readonly AuditRoleSpec[];
  readonly agentsStarted: number;
  readonly readOnlyViolations: number;
  readonly readOnlyToolCalls: number;
  readonly perAgentReadCounts?: readonly number[];
  readonly activeReqs: readonly RequirementRecord[];
  readonly oracles: readonly OracleRecord[];
  readonly report: AssessmentAuditReport;
  readonly workspaceTreeEpoch?: number;
}

export type AttestationVerificationResult =
  | {
      readonly ok: true;
      readonly verdict: AssessVerdict;
      readonly truth: TruthVerification;
      readonly envelope: AttestationEnvelope;
    }
  | {
      readonly ok: false;
      readonly errorCode: 'SHELL_WORKFLOW_REJECTED';
      readonly detail: string;
      readonly verdict: 'REMEDIATION_REQUIRED';
      readonly truth: TruthVerification;
      readonly envelope: AttestationEnvelope;
    };

export interface WorkflowGateDeps {
  readonly state: BerrycodeRuntimeState;
  readonly store?: SqliteStateStore;
  readonly meter?: SessionEventMeter;
  readonly config?: DshPluginConfig;
  readonly maxRemediationRounds?: number;
  readonly now?: () => number;
  readonly checkRecoveryDrift?: (workspaceRoot: string) => Promise<boolean> | boolean;
}

export interface PreflightWorkflowInput {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly objective?: string;
  readonly agent?: DshAgent;
}

export interface AssessmentWorkflowInput {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly checkpoint: AssessCheckpoint;
  readonly agent?: DshAgent;
  readonly affectedSlices?: number;
  readonly recoveryDrift?: boolean;
  readonly reuseCatalog?: string;
}

export type PreflightGateOutcome =
  | {
      readonly ok: true;
      readonly workflowId: string;
      readonly mode: 'workflow' | 'subagent_fallback';
      readonly report: PreflightReport;
      readonly codebaseSummary: string;
      readonly blockingQuestions: readonly BlockingQuestion[];
      readonly agentsStarted: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: 'SHELL_WORKFLOW_REJECTED';
      readonly detail: string;
      readonly workflowId: string;
      readonly agentsStarted: number;
    };

export interface RemediationTaskItem {
  readonly title: string;
  readonly reason?: string;
  readonly reqIds: readonly string[];
  readonly priority?: 'P0' | 'P1';
  readonly suggestedWriteGlobs?: readonly string[];
}

export type AssessGateOutcome =
  | {
      readonly ok: true;
      readonly checkpoint: AssessCheckpoint;
      readonly mode: WorkflowExecMode;
      readonly escalated: boolean;
      readonly workflowId: string;
      readonly verdict: AssessVerdict;
      readonly paused: boolean;
      readonly pauseReason?: PauseReason;
      readonly remediationRounds: number;
      readonly gapSignature?: string;
      readonly remediationTasks?: readonly RemediationTaskItem[];
      readonly remediationUnitIds?: readonly string[];
      readonly report?: AssessmentAuditReport;
      readonly truth?: TruthVerification;
      readonly envelope: AttestationEnvelope;
    }
  | {
      readonly ok: false;
      readonly checkpoint: AssessCheckpoint;
      readonly mode: WorkflowExecMode;
      readonly escalated: boolean;
      readonly workflowId: string;
      readonly verdict: 'REMEDIATION_REQUIRED';
      readonly errorCode: BerryErrorCode;
      readonly detail: string;
      readonly envelope?: AttestationEnvelope;
    };

interface HostGateMem {
  readonly attestedIds: Map<string, Set<string>>;
  readonly lastGapSigs: Map<string, string>;
}

const ASSESS_GATE_MEM_SYMBOL = Symbol.for('dsh-berrycode.assessGateMem');
type StateWithGateMem = BerrycodeRuntimeState & { [ASSESS_GATE_MEM_SYMBOL]?: HostGateMem };
const FAST_CHECKPOINTS = new Set<AssessCheckpoint>(['periodic', 'amendment', 'recovery']);
const CLEAN_VERDICTS = new Set<AssessVerdict>([
  'CONTINUE',
  'REFINE_NEXT_SLICE',
  'READY_FOR_100PCT_CLOSEOUT',
]);
const VALID_VERDICTS = new Set<string>([
  'CONTINUE',
  'REFINE_NEXT_SLICE',
  'REMEDIATION_REQUIRED',
  'READY_FOR_100PCT_CLOSEOUT',
  'PAUSE_FOR_HUMAN',
]);
const VALID_STATUSES = new Set<string>(['VERIFIED_100', 'PARTIAL', 'MISSING', 'DRIFTED']);
const EVIDENCE_REF_RE = /^(.+):(\d+)$/;

function getHostMem(s: BerrycodeRuntimeState): HostGateMem {
  const rec = s as StateWithGateMem;
  let m = rec[ASSESS_GATE_MEM_SYMBOL];
  if (!m) {
    m = { attestedIds: new Map(), lastGapSigs: new Map() };
    rec[ASSESS_GATE_MEM_SYMBOL] = m;
    s.onRunCleared((id) => {
      m!.attestedIds.delete(id);
      m!.lastGapSigs.delete(id);
    });
  }
  return m;
}

function logAssess(
  store: SqliteStateStore,
  runId: string,
  payload: Record<string, unknown>,
): void {
  store.runInShortTx((tx) => {
    tx.appendEvent(runId, 'assessment', JSON.stringify(payload));
  });
}

function parseStructured(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return asRec(JSON.parse(raw));
    } catch {
      return { summary: raw };
    }
  }
  if (Array.isArray(raw)) {
    const txt = raw
      .filter(
        (b): b is { type?: unknown; text?: unknown } =>
          typeof b === 'object' &&
          b !== null &&
          (b as { type?: unknown }).type === 'text' &&
          typeof (b as { text?: unknown }).text === 'string',
      )
      .map((b) => b.text as string)
      .join('\n')
      .trim();
    return txt ? parseStructured(txt) : {};
  }
  const r = asRec(raw);
  const nested = r.structured ?? r.value ?? r.result ?? r.output;
  return nested !== undefined ? parseStructured(nested) : r;
}

function recordAttestedWorkflowId(
  state: BerrycodeRuntimeState,
  runId: string,
  workflowId: string,
): void {
  if (!workflowId || workflowId.startsWith('deterministic-')) return;
  const mem = getHostMem(state);
  const ids = mem.attestedIds.get(runId) ?? new Set<string>();
  ids.add(workflowId);
  mem.attestedIds.set(runId, ids);
}

/** 通用 workflow 工具隔离：仅由宿主直调 runHostAssessmentWorkflow 且通过证明的 workflowId 返回 true。 */
export const isHostAttestedWorkflowId = (
  state: BerrycodeRuntimeState,
  runId: string,
  workflowId: string,
): boolean =>
  Boolean(workflowId) &&
  !workflowId.startsWith('deterministic-') &&
  ((state as StateWithGateMem)[ASSESS_GATE_MEM_SYMBOL]?.attestedIds.get(runId)?.has(workflowId) ?? false);

export const clearRunGapSignature = (state: BerrycodeRuntimeState, runId: string): void => {
  (state as StateWithGateMem)[ASSESS_GATE_MEM_SYMBOL]?.lastGapSigs.delete(runId);
};

/** P4：校验每条 VERIFIED_100 的 evidenceRef（path:line）在仓内真实存在且 1 <= line <= fileLineCount。 */
export function verifyEvidenceRefsOnDisk(
  repoRoot: string,
  items: readonly RequirementAuditItem[],
): EvidenceRefCheckResult {
  const failures: string[] = [];
  const lineCounts = new Map<string, number>();

  for (const item of items) {
    if (item.status !== 'VERIFIED_100') continue;
    const ref = item.evidenceRef?.trim() ?? '';
    const m = EVIDENCE_REF_RE.exec(ref);
    const rawPath = m?.[1]?.trim() ?? '';
    const line = m?.[2] ? Number(m[2]) : 0;
    if (!rawPath || !Number.isSafeInteger(line) || line < 1) {
      failures.push(`P4: ${item.reqId} invalid evidenceRef "${ref}"`);
      continue;
    }
    const safe = resolveSafePath(repoRoot, rawPath);
    if (!safe.insideRepo || safe.nestedSubmodule) {
      failures.push(`P4: ${item.reqId} escapes repoRoot "${rawPath}"`);
      continue;
    }
    let count = lineCounts.get(safe.resolvedPath);
    if (count === undefined) {
      try {
        if (!statSync(safe.resolvedPath).isFile()) {
          failures.push(`P4: ${item.reqId} not a file "${rawPath}"`);
          continue;
        }
        const text = readFileSync(safe.resolvedPath, 'utf8');
        count = text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
        lineCounts.set(safe.resolvedPath, count);
      } catch {
        failures.push(`P4: ${item.reqId} file not found "${rawPath}"`);
        continue;
      }
    }
    const lineErr = verifyDiskLineAndSymbol(
      safe.resolvedPath,
      rawPath,
      line,
      count,
      item.evidenceSymbol,
      item.reqId,
    );
    if (lineErr) failures.push(lineErr);
  }
  return { ok: failures.length === 0, failures };
}

/** 四重物理证明（P1–P4）：P1/P2/P4 失败一律 SHELL_WORKFLOW_REJECTED；P3 按 SQLite 真相覆写 verdict。 */
export function verifyAttestationEnvelope(
  input: VerifyAttestationInput,
): AttestationVerificationResult {
  const failures: string[] = [];
  const p1AgentsOk = input.agentsStarted >= input.minAgents && input.readOnlyViolations === 0;
  if (input.agentsStarted < input.minAgents) {
    failures.push(`P1: agentsStarted=${input.agentsStarted} < ${input.minAgents}`);
  }
  if (input.readOnlyViolations > 0) {
    failures.push(`P1: readOnlyViolations=${input.readOnlyViolations}`);
  }
  const p2 = evaluateP2ReadEvidence({
    minAgents: input.minAgents,
    ...(input.minReadAgents !== undefined ? { minReadAgents: input.minReadAgents } : {}),
    ...(input.roles ? { roles: input.roles } : {}),
    readOnlyToolCalls: input.readOnlyToolCalls,
    ...(input.perAgentReadCounts ? { perAgentReadCounts: input.perAgentReadCounts } : {}),
  });
  const p2ToolEvidenceOk = p2.ok;
  if (p2.failure) failures.push(p2.failure);

  const truth = verifyAssessmentTruth(
    input.activeReqs,
    input.oracles,
    input.report,
    input.workspaceTreeEpoch ?? 0,
  );
  const p4 = verifyEvidenceRefsOnDisk(input.repoRoot, input.report.requirementAudit);
  if (!p4.ok) failures.push(...p4.failures);

  const envelope: AttestationEnvelope = {
    workflowId: input.workflowId,
    mode: input.mode ?? 'workflow',
    minAgents: input.minAgents,
    agentsStarted: input.agentsStarted,
    readOnlyViolations: input.readOnlyViolations,
    readOnlyToolCalls: input.readOnlyToolCalls,
    p1AgentsOk,
    p2ToolEvidenceOk,
    p3TruthOverridden: truth.overridden,
    p4DiskEvidenceOk: p4.ok,
    failures,
  };
  if (!p1AgentsOk || !p2ToolEvidenceOk || !p4.ok) {
    return {
      ok: false,
      errorCode: 'SHELL_WORKFLOW_REJECTED',
      detail: failures.join('; '),
      verdict: 'REMEDIATION_REQUIRED',
      truth,
      envelope,
    };
  }
  return { ok: true, verdict: truth.verdict, truth, envelope };
}

interface AuditSpec {
  readonly prefix: string;
  readonly script: string;
  readonly meta: { readonly name: string; readonly description: string };
  readonly args: Record<string, unknown>;
  readonly cwd: string;
  readonly agent?: DshAgent;
  readonly fallbackRoles: readonly {
    readonly name: string;
    readonly description: string;
    readonly prompt: string;
  }[];
  readonly mergeFallback: (parts: readonly Record<string, unknown>[]) => Record<string, unknown>;
}

interface AuditTelemetry {
  readonly spawned: Set<string>;
  readonly spawnedSids: Set<string>;
  readonly baseCounts: Map<string, number>;
  readonly seenCalls: Set<string>;
  readonly callNames: Map<string, string>;
  readonly extraIds: string[];
  readonly perAgentReads: Map<string, number>;
  eventReadOnlyCalls: number;
  readOnlyViolations: number;
}

function firstStr(values: readonly unknown[]): string {
  for (const v of values) {
    const s = asStr(v);
    if (s) return s;
  }
  return '';
}

function isAuditEventError(
  rawEv: DshSessionEvent,
  data: Record<string, unknown> | undefined,
  msg: Record<string, unknown>,
): boolean {
  return (
    rawEv.status === 'denied' ||
    rawEv.status === 'error' ||
    data?.isError === true ||
    msg.isError === true ||
    Boolean(data?.error)
  );
}

function isBlockedReadOnlyViolation(
  rawEv: DshSessionEvent,
  data: Record<string, unknown> | undefined,
  errObj: Record<string, unknown>,
  tool: string,
): boolean {
  const fwBlocked = asStr(errObj.code) === 'FIREWALL_BLOCKED' && (!tool || !READ_ONLY_AUDIT_TOOLS.has(tool));
  const deniedRo = rawEv.status === 'denied' && data?.policy === 'readonly';
  return fwBlocked || deniedRo;
}

function resolveAuditToolAndCallId(
  tel: AuditTelemetry,
  rawEv: DshSessionEvent,
  data: Record<string, unknown> | undefined,
  msg: Record<string, unknown>,
): { readonly cid: string; readonly tool: string } {
  const cid = firstStr([msg.toolCallId, data?.callId, data?.toolCallId, data?.token]);
  const cachedTool = cid ? (tel.callNames.get(cid) ?? '') : '';
  const tool = firstStr([rawEv.toolName, data?.toolName, data?.name, cachedTool]).toLowerCase();
  if (rawEv.type === 'tool/result' && cid) tel.callNames.delete(cid);
  return { cid, tool };
}

function recordAuditReadCall(
  tel: AuditTelemetry,
  aid: string,
  cid: string,
  tool: string,
  rawEv: DshSessionEvent,
  data: Record<string, unknown> | undefined,
  msg: Record<string, unknown>,
): void {
  if (!tool || tool === 'structured_output') return;
  if (!READ_ONLY_AUDIT_TOOLS.has(tool)) {
    const belongs =
      !aid || tel.spawned.size === 0 || tel.spawned.has(aid) || tel.spawnedSids.has(aid);
    if (belongs) tel.readOnlyViolations += 1;
    return;
  }
  if (isAuditEventError(rawEv, data, msg)) return;
  if (cid) {
    const k = `${aid}:${cid}`;
    if (tel.seenCalls.has(k)) return;
    tel.seenCalls.add(k);
  }
  tel.eventReadOnlyCalls += 1;
  if (aid) tel.perAgentReads.set(aid, (tel.perAgentReads.get(aid) ?? 0) + 1);
}

function recordAuditSessionEvent(
  tel: AuditTelemetry,
  specAgentId: string | undefined,
  specSid: string | undefined,
  first: DshSessionEvent,
  second?: DshSessionEvent,
): void {
  const isPair = second !== undefined;
  const rawEv = (second ?? first) as DshSessionEvent & { readonly data?: Record<string, unknown> };
  const data = rawEv.data ?? rawEv.payload;
  if (rawEv.type === 'firewall/violation') {
    tel.readOnlyViolations += 1;
    return;
  }
  if (!TOOL_EVENT_TYPES.has(rawEv.type)) return;

  const pairId = isPair ? asStr((first as unknown as { readonly id?: unknown })?.id) : '';
  const aid = firstStr([pairId, rawEv.agentId, data?.agentId]);
  if (aid && (aid === specAgentId || aid === specSid)) return;

  if (rawEv.type === 'tool/call') {
    const callId = firstStr([data?.callId, data?.toolCallId]);
    const nm = firstStr([rawEv.toolName, data?.toolName, data?.name]).toLowerCase();
    if (callId && nm) tel.callNames.set(callId, nm);
    if (isPair) return;
  }

  const msg = asRec(data?.message);
  const errObj = asRec(data?.error);
  const { cid, tool } = resolveAuditToolAndCallId(tel, rawEv, data, msg);
  if (isBlockedReadOnlyViolation(rawEv, data, errObj, tool)) {
    tel.readOnlyViolations += 1;
    return;
  }
  recordAuditReadCall(tel, aid, cid, tool, rawEv, data, msg);
}

async function runAuditSubagentFallback(
  ctx: DshContext,
  deps: WorkflowGateDeps,
  spec: AuditSpec,
  tel: AuditTelemetry,
): Promise<{
  readonly explicitStarted: number;
  readonly raw: Record<string, unknown>;
  readonly error: string | null;
}> {
  const sub = probeSubagentsService(ctx, spec.agent);
  if (!sub?.startActivation) {
    return {
      explicitStarted: 0,
      raw: {},
      error: 'workflowEngine and subagents unavailable; self-assessment forbidden',
    };
  }
  const isReal = Boolean(spec.agent?.session);
  const parentDepth = spec.agent?.session?.header?.delegationDepth ?? 0;
  const ac = new AbortController();

  const settled = await Promise.allSettled(
    spec.fallbackRoles.map(async (r) => {
      // V2-R6：子代理在 startActivation 内部创建，只读意图须在调用前登记（agent/created 时即得 restrict）。
      const act = await withPendingReadonlySpawn(deps.state, spec.agent, () => sub.startActivation!(
        isReal
          ? {
              provider: 'spawn',
              label: r.description,
              prompt: [{ type: 'text', text: r.prompt }],
              cwd: spec.cwd,
              parent: spec.agent!,
              signal: ac.signal,
              delivery: 'caller',
              maxDepth: parentDepth + 1,
            }
          : {
              ...(spec.agent ? { parent: spec.agent } : {}),
              name: r.name,
              description: r.description,
              prompt: r.prompt,
              cwd: spec.cwd,
              maxDepth: 0,
              readOnly: true,
            },
      ));
      if (act == null) return null;
      const rec = asRec(act);
      const id = firstStr([rec.childId, rec.agentId, rec.id]);
      if (id) {
        tel.extraIds.push(id);
        deps.state.childPolicies.set(id, 'readonly');
        const sid = dshAgentSessionId(spec.agent);
        if (sid) deps.state.childToRootSession.set(id, sid);
      }
      if (rec.result && typeof (rec.result as { then?: unknown }).then === 'function') {
        try {
          return await (rec.result as Promise<unknown>);
        } finally {
          await (rec as { dispose?: () => Promise<void> | void }).dispose?.();
        }
      }
      return act;
    }),
  );

  const explicitStarted = settled.filter((s) => s.status === 'fulfilled' && s.value != null).length;
  const raw = spec.mergeFallback(
    settled.map((s) => (s.status !== 'fulfilled' || s.value == null ? {} : parseStructured(s.value))),
  );
  return { explicitStarted, raw, error: null };
}

async function executeHostAudit(ctx: DshContext, deps: WorkflowGateDeps, spec: AuditSpec) {
  const tel: AuditTelemetry = {
    spawned: new Set(),
    spawnedSids: new Set(),
    baseCounts: new Map(),
    seenCalls: new Set(),
    callNames: new Map(),
    extraIds: [],
    perAgentReads: new Map(),
    eventReadOnlyCalls: 0,
    readOnlyViolations: 0,
  };
  const specSid = dshAgentSessionId(spec.agent);
  const restrictDisposers: DshDisposable[] = [];
  let explicitStarted: number | undefined;
  let raw: Record<string, unknown> = {};
  let error: string | null = null;

  const offAgent = ctx.on?.('agent/created', (ev: DshAgentEventArg) => {
    const child = unwrapDshAgent(ev);
    if (!child?.id || child.id === spec.agent?.id) return;
    if (!belongsToAuditParent(dshAgentParentId(child), spec.agent?.id, specSid, tel.spawned, tel.spawnedSids)) {
      return;
    }
    const childSid = dshAgentSessionId(child);
    tel.spawned.add(child.id);
    tel.perAgentReads.set(child.id, 0);
    tel.baseCounts.set(child.id, deps.meter?.getReadOnlyToolCount(child.id) ?? 0);
    deps.state.childPolicies.set(child.id, 'readonly');
    // V2-R6：本监听器晚于 restrict 桥注册，此处兜底补做物理裁剪（按子代理去重，不会重复 restrict）。
    const restrictDispose = restrictReadonlyChildOnce(deps.state, child);
    if (restrictDispose) restrictDisposers.push(restrictDispose);
    if (childSid) {
      tel.spawnedSids.add(childSid);
      deps.state.childPolicies.set(childSid, 'readonly');
      deps.state.childAgentToSession.set(child.id, childSid);
    }
    if (specSid) {
      deps.state.childToRootSession.set(child.id, specSid);
      if (childSid) deps.state.childToRootSession.set(childSid, specSid);
    }
  });

  const offEv = ctx.on?.('session/event', (first: DshSessionEvent, second?: DshSessionEvent) => {
    recordAuditSessionEvent(tel, spec.agent?.id, specSid, first, second);
  });

  const wfEngine = probeWorkflowEngine(ctx, spec.agent);
  let workflowId = `${spec.prefix}-${randomUUID().slice(0, 8)}`;
  let mode: 'workflow' | 'subagent_fallback' = 'workflow';

  try {
    if (wfEngine) {
      const startWorkflow = () => wfEngine.start({
        script: spec.script,
        meta: spec.meta,
        args: spec.args,
        ...(spec.agent ? { parent: spec.agent } : {}),
      });
      // V2-R6：引擎子代理在脚本运行期间（start 返回之后）才创建，标记须覆盖整个 run。
      markPendingReadonlySpawn(deps.state, spec.agent);
      try {
        const run = await startWorkflow();
        workflowId = run.id;
        try {
          const wfRes = await run.result;
          const wfRec = asRec(wfRes);
          explicitStarted =
            typeof wfRec.agentsStarted === 'number' ? wfRec.agentsStarted : run.agentsStarted;
          if (typeof wfRec.stopReason === 'string' && wfRec.stopReason !== 'completed') {
            error = asStr(wfRec.error) || wfRec.stopReason;
          } else {
            raw = parseStructured(wfRes);
          }
        } finally {
          await run.dispose?.();
        }
      } finally {
        clearPendingReadonlySpawn(deps.state, spec.agent);
      }
    } else {
      mode = 'subagent_fallback';
      workflowId = `subagent-${spec.prefix}-${randomUUID().slice(0, 8)}`;
      const fb = await runAuditSubagentFallback(ctx, deps, spec, tel);
      explicitStarted = fb.explicitStarted;
      raw = fb.raw;
      error = fb.error;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    if (typeof offAgent === 'function') offAgent();
    if (typeof offEv === 'function') offEv();
    for (const d of restrictDisposers.splice(0)) disposeDsh(d);
  }

  const agentsStarted =
    typeof explicitStarted === 'number'
      ? Math.max(explicitStarted, tel.spawned.size)
      : tel.spawned.size;
  const { readOnlyToolCalls, perAgentReadCounts } = collectAuditReadTotals(
    tel.spawned,
    tel.extraIds,
    tel.baseCounts,
    tel.perAgentReads,
    tel.eventReadOnlyCalls,
    deps.meter ? (id) => deps.meter!.getReadOnlyToolCount(id) : undefined,
  );
  return {
    workflowId,
    mode,
    raw,
    error,
    agentsStarted,
    readOnlyToolCalls,
    readOnlyViolations: tel.readOnlyViolations,
    perAgentReadCounts,
  };
}

type NormalizedAuditReport = Omit<AssessmentAuditReport, 'remediationTasks'> & {
  readonly remediationTasks?: readonly RemediationTaskItem[];
};

function normalizeRemediationTasks(raw: unknown): readonly RemediationTaskItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((t) => {
    const r = asRec(t);
    const reason = asStr(r.reason);
    const pr = asStr(r.priority);
    const swg = Array.isArray(r.suggestedWriteGlobs)
      ? (r.suggestedWriteGlobs as unknown[]).map(String).filter(Boolean)
      : undefined;
    return {
      title: asStr(r.title),
      ...(reason ? { reason } : {}),
      reqIds: Array.isArray(r.reqIds) ? (r.reqIds as unknown[]).map(String) : [],
      ...(pr === 'P0' || pr === 'P1' ? { priority: pr as 'P0' | 'P1' } : {}),
      ...(swg?.length ? { suggestedWriteGlobs: swg } : {}),
    };
  });
}

function normalizeAuditReport(raw: Record<string, unknown>): NormalizedAuditReport {
  const rawAudit = Array.isArray(raw.requirementAudit) ? raw.requirementAudit : [];
  const requirementAudit: RequirementAuditItem[] = rawAudit
    .map((x) => {
      const r = asRec(x);
      const st = asStr(r.status);
      const sym = asStr(r.evidenceSymbol);
      return {
        reqId: asStr(r.reqId),
        status: (VALID_STATUSES.has(st) ? st : 'MISSING') as RequirementAuditItem['status'],
        evidenceRef: asStr(r.evidenceRef),
        ...(sym ? { evidenceSymbol: sym } : {}),
        gap: asStr(r.gap),
      };
    })
    .filter((i) => i.reqId.length > 0);

  const v = asStr(raw.verdict);
  const ev = asRec(raw.evidenceAudit);
  const ah = asRec(raw.architectureHealth);
  const ahSt = asStr(ah.status);
  const remediationTasks = normalizeRemediationTasks(raw.remediationTasks);

  return {
    verdict: (VALID_VERDICTS.has(v) ? v : 'REMEDIATION_REQUIRED') as AssessVerdict,
    requirementAudit,
    ...(Object.keys(ev).length > 0
      ? {
          evidenceAudit: {
            ...(typeof ev.allOraclesProvenAndFresh === 'boolean'
              ? { allOraclesProvenAndFresh: ev.allOraclesProvenAndFresh }
              : {}),
            ...(typeof ev.antiSlopClean === 'boolean' ? { antiSlopClean: ev.antiSlopClean } : {}),
            ...(Array.isArray(ev.blockingFindings)
              ? { blockingFindings: ev.blockingFindings.map(String) }
              : {}),
          },
        }
      : {}),
    ...(Object.keys(ah).length > 0
      ? {
          architectureHealth: {
            ...(ahSt === 'CLEAN' || ahSt === 'WATCH' || ahSt === 'DEGRADED' ? { status: ahSt } : {}),
            ...(Array.isArray(ah.entropyRisks) ? { entropyRisks: ah.entropyRisks.map(String) } : {}),
            ...(Array.isArray(ah.duplicatePrimitives)
              ? { duplicatePrimitives: ah.duplicatePrimitives.map(String) }
              : {}),
          },
        }
      : {}),
    ...(Array.isArray(raw.planMandatedDefects)
      ? { planMandatedDefects: raw.planMandatedDefects.map(String) }
      : {}),
    ...(remediationTasks ? { remediationTasks } : {}),
  };
}

function pauseRun(
  store: SqliteStateStore,
  state: BerrycodeRuntimeState,
  run: RunRecord,
  reqs: readonly RequirementRecord[],
  units: readonly WorkUnitRecord[],
  oracles: readonly OracleRecord[],
  reason: PauseReason,
  nextRounds: number,
  maxRounds: number,
  duplicateGap: boolean,
  extra: Record<string, unknown> = {},
): void {
  const ev: RunEvent | null =
    run.state === 'VERIFYING'
      ? { type: 'breaker_or_redline', reason }
      : run.state === 'EXECUTING'
        ? { type: 'pause_or_stop', reason }
        : run.state === 'SCOPING'
          ? { type: 'pause_scoping', reason }
          : null;
  state.pauseReasons.set(run.runId, reason);
  if (!ev) return;

  const tr = transitionRun(
    buildRunSnapshot(run, reqs, units, oracles, {
      remediationRounds: nextRounds,
      maxRemediationRounds: maxRounds,
      duplicateGapDetected: duplicateGap,
      invariantEvidence: { attestationOk: false },
    }),
    ev,
  );
  if (tr.ok) {
    store.runInShortTx((tx) => {
      tx.updateRunState(run.runId, tr.to, tr.outcome);
      tx.appendEvent(
        run.runId,
        'transition',
        JSON.stringify({
          event: tr.event,
          from: tr.from,
          to: tr.to,
          reason,
          pauseReason: reason,
          ...extra,
        }),
      );
      // V2-R3 S1：pause_reason 与 PAUSED transition 同事务落盘，不留崩溃窗口。
      store.updateRunFields(run.runId, { pauseReason: reason });
    });
    state.notifyRunPaused(run.runId, reason);
  }
}

function getLastGapSignature(
  state: BerrycodeRuntimeState,
  store: SqliteStateStore,
  runId: string,
): string | null {
  const cached = (state as StateWithGateMem)[ASSESS_GATE_MEM_SYMBOL]?.lastGapSigs.get(runId);
  if (cached) return cached;
  for (const ev of [...store.listEvents(runId)].reverse()) {
    if (ev.kind === 'amendment') return null;
    if (ev.kind !== 'assessment') continue;
    try {
      const p = JSON.parse(ev.payloadJson) as Record<string, unknown>;
      if (
        p.mode !== 'deterministic_fast_path' &&
        typeof p.verdict === 'string' &&
        CLEAN_VERDICTS.has(p.verdict as AssessVerdict)
      ) {
        return null;
      }
      if (typeof p.gapSignature === 'string' && p.gapSignature) return p.gapSignature;
    } catch {
      /* ignore */
    }
  }
  return null;
}

const PREFLIGHT_DISCOVERY_ROLES = PREFLIGHT_ROLE_SPECS.filter((r) => r.requiresReadEvidence);

/** Preflight P1/P2 thresholds: the workflow runs all 4 roles (synthesizer exempt from reads); fallback runs the 3 discovery roles. */
export function preflightAttestationThresholds(mode: WorkflowExecMode): {
  readonly minAgents: number;
  readonly minReadAgents: number;
  readonly roles: readonly AuditRoleSpec[];
} {
  const roles = mode === 'subagent_fallback' ? PREFLIGHT_DISCOVERY_ROLES : PREFLIGHT_ROLE_SPECS;
  return { minAgents: roles.length, minReadAgents: PREFLIGHT_DISCOVERY_ROLES.length, roles };
}

function verifyPreflightAttestation(
  repoRoot: string,
  exec: Awaited<ReturnType<typeof executeHostAudit>>,
): AttestationVerificationResult {
  const th = preflightAttestationThresholds(exec.mode);
  return verifyAttestationEnvelope({
    workflowId: exec.workflowId,
    mode: exec.mode,
    repoRoot,
    minAgents: th.minAgents,
    minReadAgents: th.minReadAgents,
    roles: th.roles,
    agentsStarted: exec.agentsStarted,
    readOnlyViolations: exec.readOnlyViolations,
    readOnlyToolCalls: exec.readOnlyToolCalls,
    ...(exec.perAgentReadCounts.length > 0 ? { perAgentReadCounts: exec.perAgentReadCounts } : {}),
    activeReqs: [],
    oracles: [],
    report: { verdict: 'CONTINUE', requirementAudit: [] },
  });
}

/** 宿主直调前置调研 Workflow（3 路只读 + 1 路汇总；无 workflowEngine 时降级 3 并发只读 subagents）。P1/P2 走统一 verifyAttestationEnvelope。 */
export async function runHostPreflightWorkflow(
  ctx: DshContext,
  deps: WorkflowGateDeps,
  input: PreflightWorkflowInput,
): Promise<PreflightGateOutcome> {
  const storeObj = deps.store ?? deps.state.stores.get(input.workspaceRoot);
  const objective =
    input.objective ??
    storeObj?.runInShortTx((tx) => tx.getRun(input.runId)?.currentObjective) ??
    '';
  const exec = await executeHostAudit(ctx, deps, {
    prefix: 'preflight',
    script: PREFLIGHT_WORKFLOW_SCRIPT,
    meta: PREFLIGHT_WORKFLOW_META,
    cwd: input.workspaceRoot,
    args: { runId: input.runId, workspaceRoot: input.workspaceRoot, objective },
    ...(input.agent ? { agent: input.agent } : {}),
    fallbackRoles: PREFLIGHT_DISCOVERY_ROLES.map(({ name }) => ({
      name,
      description: `Preflight ${name}`,
      prompt: `READ-ONLY ${name}\n${fenceUntrusted('objective', objective)}`,
    })),
    mergeFallback: (parts) => ({
      codebaseSummary: parts
        .map((p) => asStr(p.codebaseSummary || p.summary))
        .filter(Boolean)
        .join('\n'),
      candidateRequirements: parts.flatMap((p) =>
        Array.isArray(p.candidateRequirements) ? p.candidateRequirements : [],
      ),
      autoResolvedDecisions: parts.flatMap((p) =>
        Array.isArray(p.autoResolvedDecisions) ? p.autoResolvedDecisions : [],
      ),
      blockingQuestions: parts.flatMap((p) =>
        Array.isArray(p.blockingQuestions) ? p.blockingQuestions : [],
      ),
    }),
  });
  const att = exec.error ? null : verifyPreflightAttestation(input.workspaceRoot, exec);
  if (exec.error || !att || !att.ok) {
    return {
      ok: false,
      errorCode: 'SHELL_WORKFLOW_REJECTED',
      detail: exec.error ?? `Preflight attestation failed: ${att && !att.ok ? att.detail : 'unknown'}`,
      workflowId: exec.workflowId,
      agentsStarted: exec.agentsStarted,
    };
  }
  const blockingQuestions = (
    Array.isArray(exec.raw.blockingQuestions) ? exec.raw.blockingQuestions : []
  ).slice(0, 8) as BlockingQuestion[];
  const blockingQuestionIds = blockingQuestions.map((q) => asStr(q?.id)).filter(Boolean);
  const report: PreflightReport = {
    codebaseSummary: asStr(exec.raw.codebaseSummary),
    // R8: the synthesizer's discovery lists are capped host-side (PREFLIGHT_DISCOVERY_LIST_MAX_ITEMS each).
    candidateRequirements: (Array.isArray(exec.raw.candidateRequirements)
      ? exec.raw.candidateRequirements
      : []).slice(0, PREFLIGHT_DISCOVERY_LIST_MAX_ITEMS) as PreflightReport['candidateRequirements'],
    autoResolvedDecisions: (Array.isArray(exec.raw.autoResolvedDecisions)
      ? exec.raw.autoResolvedDecisions
      : []).slice(0, PREFLIGHT_DISCOVERY_LIST_MAX_ITEMS) as PreflightReport['autoResolvedDecisions'],
    blockingQuestions,
  };
  deps.state.preflightReceipts.set(input.runId, {
    runId: input.runId,
    workflowId: exec.workflowId,
    blockingQuestionCount: blockingQuestions.length,
    blockingQuestionIds,
    autoResolvedDecisions: report.autoResolvedDecisions,
    completedAt: (deps.now ?? Date.now)(),
  });
  return {
    ok: true,
    workflowId: exec.workflowId,
    mode: exec.mode,
    report,
    codebaseSummary: report.codebaseSummary,
    blockingQuestions,
    agentsStarted: exec.agentsStarted,
  };
}

function buildDeterministicFastPathOutcome(
  store: SqliteStateStore,
  run: RunRecord,
  units: readonly WorkUnitRecord[],
  checkpoint: AssessCheckpoint,
): AssessGateOutcome {
  const workflowId = `deterministic-${checkpoint}-${run.workspaceTreeEpoch}-${randomUUID().slice(0, 6)}`;
  const hasSketch = units.some(
    (u) => u.kind === 'slice' && u.isSketch && u.status !== 'retired' && u.status !== 'done',
  );
  const hasOpen = units.some(
    (u) => u.status === 'pending' || u.status === 'in_progress' || u.status === 'verifying',
  );
  const verdict: AssessVerdict = hasSketch && !hasOpen ? 'REFINE_NEXT_SLICE' : 'CONTINUE';
  store.updateRunFields(run.runId, {
    unitsDoneSinceAssess: 0,
    lastAssessEpoch: run.workspaceTreeEpoch,
    lastAssessVerdict: verdict,
    lastAssessWorkflowId: workflowId,
  });
  logAssess(store, run.runId, {
    checkpoint,
    mode: 'deterministic_fast_path',
    escalated: false,
    workflowId,
    verdict,
    epoch: run.workspaceTreeEpoch,
  });
  return {
    ok: true,
    checkpoint,
    mode: 'deterministic_fast_path',
    escalated: false,
    workflowId,
    verdict,
    paused: false,
    remediationRounds: run.remediationRounds,
    envelope: {
      workflowId,
      mode: 'deterministic_fast_path',
      minAgents: 0,
      agentsStarted: 0,
      readOnlyViolations: 0,
      readOnlyToolCalls: 0,
      p1AgentsOk: true,
      p2ToolEvidenceOk: true,
      p3TruthOverridden: false,
      p4DiskEvidenceOk: true,
      failures: [],
    },
  };
}

interface RemediationContext {
  readonly store: SqliteStateStore;
  readonly deps: WorkflowGateDeps;
  readonly input: AssessmentWorkflowInput;
  readonly run: RunRecord;
  readonly reqs: readonly RequirementRecord[];
  readonly units: readonly WorkUnitRecord[];
  readonly oracles: readonly OracleRecord[];
  readonly scopedReqs: readonly RequirementRecord[];
  readonly scopedOracles: readonly OracleRecord[];
  readonly execMode: 'workflow' | 'subagent_fallback';
  readonly workflowId: string;
  readonly escalated: boolean;
  readonly report: NormalizedAuditReport;
  readonly att: Extract<AttestationVerificationResult, { readonly ok: true }>;
}

function persistRemediationUnits(
  rc: RemediationContext,
  remTasks: readonly RemediationTaskItem[],
  nextRounds: number,
  maxRounds: number,
): { readonly outTasks: readonly RemediationTaskItem[]; readonly remUnitIds: readonly string[] } {
  const auditedIds = new Set(auditTargets({ requirements: rc.scopedReqs }).map((r) => r.reqId));
  const activeNgIds = new Set(
    rc.scopedReqs.filter((r) => r.kind === 'NG').map((r) => r.reqId),
  );
  const ngOracleReqIds = new Set(
    rc.scopedOracles
      .filter(
        (o) =>
          o.proofStatus !== 'proven' || o.provenEpoch === null || o.provenEpoch < o.dirtyEpoch,
      )
      .flatMap((o) => o.reqIds)
      .filter((id) => activeNgIds.has(id)),
  );
  const gapReqIds = [
    ...new Set(
      [
        ...rc.att.truth.uncoveredReqIds,
        ...rc.report.requirementAudit
          .filter((i) => i.status !== 'VERIFIED_100')
          .map((i) => i.reqId),
      ].filter((id) => auditedIds.has(id)),
    ),
  ];
  const fallbackReqIds =
    gapReqIds.length > 0
      ? [...new Set([...gapReqIds, ...ngOracleReqIds])]
      : [...new Set([...auditedIds, ...ngOracleReqIds])];

  const persistTasks: readonly RemediationTaskItem[] =
    remTasks.length > 0
      ? remTasks
      : rc.run.state === 'VERIFYING'
        ? [
            {
              title: `Resolve assessment gaps: ${(rc.att.truth.blockingGaps[0] ?? 'remediation required').slice(0, 120)}`,
              reason: rc.att.truth.blockingGaps.join('; ').slice(0, 400),
              reqIds: fallbackReqIds,
              priority: 'P0' as const,
            },
          ]
        : [];
  if (persistTasks.length === 0) return { outTasks: persistTasks, remUnitIds: [] };

  const baseSeq = rc.units.reduce((m, u) => Math.max(m, u.seq), 0);
  let missingWriteScope = false;
  const remUnits = persistTasks.map((t, idx) => {
    const bound = [...new Set(t.reqIds.filter((id) => auditedIds.has(id) || ngOracleReqIds.has(id)))];
    const reqIds = bound.some((id) => auditedIds.has(id))
      ? bound
      : [...new Set([...fallbackReqIds, ...bound])];
    const globs = resolveRemediationWriteGlobs({
      reqIds,
      units: rc.units,
      sliceId: resolveCurrentSliceId(rc.units, rc.run.activeUnitId),
      repoRoot: rc.input.workspaceRoot,
    });
    if (!globs || globs.length === 0) missingWriteScope = true;
    return {
      unitId: `rem-${rc.run.runId}-${rc.run.workspaceTreeEpoch}-${nextRounds}-${idx}-${randomUUID().slice(0, 6)}`,
      parentId: null,
      kind: 'task' as const,
      seq: baseSeq + idx + 1,
      wave: 1,
      isSketch: false,
      title: t.title || `Remediation task ${idx + 1}`,
      scopeSummary: t.reason ?? '',
      reqIds,
      dependsOn: [] as readonly string[],
      allowedWriteGlobs: globs ?? [],
      revisionBound: rc.run.objectiveRevision,
      retryRung: 0,
      status: 'pending' as const,
      commitSha: null,
    };
  });

  if (missingWriteScope) {
    pauseRun(
      rc.store,
      rc.deps.state,
      rc.run,
      rc.reqs,
      rc.units,
      rc.oracles,
      'HUMAN_PAUSE',
      nextRounds,
      maxRounds,
      false,
      { reason: 'EMPTY_REMEDIATION_WRITE_SCOPE' },
    );
    return { outTasks: persistTasks, remUnitIds: [] };
  }

  rc.store.upsertUnits(rc.run.runId, remUnits);
  const remUnitIds = remUnits.map((u) => u.unitId);
  if (rc.run.state === 'VERIFYING') {
    const tr = transitionRun(
      buildRunSnapshot(rc.run, rc.reqs, [...rc.units, ...remUnits], rc.oracles, {
        remediationRounds: nextRounds,
        maxRemediationRounds: maxRounds,
        duplicateGapDetected: false,
        invariantEvidence: { attestationOk: false },
      }),
      { type: 'retry_or_advance', mode: 'advance' },
    );
    if (tr.ok) {
      rc.store.runInShortTx((tx) => {
        tx.updateRunState(rc.run.runId, tr.to, tr.outcome);
        tx.appendEvent(
          rc.run.runId,
          'transition',
          JSON.stringify({
            event: tr.event,
            from: tr.from,
            to: tr.to,
            reason: 'REMEDIATION_REQUIRED',
            remediationRounds: nextRounds,
            remediationUnits: remUnitIds,
          }),
        );
      });
    }
  }
  return { outTasks: persistTasks, remUnitIds };
}

function handleRemediationOutcome(
  rc: RemediationContext,
  mem: HostGateMem,
  remTasks: readonly RemediationTaskItem[],
  maxRounds: number,
): AssessGateOutcome {
  const isAdvisoryRecovery =
    rc.input.checkpoint === 'recovery' &&
    rc.report.verdict === 'CONTINUE' &&
    remTasks.length === 0 &&
    rc.units.some((u) => u.status === 'pending' || u.status === 'in_progress' || u.status === 'verifying');
  const isAdvisory = (rc.input.checkpoint === 'amendment' && rc.run.state === 'SCOPING') || isAdvisoryRecovery;

  if (isAdvisory) {
    rc.store.updateRunFields(rc.run.runId, {
      lastAssessEpoch: rc.run.workspaceTreeEpoch,
      lastAssessVerdict: 'REMEDIATION_REQUIRED',
      lastAssessWorkflowId: rc.workflowId,
    });
    logAssess(rc.store, rc.run.runId, {
      checkpoint: rc.input.checkpoint,
      mode: rc.execMode,
      escalated: rc.escalated,
      workflowId: rc.workflowId,
      ok: true,
      verdict: 'REMEDIATION_REQUIRED',
      advisory: true,
      remediationRounds: rc.run.remediationRounds,
      paused: false,
      epoch: rc.run.workspaceTreeEpoch,
    });
    return {
      ok: true,
      checkpoint: rc.input.checkpoint,
      mode: rc.execMode,
      escalated: rc.escalated,
      workflowId: rc.workflowId,
      verdict: 'REMEDIATION_REQUIRED',
      paused: false,
      remediationRounds: rc.run.remediationRounds,
      ...(remTasks.length > 0 ? { remediationTasks: remTasks } : {}),
      report: rc.report,
      truth: rc.att.truth,
      envelope: rc.att.envelope,
    };
  }

  const gapSig = computeGapSignature(rc.report.requirementAudit);
  const prevSig = getLastGapSignature(rc.deps.state, rc.store, rc.run.runId);
  const nextRounds = rc.run.remediationRounds + 1;
  const duplicateGap = prevSig !== null && gapSig === prevSig;
  const tripped = nextRounds >= maxRounds || duplicateGap;
  mem.lastGapSigs.set(rc.run.runId, gapSig);
  const finalVerdict: AssessVerdict = tripped ? 'PAUSE_FOR_HUMAN' : 'REMEDIATION_REQUIRED';
  rc.store.updateRunFields(rc.run.runId, {
    remediationRounds: nextRounds,
    lastAssessEpoch: rc.run.workspaceTreeEpoch,
    lastAssessVerdict: finalVerdict,
    lastAssessWorkflowId: rc.workflowId,
  });

  let outTasks: readonly RemediationTaskItem[] = remTasks;
  let remUnitIds: readonly string[] = [];
  if (tripped) {
    pauseRun(
      rc.store,
      rc.deps.state,
      rc.run,
      rc.reqs,
      rc.units,
      rc.oracles,
      'REMEDIATION_LIMIT_REACHED',
      nextRounds,
      maxRounds,
      duplicateGap,
      { gapSignature: gapSig, duplicateGap, remediationRounds: nextRounds, maxRemediationRounds: maxRounds },
    );
  } else {
    const persisted = persistRemediationUnits(rc, remTasks, nextRounds, maxRounds);
    outTasks = persisted.outTasks;
    remUnitIds = persisted.remUnitIds;
  }

  logAssess(rc.store, rc.run.runId, {
    checkpoint: rc.input.checkpoint,
    mode: rc.execMode,
    escalated: rc.escalated,
    workflowId: rc.workflowId,
    ok: true,
    verdict: finalVerdict,
    gapSignature: gapSig,
    duplicateGap,
    remediationRounds: nextRounds,
    paused: tripped,
    epoch: rc.run.workspaceTreeEpoch,
  });
  return {
    ok: true,
    checkpoint: rc.input.checkpoint,
    mode: rc.execMode,
    escalated: rc.escalated,
    workflowId: rc.workflowId,
    verdict: finalVerdict,
    paused: tripped,
    ...(tripped ? { pauseReason: 'REMEDIATION_LIMIT_REACHED' as const } : {}),
    remediationRounds: nextRounds,
    gapSignature: gapSig,
    ...(outTasks.length > 0 ? { remediationTasks: outTasks } : {}),
    ...(remUnitIds.length > 0 ? { remediationUnitIds: remUnitIds } : {}),
    report: rc.report,
    truth: rc.att.truth,
    envelope: rc.att.envelope,
  };
}

function finalizeCleanAssessmentOutcome(
  rc: RemediationContext,
  mem: HostGateMem,
  pendingSketchCount: number,
): AssessGateOutcome {
  const partialSlice = rc.input.checkpoint === 'slice_closeout' && pendingSketchCount > 0;
  const finalVerdict: AssessVerdict =
    partialSlice && rc.att.verdict === 'READY_FOR_100PCT_CLOSEOUT'
      ? 'REFINE_NEXT_SLICE'
      : rc.att.verdict;
  const clean = CLEAN_VERDICTS.has(finalVerdict);

  if (clean) {
    mem.lastGapSigs.delete(rc.run.runId);
    if (!partialSlice) recordAttestedWorkflowId(rc.deps.state, rc.run.runId, rc.workflowId);
    if (rc.input.checkpoint === 'slice_closeout') {
      const doneSlices = rc.units
        .filter((u) => {
          const kids =
            u.kind === 'slice' && u.status === 'verifying'
              ? rc.units.filter(
                  (c) => c.parentId === u.unitId && c.kind === 'task' && c.status !== 'retired',
                )
              : [];
          return kids.length > 0 && kids.every((c) => c.status === 'done');
        })
        .map((u) => ({ ...u, status: 'done' as const }));
      if (doneSlices.length > 0) rc.store.upsertUnits(rc.run.runId, doneSlices);
    }
  }

  rc.store.updateRunFields(rc.run.runId, {
    ...(clean ? { remediationRounds: 0, unitsDoneSinceAssess: 0 } : {}),
    lastAssessEpoch: rc.run.workspaceTreeEpoch,
    lastAssessVerdict: finalVerdict,
    lastAssessWorkflowId: rc.workflowId,
  });
  logAssess(rc.store, rc.run.runId, {
    checkpoint: rc.input.checkpoint,
    mode: rc.execMode,
    escalated: rc.escalated,
    workflowId: rc.workflowId,
    ok: true,
    verdict: finalVerdict,
    epoch: rc.run.workspaceTreeEpoch,
  });
  return {
    ok: true,
    checkpoint: rc.input.checkpoint,
    mode: rc.execMode,
    escalated: rc.escalated,
    workflowId: rc.workflowId,
    verdict: finalVerdict,
    paused: false,
    remediationRounds: clean ? 0 : rc.run.remediationRounds,
    report: rc.report,
    truth: rc.att.truth,
    envelope: rc.att.envelope,
  };
}

function computeScopedAuditSets(
  checkpoint: AssessCheckpoint,
  activeReqs: readonly RequirementRecord[],
  liveOracles: readonly OracleRecord[],
  units: readonly WorkUnitRecord[],
) {
  const pendingSketchSlices = units.filter(
    (u) => u.kind === 'slice' && u.isSketch && u.status !== 'retired' && u.status !== 'done',
  );
  const concreteReqIds = new Set(
    units
      .filter((u) => u.status !== 'retired' && !(u.kind === 'slice' && u.isSketch))
      .flatMap((u) => u.reqIds),
  );
  const deferredSketchReqs =
    checkpoint === 'slice_closeout' && pendingSketchSlices.length > 0
      ? new Set(pendingSketchSlices.flatMap((s) => s.reqIds).filter((id) => !concreteReqIds.has(id)))
      : new Set<string>();
  const scopedReqs =
    deferredSketchReqs.size > 0
      ? activeReqs.filter((r) => !deferredSketchReqs.has(r.reqId))
      : activeReqs;
  const scopedOracles =
    deferredSketchReqs.size > 0
      ? liveOracles.filter(
          (o) => o.reqIds.length === 0 || !o.reqIds.every((id) => deferredSketchReqs.has(id)),
        )
      : liveOracles;
  return { pendingSketchSlices, deferredSketchReqs, scopedReqs, scopedOracles };
}

async function shouldEscalateFastCheckpoint(
  deps: WorkflowGateDeps,
  input: AssessmentWorkflowInput,
  run: RunRecord,
  liveOracles: readonly OracleRecord[],
): Promise<boolean> {
  if (!FAST_CHECKPOINTS.has(input.checkpoint)) return false;
  const hasStale = liveOracles.some(
    (o) =>
      o.proofStatus === 'stale_by_ripple' ||
      (o.proofStatus === 'proven' && (o.provenEpoch === null || o.provenEpoch < o.dirtyEpoch)),
  );
  const drift =
    input.recoveryDrift === true ||
    (input.checkpoint === 'recovery' && Boolean(await deps.checkRecoveryDrift?.(input.workspaceRoot)));
  return hasStale || run.unitsDoneSinceAssess >= 12 || (input.affectedSlices ?? 0) >= 2 || drift;
}

function buildPauseForHumanOutcome(
  rc: RemediationContext,
  remTasks: readonly RemediationTaskItem[],
  maxRounds: number,
): AssessGateOutcome {
  rc.store.updateRunFields(rc.run.runId, {
    lastAssessEpoch: rc.run.workspaceTreeEpoch,
    lastAssessVerdict: 'PAUSE_FOR_HUMAN',
    lastAssessWorkflowId: rc.workflowId,
  });
  pauseRun(
    rc.store,
    rc.deps.state,
    rc.run,
    rc.reqs,
    rc.units,
    rc.oracles,
    'HUMAN_PAUSE',
    rc.run.remediationRounds,
    maxRounds,
    false,
  );
  logAssess(rc.store, rc.run.runId, {
    checkpoint: rc.input.checkpoint,
    mode: rc.execMode,
    escalated: rc.escalated,
    workflowId: rc.workflowId,
    ok: true,
    verdict: 'PAUSE_FOR_HUMAN',
    paused: true,
    pauseReason: 'HUMAN_PAUSE',
    epoch: rc.run.workspaceTreeEpoch,
  });
  return {
    ok: true,
    checkpoint: rc.input.checkpoint,
    mode: rc.execMode,
    escalated: rc.escalated,
    workflowId: rc.workflowId,
    verdict: 'PAUSE_FOR_HUMAN',
    paused: true,
    pauseReason: 'HUMAN_PAUSE',
    remediationRounds: rc.run.remediationRounds,
    ...(remTasks.length > 0 ? { remediationTasks: remTasks } : {}),
    report: rc.report,
    truth: rc.att.truth,
    envelope: rc.att.envelope,
  };
}

async function buildAssessmentWorkflowPayload(
  ctx: DshContext,
  deps: WorkflowGateDeps,
  store: SqliteStateStore,
  input: AssessmentWorkflowInput,
  run: RunRecord,
  units: readonly WorkUnitRecord[],
  pendingSketchSlices: readonly WorkUnitRecord[],
  scopedReqs: readonly RequirementRecord[],
  scopedOracles: readonly OracleRecord[],
): Promise<Record<string, unknown>> {
  const reuseCatalog = input.reuseCatalog ?? deps.state.reuseCatalogs.get(run.runId);
  const priorRulings = store.listLedgerNotes(input.workspaceRoot, 'ruling_precedent');
  const [auditorRoutes, baseDiffStat] = await Promise.all([
    resolveWorkflowAuditorRoutes(ctx, input.agent, deps.config),
    buildCompactBaseDiffStat(input.workspaceRoot, run.baseCommitSha),
  ]);
  return {
    runId: run.runId,
    checkpoint: input.checkpoint,
    workspaceRoot: input.workspaceRoot,
    workspaceTreeEpoch: run.workspaceTreeEpoch,
    remediationRound: run.remediationRounds,
    requirements: scopedReqs,
    oracles: scopedOracles,
    units,
    priorRulings,
    ...(pendingSketchSlices.length > 0
      ? { pendingSketchSlices: pendingSketchSlices.map((s) => s.unitId) }
      : {}),
    ...(reuseCatalog ? { reuseCatalog } : {}),
    ...(baseDiffStat ? { baseDiffStat } : {}),
    ...(auditorRoutes.reqAuditor || auditorRoutes.evAuditor ? { auditorRoutes } : {}),
  };
}

/** 分层检查点路由 + 宿主直调进度评估 Workflow + 四重物理证明（P1–P4）+ 跨轮返工熔断。 */
export async function runHostAssessmentWorkflow(
  ctx: DshContext,
  deps: WorkflowGateDeps,
  input: AssessmentWorkflowInput,
): Promise<AssessGateOutcome> {
  const fail = (
    mode: WorkflowExecMode,
    escalated: boolean,
    workflowId: string,
    errorCode: BerryErrorCode,
    detail: string,
    envelope?: AttestationEnvelope,
  ): AssessGateOutcome => ({
    ok: false,
    checkpoint: input.checkpoint,
    mode,
    escalated,
    workflowId,
    verdict: 'REMEDIATION_REQUIRED',
    errorCode,
    detail,
    ...(envelope ? { envelope } : {}),
  });

  const store = deps.store ?? deps.state.stores.get(input.workspaceRoot);
  if (!store) return fail('workflow', false, '', 'GUARD_BLOCKED', 'State store not found');
  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) return fail('workflow', false, '', 'CONTROL_PLANE_TAMPERED', sentinel.detail);

  const snap = store.runInShortTx((tx) => ({
    run: tx.getRun(input.runId),
    reqs: tx.listRequirements(input.runId),
    units: tx.listUnits(input.runId),
    oracles: tx.listOracles(input.runId),
  }));
  if (!snap.run) return fail('workflow', false, '', 'GUARD_BLOCKED', `Run ${input.runId} not found`);

  const { run, reqs, units, oracles } = snap;
  const activeReqs = reqs.filter((r) => r.status === 'active');
  const liveOracles = oracles.filter((o) => o.proofStatus !== 'retired');
  const isFast = FAST_CHECKPOINTS.has(input.checkpoint);
  const escalated = await shouldEscalateFastCheckpoint(deps, input, run, liveOracles);
  if (isFast && !escalated) {
    return buildDeterministicFastPathOutcome(store, run, units, input.checkpoint);
  }

  const { pendingSketchSlices, deferredSketchReqs, scopedReqs, scopedOracles } =
    computeScopedAuditSets(input.checkpoint, activeReqs, liveOracles, units);
  const wfArgs = await buildAssessmentWorkflowPayload(
    ctx,
    deps,
    store,
    input,
    run,
    units,
    pendingSketchSlices,
    scopedReqs,
    scopedOracles,
  );

  const rolePayloads = projectAssessmentRolePayloads(wfArgs);
  const exec = await executeHostAudit(ctx, deps, {
    prefix: 'assess',
    script: ASSESSMENT_WORKFLOW_SCRIPT,
    meta: ASSESSMENT_WORKFLOW_META,
    cwd: input.workspaceRoot,
    args: wfArgs,
    ...(input.agent ? { agent: input.agent } : {}),
    fallbackRoles: [
      {
        name: 'requirement-100pct-auditor',
        description: 'Audit requirements 100%',
        prompt: `READ-ONLY requirement-100pct-auditor\n${fenceUntrusted('assessment-plan', JSON.stringify(rolePayloads.req))}`,
      },
      {
        name: 'evidence-architecture-examiner',
        description: 'Audit evidence & architecture',
        prompt: `READ-ONLY evidence-architecture-examiner\n${fenceUntrusted('assessment-plan', JSON.stringify(rolePayloads.ev))}`,
      },
    ],
    mergeFallback: ([p1 = {}, p2 = {}]) => ({
      ...p2,
      ...p1,
      ...(p2.evidenceAudit ? { evidenceAudit: p2.evidenceAudit } : {}),
      ...(p2.architectureHealth ? { architectureHealth: p2.architectureHealth } : {}),
      ...(p2.planMandatedDefects ? { planMandatedDefects: p2.planMandatedDefects } : {}),
      ...(p2.remediationTasks ? { remediationTasks: p2.remediationTasks } : {}),
    }),
  });
  if (exec.error) return fail(exec.mode, escalated, exec.workflowId, 'SHELL_WORKFLOW_REJECTED', exec.error);

  const report = normalizeAuditReport(exec.raw);
  const att = verifyAttestationEnvelope({
    workflowId: exec.workflowId,
    mode: exec.mode,
    repoRoot: input.workspaceRoot,
    minAgents: 2,
    minReadAgents: 2,
    roles: ASSESSMENT_ROLE_SPECS,
    agentsStarted: exec.agentsStarted,
    readOnlyViolations: exec.readOnlyViolations,
    readOnlyToolCalls: exec.readOnlyToolCalls,
    ...(exec.perAgentReadCounts.length > 0 ? { perAgentReadCounts: exec.perAgentReadCounts } : {}),
    activeReqs: scopedReqs,
    oracles: deferredSketchReqs.size > 0 ? scopedOracles : oracles,
    report,
    workspaceTreeEpoch: run.workspaceTreeEpoch,
  });
  if (!att.ok) {
    logAssess(store, run.runId, {
      checkpoint: input.checkpoint,
      mode: exec.mode,
      escalated,
      workflowId: exec.workflowId,
      ok: false,
      errorCode: att.errorCode,
      detail: att.detail,
      epoch: run.workspaceTreeEpoch,
    });
    return fail(exec.mode, escalated, exec.workflowId, att.errorCode, att.detail, att.envelope);
  }

  const mem = getHostMem(deps.state);
  const remTasks = report.remediationTasks ?? [];
  const maxRounds = deps.maxRemediationRounds ?? 3;
  const rc: RemediationContext = {
    store,
    deps,
    input,
    run,
    reqs,
    units,
    oracles,
    scopedReqs,
    scopedOracles,
    execMode: exec.mode,
    workflowId: exec.workflowId,
    escalated,
    report,
    att,
  };

  if (att.verdict === 'REMEDIATION_REQUIRED') {
    return handleRemediationOutcome(rc, mem, remTasks, maxRounds);
  }
  if (att.verdict === 'PAUSE_FOR_HUMAN') {
    return buildPauseForHumanOutcome(rc, remTasks, maxRounds);
  }
  return finalizeCleanAssessmentOutcome(rc, mem, pendingSketchSlices.length);
}
