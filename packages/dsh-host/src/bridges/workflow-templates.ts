/**
 * UltraCode 宿主权威 Workflow 模板（Layer 2：模型不可覆盖脚本）。
 * 契约依据：docs/ULTRACODE_SPEC.md §3.1–§3.2 与 .agents/plans/dsh-host/design.md §4。
 */
import type { AssessmentAuditReport, AssessVerdict } from '@berrycode/core';

export type AssessCheckpoint = 'slice_closeout' | 'periodic' | 'amendment' | 'recovery' | 'manual' | 'final_100pct';

export interface PreflightCandidateReq { readonly id: string; readonly kind: 'REQ' | 'EDGE' | 'NG'; readonly statement: string; readonly source: string; }
export interface PreflightAutoDecision { readonly topic: string; readonly decision: string; readonly evidence: string; }
export interface BlockingQuestionOption { readonly label: string; readonly description: string; }
export interface BlockingQuestion {
  readonly id: string; readonly header: string; readonly question: string;
  readonly multi_select: boolean; readonly options: readonly BlockingQuestionOption[];
}
export interface PreflightReport {
  readonly codebaseSummary: string;
  readonly candidateRequirements: readonly PreflightCandidateReq[];
  readonly autoResolvedDecisions: readonly PreflightAutoDecision[];
  readonly blockingQuestions: readonly BlockingQuestion[];
}
export interface FullAssessmentReport extends AssessmentAuditReport {
  readonly checkpoint: AssessCheckpoint; readonly evaluatedTreeEpoch: number; readonly completionPct: number; readonly verdict: AssessVerdict;
  readonly evidenceAudit: { readonly allOraclesProvenAndFresh: boolean; readonly antiSlopClean: boolean; readonly blockingFindings: readonly string[] };
  readonly architectureHealth: { readonly status: 'CLEAN' | 'WATCH' | 'DEGRADED'; readonly entropyRisks: readonly string[]; readonly duplicatePrimitives: readonly string[] };
  readonly planMandatedDefects: readonly string[];
  readonly remediationTasks: readonly { readonly title: string; readonly reason: string; readonly reqIds: readonly string[]; readonly priority: 'P0' | 'P1' }[];
}

export const PREFLIGHT_WORKFLOW_META = Object.freeze({ name: 'ultracode-preflight-discovery', description: 'Host-owned 3-way read-only preflight discovery + single-shot clarification synthesizer.' });

export const PREFLIGHT_WORKFLOW_SCRIPT = `
phase('preflight-discovery'); const obj = String(args.objective || ''); const root = String(args.workspaceRoot || '');
const [codebase, decomposed, triaged] = await parallel([
  () => agent('STRICT READ-ONLY codebase-mapper. ONLY use read, grep, glob, or working_directory strictly inside ' + root + '; NEVER call bash, write, edit, or todo_write; NEVER inspect .git/, $DSH_HOME, or parent directories. Keep discovery fast (<=6 tool calls). Map modules, exports, tests, shared primitives, and current docs for objective: ' + obj, { label: 'codebase-mapper', phase: 'preflight-discovery' }),
  () => agent('STRICT READ-ONLY requirement-decomposer. ONLY use read, grep, glob, or working_directory strictly inside ' + root + '; NEVER call bash, write, edit, or todo_write; NEVER inspect .git/, $DSH_HOME, or parent directories. Keep discovery fast (<=6 tool calls). Decompose into candidate REQ-*, EDGE-*, NG-* items with dependencies and breaking-change risks for objective: ' + obj, { label: 'requirement-decomposer', phase: 'preflight-discovery' }),
  () => agent('STRICT READ-ONLY ambiguity-triager. ONLY use read, grep, glob, or working_directory strictly inside ' + root + '; NEVER call bash, write, edit, or todo_write; NEVER inspect .git/, $DSH_HOME, or parent directories. Keep discovery fast (<=6 tool calls). Separate codebase-derivable auto-decisions from truly blocking human forks (max 8 questions, each with Recommended option) for objective: ' + obj, { label: 'ambiguity-triager', phase: 'preflight-discovery' }),
]);
phase('preflight-synthesis');
const schema = { type: 'object', additionalProperties: false, required: ['codebaseSummary', 'candidateRequirements', 'autoResolvedDecisions', 'blockingQuestions'], properties: { codebaseSummary: { type: 'string' }, candidateRequirements: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'kind', 'statement', 'source'], properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['REQ', 'EDGE', 'NG'] }, statement: { type: 'string' }, source: { type: 'string' } } } }, autoResolvedDecisions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['topic', 'decision', 'evidence'], properties: { topic: { type: 'string' }, decision: { type: 'string' }, evidence: { type: 'string' } } } }, blockingQuestions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'header', 'question', 'options', 'multi_select'], properties: { id: { type: 'string' }, header: { type: 'string' }, question: { type: 'string' }, multi_select: { type: 'boolean' }, options: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['label', 'description'], properties: { label: { type: 'string' }, description: { type: 'string' } } } } } } } } };
const result = await agent('STRICT READ-ONLY preflight-synthesizer. NEVER call bash, write, edit, or todo_write — do not inspect files again, synthesize directly from the 3 discovery inputs below and return via structured_output. Return <=8 deduplicated blockingQuestions (return blockingQuestions: [] when the objective already specifies all contracts with no genuine ambiguity).\\nCodebase: ' + JSON.stringify(codebase) + '\\nRequirements: ' + JSON.stringify(decomposed) + '\\nTriage: ' + JSON.stringify(triaged), { label: 'preflight-synthesizer', phase: 'preflight-synthesis', schema });
return result;
`.trim();

export const ASSESSMENT_WORKFLOW_META = Object.freeze({ name: 'ultracode-progress-assessment', description: 'Host-owned 2-way orthogonal read-only progress, evidence, and architecture auditor.' });

export const ASSESSMENT_WORKFLOW_SCRIPT = `
phase('orthogonal-audit'); const payload = JSON.stringify({ checkpoint: args.checkpoint, epoch: args.workspaceTreeEpoch, remediationRound: args.remediationRound || 0, pendingSketchSlices: args.pendingSketchSlices || [], requirements: args.requirements || [], oracles: args.oracles || [], units: args.units || [], reuseCatalog: args.reuseCatalog || '' });
const reqSchema = { type: 'object', additionalProperties: false, required: ['completionPct', 'verdict', 'requirementAudit'], properties: { completionPct: { type: 'number' }, verdict: { type: 'string', enum: ['CONTINUE', 'REFINE_NEXT_SLICE', 'REMEDIATION_REQUIRED', 'READY_FOR_100PCT_CLOSEOUT', 'PAUSE_FOR_HUMAN'] }, requirementAudit: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['reqId', 'status', 'evidenceRef', 'gap'], properties: { reqId: { type: 'string' }, status: { type: 'string', enum: ['VERIFIED_100', 'PARTIAL', 'MISSING', 'DRIFTED'] }, evidenceRef: { type: 'string' }, gap: { type: 'string' } } } } } };
const evSchema = { type: 'object', additionalProperties: false, required: ['evidenceAudit', 'architectureHealth', 'planMandatedDefects', 'remediationTasks'], properties: { evidenceAudit: { type: 'object', additionalProperties: false, required: ['allOraclesProvenAndFresh', 'antiSlopClean', 'blockingFindings'], properties: { allOraclesProvenAndFresh: { type: 'boolean' }, antiSlopClean: { type: 'boolean' }, blockingFindings: { type: 'array', items: { type: 'string' } } } }, architectureHealth: { type: 'object', additionalProperties: false, required: ['status', 'entropyRisks', 'duplicatePrimitives'], properties: { status: { type: 'string', enum: ['CLEAN', 'WATCH', 'DEGRADED'] }, entropyRisks: { type: 'array', items: { type: 'string' } }, duplicatePrimitives: { type: 'array', items: { type: 'string' } } } }, planMandatedDefects: { type: 'array', items: { type: 'string' } }, remediationTasks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title', 'reason', 'reqIds', 'priority'], properties: { title: { type: 'string' }, reason: { type: 'string' }, reqIds: { type: 'array', items: { type: 'string' } }, priority: { type: 'string', enum: ['P0', 'P1'] } } } } } };
const [reqRes, evRes] = await parallel([
  () => agent('STRICT READ-ONLY requirement-100pct-auditor. ONLY use read, grep, glob, or working_directory; NEVER call bash, write, edit, or todo_write. Verify EVERY active REQ/EDGE/CLAR listed in requirements[] against real files (if checkpoint is slice_closeout and pendingSketchSlices is non-empty, return verdict REFINE_NEXT_SLICE when all listed requirements are VERIFIED_100 — do NOT flag unrefined future sketch slices as defects). Use exact status VERIFIED_100|PARTIAL|MISSING|DRIFTED (never VERIFIED_100%). CRITICAL: evidenceRef MUST be a SINGLE bare repo-relative path:line matching ^[^:]+:\\\\d+$ (example: src/app.ts:42) with NO absolute path, NO commas, NO line ranges, NO semicolons, and NO parenthetical notes.\\nTruth: ' + payload, { label: 'requirement-100pct-auditor', phase: 'orthogonal-audit', schema: reqSchema }),
  () => agent('STRICT READ-ONLY evidence-architecture-examiner. ONLY use read, grep, glob, or working_directory; NEVER call bash, write, edit, or todo_write. Audit ONLY the listed oracles[] freshness, zero-test/weak-assertion traps, anti-slop, duplicate primitives vs reuseCatalog, and planMandatedDefects (if checkpoint is slice_closeout and pendingSketchSlices is non-empty, do NOT add remediationTasks for unrefined future sketch slices). Enforce Scope Freeze when remediationRound > 0.\\nTruth: ' + payload, { label: 'evidence-architecture-examiner', phase: 'orthogonal-audit', schema: evSchema }),
]);
const ev = evRes || { evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: false, blockingFindings: ['evidence-architecture-examiner failed'] }, architectureHealth: { status: 'DEGRADED', entropyRisks: [], duplicatePrimitives: [] }, planMandatedDefects: [], remediationTasks: [] };
const req = reqRes || { completionPct: 0, verdict: 'REMEDIATION_REQUIRED', requirementAudit: [] };
return { checkpoint: args.checkpoint, evaluatedTreeEpoch: args.workspaceTreeEpoch, completionPct: req.completionPct, verdict: req.verdict, requirementAudit: req.requirementAudit, evidenceAudit: ev.evidenceAudit, architectureHealth: ev.architectureHealth, planMandatedDefects: ev.planMandatedDefects, remediationTasks: ev.remediationTasks };
`.trim();
