/**
 * DSH 0.2.2-rc.5 原生能力探测门面与单一全局 session/event 计量订阅（Layer 2）。
 * 契约依据：.agents/plans/dsh-host/design.md §3 与 docs/ARCHITECTURE.md §6.1。
 */
import { fileURLToPath } from 'node:url';
import {
  disposeDsh,
  dshAgentSessionId,
  type DshAgent,
  type DshContext,
  type DshDisposable,
  type DshGoalsService,
  type DshLlmModelInfo,
  type DshLlmService,
  type DshSessionEvent,
  type DshSubagentsService,
  type DshTokenMeterService,
  type DshWorkflowEngine,
} from './dsh-types.js';

const DEFAULT_SKILL_FS_MODULE = '@deepseek-ai/dsh-skill-filesystem';
const DEFAULT_PROVIDER_NAME = 'dsh-berrycode';

export const TOOL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'tool/call',
  'tool/result',
  'tool/executed',
  'tool/completed',
  'tools/post-execute',
]);

const ASK_USER_TOOLS = new Set(['ask_user_question', 'mcp__hapi__ask_user_question']);
const NON_FINAL_STATUSES = new Set(['streaming', 'pending', 'in_progress']);

const FAMILY_RULES: readonly (readonly [RegExp, string])[] = [
  [/^claude/, 'claude'],
  [/^deepseek/, 'deepseek'],
  [/^(?:gpt|o[1-9]|chatgpt|codex)(?:[-._]|$)/, 'openai'],
  [/^gemini/, 'gemini'],
  [/^qwen/, 'qwen'],
  [/^llama/, 'llama'],
  [/^(?:mistral|mixtral|codestral)/, 'mistral'],
  [/^grok/, 'grok'],
  [/^(?:kimi|moonshot)/, 'kimi'],
  [/^glm/, 'glm'],
];

export const READ_ONLY_AUDIT_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'read_image',
  'grep',
  'glob',
  'list_files',
  'ls',
  'find',
  'search',
  'stat',
  'working_directory',
  'list_agents',
  'get_goal',
  'job_list',
  'job_output',
  'git_status',
  'git_diff',
  'git_log',
]);

export interface UsageBuckets {
  readonly uncachedInput: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface RunUsageSnapshot extends UsageBuckets {
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly pricingUnavailable: boolean;
}

export interface MountBundledSkillsOptions {
  readonly bundledSkillDir?: string;
  readonly providerName?: string;
  readonly loadSkillFilesystem?: () => Promise<unknown>;
}

export interface TrustedClarificationQuestion {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options: readonly { readonly label: string; readonly description?: string }[];
  readonly multi_select?: boolean;
}

export interface TrustedClarificationReceipt {
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly questions: readonly TrustedClarificationQuestion[];
  readonly answers: readonly { readonly questionId: string; readonly selected: readonly string[] }[];
}

export interface SessionEventMeterOptions {
  readonly resolveRunId: (sessionId: string) => string | null | undefined;
  readonly onJobSettled?: (event: DshSessionEvent) => void;
  readonly onUsageUpdated?: (
    runId: string,
    deltaTokens: number,
    snapshot: RunUsageSnapshot,
    event: DshSessionEvent,
  ) => void;
  /** Legacy metering only. Not evidence of a human decision. */
  readonly onClarificationResolved?: (
    runId: string,
    answers: readonly { readonly questionId: string; readonly answer: string }[],
  ) => void;
  /** Only explicit selections from a settled, observed call in the same session. */
  readonly onTrustedClarificationResolved?: (receipt: TrustedClarificationReceipt) => void;
  /** Exact names of verified ask tools using the native schema; defaults to the built-in tool only. */
  readonly trustedClarificationTools?: ReadonlySet<string>;
  readonly onUserMessage?: (session: unknown, event: DshSessionEvent) => void;
  readonly resolveCostUsd?: (buckets: UsageBuckets, event: DshSessionEvent) => number | null | undefined;
  readonly onCompactionEnd?: (runId: string, sessionId: string) => void;
}

export interface SessionEventMeter {
  readonly getUsage: (runId: string) => RunUsageSnapshot;
  readonly getReadOnlyToolCount: (agentId: string) => number;
  readonly resetRun: (runId: string) => void;
  readonly dispose: () => void;
}

interface ExtendedSessionEvent extends DshSessionEvent {
  readonly id?: string;
  readonly messageId?: string;
  readonly seq?: number;
  readonly sourceEventSeqs?: readonly number[];
  readonly attemptId?: string;
  readonly final?: boolean;
  readonly isFinal?: boolean;
}

interface UsageEntry {
  buckets: UsageBuckets;
  costUsd: number | null;
  finalized: boolean;
}

interface MutableTotals {
  uncachedInput: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  pricingUnavailable: boolean;
}

interface MeterState {
  readonly options: SessionEventMeterOptions;
  readonly runTotals: Map<string, MutableTotals>;
  readonly recordedByKey: Map<string, UsageEntry>;
  readonly runKeys: Map<string, Set<string>>;
  readonly anonAttemptBySession: Map<string, { readonly runId: string; readonly entry: UsageEntry }>;
  readonly readOnlyToolCounts: Map<string, number>;
  readonly seenToolCalls: Set<string>;
  readonly toolCallsById: Map<string, string>;
  readonly trustedAskCalls: Map<string, Map<string, TrustedAskCall>>;
}

type AskPosition =
  | { readonly kind: 'tool'; readonly turn: number; readonly step: number; readonly callSeq: number }
  | { readonly kind: 'ptc'; readonly rootCallId: string; readonly parentCallId: string };

interface TrustedAskCall {
  readonly runId: string;
  readonly toolName: string;
  readonly questions: readonly TrustedClarificationQuestion[];
  readonly position: AskPosition;
  state: 'started' | 'pending' | 'settled';
}

export function probeToolForAgent(ctx: DshContext, toolName: string, agent?: DshAgent): unknown {
  const fromCtx = (ctx.tools ?? ctx.get?.('tools'))?.get?.(toolName, agent);
  if (fromCtx !== undefined) return fromCtx;
  return (agent?.ctx?.tools ?? agent?.ctx?.get?.('tools'))?.get?.(toolName, agent);
}

export function probeServiceForAgent<T = unknown>(
  ctx: DshContext,
  serviceName: string,
  agent?: DshAgent,
): T | undefined {
  const fromAgent = agent?.ctx?.get?.<T>(serviceName);
  if (fromAgent !== undefined) return fromAgent;
  let fromPreset: T | undefined;
  if (agent) {
    try {
      const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets;
      fromPreset = presets?.serviceFor?.<T>(agent, serviceName);
    } catch {
      /* real DSH requires agent.ctx */
    }
  }
  return fromPreset !== undefined ? fromPreset : ctx.get?.<T>(serviceName);
}

export const resolveAgentService = probeServiceForAgent;

export const probeWorkflowEngine = (
  ctx: DshContext,
  agent?: DshAgent,
): DshWorkflowEngine | undefined => probeServiceForAgent<DshWorkflowEngine>(ctx, 'workflowEngine', agent);

export const probeCompactionService = (ctx: DshContext, agent?: DshAgent): unknown =>
  probeServiceForAgent(ctx, 'compaction', agent);

export const probeGoalsService = (ctx: DshContext, agent?: DshAgent): DshGoalsService | undefined =>
  probeServiceForAgent<DshGoalsService>(ctx, 'goals', agent);

export const probeSubagentsService = (
  ctx: DshContext,
  agent?: DshAgent,
): DshSubagentsService | undefined => probeServiceForAgent<DshSubagentsService>(ctx, 'subagents', agent);

export const probeAskUserTool = (ctx: DshContext, agent?: DshAgent): unknown =>
  probeToolForAgent(ctx, 'ask_user_question', agent) ??
  probeToolForAgent(ctx, 'mcp__hapi__ask_user_question', agent);

export const probeTokenMeter = (
  ctx: DshContext,
  agent?: DshAgent,
): DshTokenMeterService | undefined => probeServiceForAgent<DshTokenMeterService>(ctx, 'tokenMeter', agent);

export const probeLlmService = (ctx: DshContext, agent?: DshAgent): DshLlmService | undefined =>
  probeServiceForAgent<DshLlmService>(ctx, 'llm', agent);

export const probeSpillStore = (ctx: DshContext, agent?: DshAgent): unknown =>
  probeServiceForAgent(ctx, 'spillStore', agent);

export async function readContextPressure(
  ctx: DshContext,
  agent?: DshAgent,
  session?: unknown,
): Promise<unknown> {
  const meter = probeTokenMeter(ctx, agent);
  if (typeof meter?.contextPressure !== 'function') return null;
  try {
    return (await meter.contextPressure(session)) ?? null;
  } catch {
    return null;
  }
}

export function mountBundledSkills(
  ctx: DshContext,
  options: MountBundledSkillsOptions = {},
): DshDisposable {
  if (typeof ctx.inject !== 'function') return undefined;
  const bundledSkillDir =
    options.bundledSkillDir ?? fileURLToPath(new URL('../skills/', import.meta.url));
  const providerName = options.providerName ?? DEFAULT_PROVIDER_NAME;
  const loader = options.loadSkillFilesystem ?? (() => import(String(DEFAULT_SKILL_FS_MODULE)));
  return ctx.inject(['skills'], async (skillCtx) => {
    let skillFilesystem: unknown;
    try {
      skillFilesystem = await loader();
    } catch {
      return;
    }
    if (!skillFilesystem || typeof skillCtx.plugin !== 'function') return;
    skillCtx.plugin(skillFilesystem, {
      providerName,
      includeDefaultRoots: false,
      bundledSkillDir,
      watch: false,
    });
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const asStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

const asCount = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

const sumBuckets = (b: UsageBuckets): number =>
  b.uncachedInput + b.output + b.cacheRead + b.cacheWrite;

function parseObj(v: unknown): Record<string, unknown> | null {
  if (typeof v === 'string') {
    try {
      const p: unknown = JSON.parse(v);
      return isRecord(p) ? p : null;
    } catch {
      return null;
    }
  }
  return isRecord(v) ? v : null;
}

const isPendingOrErr = (r: Record<string, unknown>): boolean =>
  r.isError === true || r.status === 'pending' || r.pending === true;

function extractTextBlocks(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const joined = v
    .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => String(b.text))
    .join('\n')
    .trim();
  return joined || null;
}

function extractStreamUsage(stream: readonly unknown[]): unknown {
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const ch = stream[i];
    const item = isRecord(ch) && ch.type === 'chunk' && isRecord(ch.chunk) ? ch.chunk : ch;
    if (isRecord(item) && (item.type === 'usage' || isRecord(item.usage))) {
      return isRecord(item.usage) ? item.usage : item;
    }
  }
  return undefined;
}

function extractBuckets(event: DshSessionEvent): UsageBuckets | null {
  const p = event.payload ?? event.data;
  let raw: unknown = event.usage ?? (isRecord(p?.usage) ? p.usage : undefined);
  if (!isRecord(raw) && Array.isArray(p?.stream)) {
    raw = extractStreamUsage(p.stream);
  }
  if (!isRecord(raw)) return null;
  // 仅累加 4 个互斥桶，严禁叠加 reasoningTokens
  return {
    uncachedInput: asCount(raw.uncachedInput ?? raw.inputTokens),
    output: asCount(raw.output ?? raw.outputTokens),
    cacheRead: asCount(raw.cacheRead ?? raw.cacheReadTokens),
    cacheWrite: asCount(raw.cacheWrite ?? raw.cacheWriteTokens),
  };
}

export function extractAskUserClarificationAnswers(
  result: unknown,
): readonly { readonly questionId: string; readonly answer: string }[] | null {
  let cur = parseObj(result);
  for (let i = 0; i < 2 && cur; i += 1) {
    if (isPendingOrErr(cur)) return null;
    if (isRecord(cur.value)) {
      cur = cur.value;
      continue;
    }
    if (Array.isArray(cur.content)) {
      const txt = extractTextBlocks(cur.content);
      cur = txt ? parseObj(txt) : null;
      continue;
    }
    const next = cur.content ?? cur.result;
    if (next === undefined) break;
    cur = parseObj(next);
  }
  if (!cur || isPendingOrErr(cur) || !Array.isArray(cur.answers)) return null;

  const out = cur.answers.filter(isRecord).map((a, i) => {
    const sel = Array.isArray(a.selected)
      ? a.selected
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean)
          .join(', ')
      : (asStr(a.selected)?.trim() ?? '');
    const custom = asStr(a.custom)?.trim() ?? '';
    const fallbackAnswer =
      a.selected === undefined && a.custom === undefined ? (asStr(a.answer)?.trim() ?? '') : '';
    const combined = [sel, custom].filter(Boolean).join('; ');
    return {
      questionId: asStr(a.id) ?? asStr(a.questionId) ?? `Q${i + 1}`,
      answer: combined || fallbackAnswer || '(skipped — default recommended)',
    };
  });
  return out.length > 0 ? out : null;
}

function toMeterSnapshot(m: MeterState, runId: string): RunUsageSnapshot {
  const t = m.runTotals.get(runId);
  if (!t) {
    const unavailable = !m.options.resolveCostUsd;
    return {
      uncachedInput: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      costUsd: unavailable ? null : 0,
      pricingUnavailable: unavailable,
    };
  }
  return {
    uncachedInput: t.uncachedInput,
    output: t.output,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    totalTokens: sumBuckets(t),
    costUsd: t.pricingUnavailable ? null : t.costUsd,
    pricingUnavailable: t.pricingUnavailable,
  };
}

function applyUsageDelta(
  m: MeterState,
  totals: MutableTotals,
  next: UsageBuckets,
  prev: UsageBuckets | null,
  nextCost: number | null,
  prevCost: number | null,
): number {
  totals.uncachedInput += next.uncachedInput - (prev?.uncachedInput ?? 0);
  totals.output += next.output - (prev?.output ?? 0);
  totals.cacheRead += next.cacheRead - (prev?.cacheRead ?? 0);
  totals.cacheWrite += next.cacheWrite - (prev?.cacheWrite ?? 0);
  if (nextCost !== null) {
    totals.costUsd += nextCost - (prevCost ?? 0);
  } else if (!m.options.resolveCostUsd) {
    totals.pricingUnavailable = true;
  }
  return sumBuckets(next) - (prev ? sumBuckets(prev) : 0);
}

function readTrustedOptions(raw: unknown): TrustedClarificationQuestion['options'] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const options: { label: string; description?: string }[] = [];
  const seenLabels = new Set<string>();
  for (const option of raw) {
    if (!isRecord(option)) return null;
    const label = asStr(option.label);
    const { description } = option;
    if (!label || seenLabels.has(label) || (description !== undefined && typeof description !== 'string')) return null;
    seenLabels.add(label);
    options.push({ label, ...(description !== undefined ? { description } : {}) });
  }
  return options;
}

function readTrustedQuestions(raw: unknown, reply = false): readonly TrustedClarificationQuestion[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: TrustedClarificationQuestion[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) return null;
    const id = asStr(entry.id);
    const question = asStr(entry.question);
    const { header } = entry;
    const multiSelect = reply ? entry.multiSelect : entry.multi_select;
    if (!id || !question || seenIds.has(id) || (header !== undefined && typeof header !== 'string') ||
        (multiSelect !== undefined && typeof multiSelect !== 'boolean')) return null;
    const options = readTrustedOptions(entry.options);
    if (!options) return null;
    seenIds.add(id);
    questions.push({ id, question, ...(header !== undefined ? { header } : {}), options,
      ...(multiSelect !== undefined ? { multi_select: multiSelect } : {}) });
  }
  return questions;
}

function readTrustedAnswers(
  raw: unknown,
  questions: readonly TrustedClarificationQuestion[],
): TrustedClarificationReceipt['answers'] | null {
  if (!Array.isArray(raw) || raw.length > questions.length) return null;
  const byId = new Map(questions.map((question) => [question.id, question]));
  const answers: { questionId: string; selected: string[] }[] = [];
  for (const answer of raw) {
    if (!isRecord(answer) || 'custom' in answer || Object.keys(answer).length !== 2 || !Array.isArray(answer.selected)) return null;
    const questionId = asStr(answer.id);
    const question = questionId ? byId.get(questionId) : undefined;
    if (!questionId || !question || (!question.multi_select && answer.selected.length > 1)) return null;
    byId.delete(questionId);
    if (answer.selected.length === 0) continue; // Explicit skip is not a decision.
    const selected: string[] = [];
    for (const label of answer.selected) {
      if (typeof label !== 'string' || selected.includes(label) || !question.options.some((option) => option.label === label)) {
        return null;
      }
      selected.push(label);
    }
    answers.push({ questionId, selected });
  }
  return answers.length > 0 ? answers : null;
}

function parseSingleJsonText(content: unknown): Record<string, unknown> | null {
  if (!Array.isArray(content) || content.length !== 1) return null;
  const block: unknown = content[0];
  return isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? parseObj(block.text) : null;
}

function askPosition(payload: Record<string, unknown>, ptc: boolean, callSeq: unknown): AskPosition | null {
  if (ptc) {
    const rootCallId = asStr(payload.rootCallId);
    const parentCallId = asStr(payload.parentCallId);
    return rootCallId && parentCallId ? { kind: 'ptc', rootCallId, parentCallId } : null;
  }
  const { turn, step } = payload;
  return typeof turn === 'number' && Number.isSafeInteger(turn) && typeof step === 'number' && Number.isSafeInteger(step) &&
    typeof callSeq === 'number' && Number.isSafeInteger(callSeq) && callSeq >= 0 ? { kind: 'tool', turn, step, callSeq } : null;
}

function samePosition(left: AskPosition, right: AskPosition | null): boolean {
  return left.kind === 'ptc'
    ? right?.kind === 'ptc' && left.rootCallId === right.rootCallId && left.parentCallId === right.parentCallId
    : right?.kind === 'tool' && left.turn === right.turn && left.step === right.step && left.callSeq === right.callSeq;
}

function bindTrustedAskCall(
  m: MeterState, sessionId: string, payload: Record<string, unknown>, ptc: boolean, callSeq?: number,
): void {
  const runId = m.options.resolveRunId(sessionId);
  const callId = asStr(ptc ? payload.subCallId : payload.callId);
  const toolName = asStr(payload.name);
  if (!runId || !callId || !toolName || !(m.options.trustedClarificationTools?.has(toolName) ??
      (toolName === 'ask_user_question'))) return;
  const calls = m.trustedAskCalls.get(sessionId) ?? new Map<string, TrustedAskCall>();
  if (calls.has(callId)) return;
  const position = askPosition(payload, ptc, callSeq);
  const args = ptc ? (isRecord(payload.arguments) ? payload.arguments : null)
    : (typeof payload.arguments === 'string' ? parseObj(payload.arguments) : null);
  const questions = readTrustedQuestions(args?.questions);
  if (!position || !questions) return;
  calls.set(callId, { runId, toolName, questions, position, state: 'started' });
  m.trustedAskCalls.set(sessionId, calls);
}

function publishTrustedAnswers(m: MeterState, sessionId: string, callId: string, call: TrustedAskCall, raw: unknown): void {
  call.state = 'settled'; // One final disposition per call, even for a skip, error, or duplicate event.
  const answers = readTrustedAnswers(raw, call.questions);
  if (answers) {
    m.options.onTrustedClarificationResolved?.({ sessionId, callId, toolName: call.toolName, questions: call.questions, answers });
  }
}

function handleTrustedAskReply(m: MeterState, sessionId: string, payload: Record<string, unknown>): void {
  const source = payload.source;
  if (payload.role !== 'user' || !isRecord(source) || source.kind !== 'user-question-reply' ||
      source.outcome !== 'answered') return;
  const callId = asStr(source.callId);
  const call = callId ? m.trustedAskCalls.get(sessionId)?.get(callId) : undefined;
  if (!callId || !call || call.state !== 'pending' || m.options.resolveRunId(sessionId) !== call.runId) return;
  const reply = parseSingleJsonText(payload.content);
  if (!reply || Object.keys(reply).length !== 5 || reply.kind !== 'answer_to_pending_question' ||
      reply.callId !== callId || reply.tool !== call.toolName) return;
  if (JSON.stringify(readTrustedQuestions(reply.questions, true)) !== JSON.stringify(call.questions)) return;
  publishTrustedAnswers(m, sessionId, callId, call, reply.answers);
}

function hasNativeResultSource(message: Record<string, unknown>, callId: string): boolean {
  const { source } = message;
  return message.role === 'tool' && isRecord(source) && source.kind === 'tool' && source.callId === callId;
}

function matchesPtcAskResult(payload: Record<string, unknown>, call: TrustedAskCall): boolean {
  return payload.name === call.toolName && isRecord(payload.arguments) &&
    JSON.stringify(readTrustedQuestions(payload.arguments.questions)) === JSON.stringify(call.questions);
}

function isPendingAskResult(result: Record<string, unknown> | null, callId: string): boolean {
  return result?.pending === true && result.callId === callId && typeof result.message === 'string' &&
    Object.keys(result).length === 3;
}

function handleTrustedAskResult(
  m: MeterState, sessionId: string, payload: Record<string, unknown>, ptc: boolean, sourceSeqs?: readonly number[],
): void {
  const msg = ptc ? payload : payload.message;
  if (!isRecord(msg)) return;
  const callId = asStr(ptc ? payload.subCallId : msg.toolCallId);
  if (!callId) return;
  if (!ptc && !hasNativeResultSource(msg, callId)) return;
  const call = m.trustedAskCalls.get(sessionId)?.get(callId);
  if (!call || call.state !== 'started' || m.options.resolveRunId(sessionId) !== call.runId ||
      !samePosition(call.position, askPosition(payload, ptc, sourceSeqs?.length === 1 ? sourceSeqs[0] : undefined))) return;
  if (ptc && !matchesPtcAskResult(payload, call)) return;
  if (msg.isError !== false || payload.error !== undefined) {
    call.state = 'settled';
    return;
  }
  const result = parseSingleJsonText(msg.content);
  if (isPendingAskResult(result, callId)) {
    call.state = 'pending';
    return;
  }
  publishTrustedAnswers(m, sessionId, callId, call,
    result && Object.keys(result).length === 1 ? result.answers : undefined);
}

/** Use the installed DSH (Session, SessionEvent) ABI. Names, arguments and call identity must
 * originate in the logged native call; a payload-only/legacy event cannot be substituted. */
function handleTrustedClarificationEvent(m: MeterState, sessionId: string, event: ExtendedSessionEvent): void {
  if (!m.options.onTrustedClarificationResolved || !isRecord(event.data) ||
      (event.sessionId !== undefined && event.sessionId !== sessionId) ||
      (event.data.sessionId !== undefined && event.data.sessionId !== sessionId) ||
      event.final === false || event.isFinal === false ||
      (event.status !== undefined && event.status !== 'completed')) return;
  const payload = event.data;
  switch (event.type) {
    case 'tool/call': return bindTrustedAskCall(m, sessionId, payload, false, event.seq);
    case 'tool/ptc-dispatch-start': return bindTrustedAskCall(m, sessionId, payload, true);
    case 'tool/result': return handleTrustedAskResult(m, sessionId, payload, false, event.sourceEventSeqs);
    case 'tool/ptc-dispatch': return handleTrustedAskResult(m, sessionId, payload, true);
    case 'user/message': return handleTrustedAskReply(m, sessionId, payload);
  }
}

function emitClarification(m: MeterState, sid: string | undefined, raw: unknown): boolean {
  const runId = sid && m.options.onClarificationResolved ? m.options.resolveRunId(sid) : undefined;
  const answers = runId ? extractAskUserClarificationAnswers(raw) : null;
  if (runId && answers) {
    m.options.onClarificationResolved?.(runId, answers);
    return true;
  }
  return false;
}

function handleUserMessageEvent(
  m: MeterState,
  first: unknown,
  isPair: boolean,
  event: ExtendedSessionEvent,
  payload: Record<string, unknown> | undefined,
): void {
  if (isRecord(payload?.source) && payload.source.kind === 'user-question-reply') {
    const sid = asStr(event.sessionId) ?? asStr(payload.sessionId);
    const msgContent = isRecord(payload.message) ? payload.message.content : payload.content;
    if (!emitClarification(m, sid, payload) && sid && m.options.onClarificationResolved) {
      const runId = m.options.resolveRunId(sid);
      const txt = extractTextBlocks(msgContent);
      if (runId && txt) {
        m.options.onClarificationResolved(runId, [{ questionId: 'Q1', answer: txt }]);
      }
    }
  }
  if (isPair) {
    m.options.onUserMessage?.(first, event);
  }
}

function resolveToolCallId(
  msg: Record<string, unknown> | undefined,
  payload: Record<string, unknown> | undefined,
): string | undefined {
  for (const cand of [msg?.toolCallId, payload?.callId, payload?.toolCallId, payload?.token]) {
    const s = asStr(cand);
    if (s) return s;
  }
  return undefined;
}

function resolveToolName(
  event: ExtendedSessionEvent,
  payload: Record<string, unknown> | undefined,
  cachedName: string | undefined,
): string | undefined {
  for (const cand of [event.toolName, payload?.toolName, payload?.name, cachedName]) {
    const s = asStr(cand);
    if (s) return s.toLowerCase();
  }
  return undefined;
}

function isToolEventError(
  event: ExtendedSessionEvent,
  payload: Record<string, unknown> | undefined,
  msg: Record<string, unknown> | undefined,
): boolean {
  return (
    event.status === 'denied' ||
    event.status === 'error' ||
    payload?.isError === true ||
    msg?.isError === true ||
    Boolean(payload?.error)
  );
}

function recordReadOnlyAuditCall(
  m: MeterState,
  agentId: string | undefined,
  toolName: string | undefined,
  callId: string | undefined,
  isErr: boolean,
): void {
  if (!agentId || !toolName || !READ_ONLY_AUDIT_TOOLS.has(toolName) || isErr) return;
  if (callId) {
    const callKey = `${agentId}:${callId}`;
    if (m.seenToolCalls.has(callKey)) return;
    m.seenToolCalls.add(callKey);
  }
  m.readOnlyToolCounts.set(agentId, (m.readOnlyToolCounts.get(agentId) ?? 0) + 1);
}

function handleToolSessionEvent(
  m: MeterState,
  event: ExtendedSessionEvent,
  payload: Record<string, unknown> | undefined,
  sessSid: string | undefined,
  isPair: boolean,
): void {
  const msg = isRecord(payload?.message) ? payload.message : undefined;
  const callId = resolveToolCallId(msg, payload);

  if (event.type === 'tool/call') {
    const callName = resolveToolName(event, payload, undefined);
    if (callId && callName) {
      if (m.toolCallsById.size > 1024) m.toolCallsById.clear();
      m.toolCallsById.set(callId, callName);
    }
    if (isPair) return;
  }

  const agentId = asStr(event.agentId) ?? asStr(payload?.agentId) ?? sessSid;
  const cachedName = callId ? m.toolCallsById.get(callId) : undefined;
  const toolName = resolveToolName(event, payload, cachedName);
  if (event.type === 'tool/result' && callId) {
    m.toolCallsById.delete(callId);
  }

  const isErr = isToolEventError(event, payload, msg);
  if (event.type !== 'tool/call' && toolName && ASK_USER_TOOLS.has(toolName)) {
    if (!isErr && event.status !== 'pending') {
      const sid = asStr(event.sessionId) ?? asStr(payload?.sessionId);
      emitClarification(m, sid, msg ?? payload ?? event);
    }
    return;
  }
  recordReadOnlyAuditCall(m, agentId, toolName, callId, isErr);
}

function extractUsageDedupId(
  event: ExtendedSessionEvent,
  payload: Record<string, unknown> | undefined,
): string | undefined {
  const msgId = isRecord(payload?.message) ? asStr(payload.message.id) : undefined;
  const candidates = [
    payload?.messageId,
    msgId,
    event.messageId,
    payload?.turnId,
    payload?.id,
    event.id,
    payload?.attemptId,
    event.attemptId,
  ];
  for (const cand of candidates) {
    const s = asStr(cand);
    if (s) return s;
  }
  return undefined;
}

function getOrCreateRunTotals(m: MeterState, runId: string): MutableTotals {
  let totals = m.runTotals.get(runId);
  if (!totals) {
    totals = {
      uncachedInput: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0,
      pricingUnavailable: !m.options.resolveCostUsd,
    };
    m.runTotals.set(runId, totals);
  }
  return totals;
}

function recordUsageDelta(
  m: MeterState,
  runId: string,
  sessionId: string,
  totals: MutableTotals,
  buckets: UsageBuckets,
  nextCost: number | null,
  isMessage: boolean,
  dedupId: string | undefined,
): number | null {
  if (dedupId) {
    const key = `${sessionId}:${dedupId}`;
    const existing = m.recordedByKey.get(key);
    if (existing?.finalized) return null;
    const prevCost = existing?.costUsd ?? null;
    const delta = applyUsageDelta(m, totals, buckets, existing?.buckets ?? null, nextCost, prevCost);
    m.recordedByKey.set(key, { buckets, costUsd: nextCost ?? prevCost, finalized: isMessage });
    const keys = m.runKeys.get(runId) ?? new Set<string>();
    keys.add(key);
    m.runKeys.set(runId, keys);
    return delta;
  }
  if (isMessage) {
    const prevAnon = m.anonAttemptBySession.get(sessionId);
    const prev = prevAnon && prevAnon.runId === runId ? prevAnon.entry : null;
    if (prev) m.anonAttemptBySession.delete(sessionId);
    return applyUsageDelta(m, totals, buckets, prev?.buckets ?? null, nextCost, prev?.costUsd ?? null);
  }
  const delta = applyUsageDelta(m, totals, buckets, null, nextCost, null);
  m.anonAttemptBySession.set(sessionId, {
    runId,
    entry: { buckets, costUsd: nextCost, finalized: false },
  });
  return delta;
}

function handleAssistantUsageEvent(
  m: MeterState,
  event: ExtendedSessionEvent,
  payload: Record<string, unknown> | undefined,
): void {
  const isFinalFlag = payload?.final ?? payload?.isFinal ?? event.final ?? event.isFinal;
  const isNonFinalAttempt =
    event.type === 'assistant/attempt' &&
    (isFinalFlag === false || (event.status !== undefined && NON_FINAL_STATUSES.has(event.status)));
  if (isNonFinalAttempt) return;

  const sessionId = asStr(event.sessionId) ?? asStr(payload?.sessionId);
  const runId = sessionId ? m.options.resolveRunId(sessionId) : undefined;
  const buckets = runId ? extractBuckets(event) : null;
  if (!sessionId || !runId || !buckets) return;

  const rawCost = m.options.resolveCostUsd?.(buckets, event);
  const nextCost =
    typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  const totals = getOrCreateRunTotals(m, runId);
  const deltaTokens = recordUsageDelta(
    m,
    runId,
    sessionId,
    totals,
    buckets,
    nextCost,
    event.type === 'assistant/message',
    extractUsageDedupId(event, payload),
  );
  if (deltaTokens === null) return;
  m.options.onUsageUpdated?.(runId, deltaTokens, toMeterSnapshot(m, runId), event);
}

function normalizeSessionEvent(
  first: ExtendedSessionEvent,
  second?: DshSessionEvent,
): {
  readonly isPair: boolean;
  readonly sessSid: string | undefined;
  readonly payload: Record<string, unknown> | undefined;
  readonly event: ExtendedSessionEvent;
} {
  const isPair = second !== undefined;
  const raw = (second ?? first) as ExtendedSessionEvent & { readonly data?: Record<string, unknown> };
  const sessSid = isPair ? asStr((first as unknown as { readonly id?: unknown })?.id) : undefined;
  const payload = raw.data ?? raw.payload;
  const event: ExtendedSessionEvent = {
    ...raw,
    ...(sessSid && !raw.sessionId ? { sessionId: sessSid } : {}),
    ...(payload ? { payload } : {}),
  };
  return { isPair, sessSid, payload, event };
}

function dispatchSessionEvent(
  m: MeterState,
  first: ExtendedSessionEvent,
  second?: DshSessionEvent,
): void {
  const { isPair, sessSid, payload, event } = normalizeSessionEvent(first, second);
  if (second && sessSid) handleTrustedClarificationEvent(m, sessSid, second);

  if (event.type === 'job/settled') {
    m.options.onJobSettled?.(event);
    return;
  }
  if (event.type === 'compaction/end') {
    if (!payload?.error) {
      const sid = asStr(event.sessionId) ?? asStr(payload?.sessionId);
      const rid = sid ? m.options.resolveRunId(sid) : undefined;
      if (sid && rid) m.options.onCompactionEnd?.(rid, sid);
    }
    return;
  }
  if (event.type === 'user/message') {
    handleUserMessageEvent(m, first, isPair, event, payload);
    return;
  }
  if (event.type === 'ask_user/resolved') {
    const blocked = event.status === 'denied' || event.status === 'error' || event.status === 'pending';
    if (!blocked) {
      emitClarification(m, asStr(event.sessionId) ?? asStr(payload?.sessionId), payload ?? event);
    }
    return;
  }
  if (TOOL_EVENT_TYPES.has(event.type)) {
    handleToolSessionEvent(m, event, payload, sessSid, isPair);
    return;
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
    handleAssistantUsageEvent(m, event, payload);
  }
}

export function attachSessionEventMeter(
  ctx: DshContext,
  options: SessionEventMeterOptions,
): SessionEventMeter {
  const m: MeterState = {
    options,
    runTotals: new Map(),
    recordedByKey: new Map(),
    runKeys: new Map(),
    anonAttemptBySession: new Map(),
    readOnlyToolCounts: new Map(),
    seenToolCalls: new Set(),
    toolCallsById: new Map(),
    trustedAskCalls: new Map(),
  };

  // Session events are scoped on DSH; the trusted observer needs the raw Session for every root.
  const eventOptions = options.onTrustedClarificationResolved ? { prepend: false, global: true } : undefined;
  const unsubscribe = ctx.on('session/event', (first: ExtendedSessionEvent, second?: DshSessionEvent) => {
    dispatchSessionEvent(m, first, second);
  }, eventOptions);

  const onToolAsk = (
    exec: { readonly name: string; readonly sessionId?: string; readonly agent?: DshAgent },
    result: unknown,
  ): void => {
    if (!ASK_USER_TOOLS.has(exec.name.toLowerCase())) return;
    const sid = asStr(exec.sessionId) ?? dshAgentSessionId(exec.agent) ?? asStr(exec.agent?.id);
    emitClarification(m, sid, result);
  };

  const unsubscribeToolRes = options.onClarificationResolved
    ? ctx.on('tools/result', (exec, result) => onToolAsk(exec, result))
    : undefined;
  const unsubscribePostExec = options.onClarificationResolved
    ? ctx.on('tools/post-execute', (exec, result, next) => {
        onToolAsk(exec, result);
        return typeof next === 'function' ? next() : undefined;
      })
    : undefined;

  return {
    getUsage: (runId) => toMeterSnapshot(m, runId),
    getReadOnlyToolCount: (agentId) => m.readOnlyToolCounts.get(agentId) ?? 0,
    resetRun: (runId) => {
      m.runTotals.delete(runId);
      const keys = m.runKeys.get(runId);
      if (keys) {
        for (const k of keys) m.recordedByKey.delete(k);
        m.runKeys.delete(runId);
      }
      for (const [sid, anon] of m.anonAttemptBySession) {
        if (anon.runId === runId) m.anonAttemptBySession.delete(sid);
      }
      for (const [sid, calls] of m.trustedAskCalls) {
        for (const [callId, call] of calls) if (call.runId === runId) calls.delete(callId);
        if (calls.size === 0) m.trustedAskCalls.delete(sid);
      }
    },
    dispose: () => {
      m.toolCallsById.clear();
      m.trustedAskCalls.clear();
      disposeDsh(unsubscribe);
      disposeDsh(unsubscribeToolRes);
      disposeDsh(unsubscribePostExec);
    },
  };
}

export function extractModelFamily(model: string | DshLlmModelInfo): string | null {
  const raw =
    typeof model === 'string'
      ? model
      : (asStr(model.family) ?? asStr(model.id) ?? asStr(model.name));
  const leaf = raw?.trim().toLowerCase().split(/[/:]/).pop() ?? '';
  if (!leaf) return null;
  for (const [re, family] of FAMILY_RULES) {
    if (re.test(leaf)) return family;
  }
  return /^([a-z][a-z0-9]*)/.exec(leaf)?.[1] ?? null;
}

export interface DiscoveredModelEntry {
  readonly provider: string;
  readonly model: string;
  readonly family: string;
}

function extractProviderId(p: string | { readonly id: string }): string | undefined {
  if (typeof p === 'string') return p;
  return asStr((p as { provider?: unknown; id?: unknown }).provider) ?? asStr(p.id);
}

export async function discoverModelCatalog(
  ctx: DshContext,
  agent?: DshAgent,
): Promise<readonly DiscoveredModelEntry[]> {
  const llm = probeLlmService(ctx, agent);
  if (!llm?.listModels || typeof llm.listProviders !== 'function') return [];
  try {
    const rawProviders = await llm.listProviders();
    if (!Array.isArray(rawProviders)) return [];
    const providerIds = rawProviders
      .map(extractProviderId)
      .filter((id): id is string => Boolean(id));
    const settled = await Promise.allSettled(
      providerIds.map(async (provider) => {
        const models = await llm.listModels!(provider);
        if (!Array.isArray(models)) return [] as DiscoveredModelEntry[];
        const entries: DiscoveredModelEntry[] = [];
        for (const m of models) {
          const modelId = typeof m === 'string' ? m : (asStr(m.id) ?? asStr(m.name));
          if (!modelId) continue;
          const fam = extractModelFamily(m) ?? provider.toLowerCase();
          entries.push({ provider, model: modelId, family: fam });
        }
        return entries;
      }),
    );
    return settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  } catch {
    return [];
  }
}

export async function detectAvailableModelFamilies(
  ctx: DshContext,
  provider?: string,
  agent?: DshAgent,
): Promise<number> {
  const llm = probeLlmService(ctx, agent);
  if (!llm?.listModels) return 1;
  try {
    let models: readonly (string | DshLlmModelInfo)[];
    if (provider === undefined && typeof llm.listProviders === 'function') {
      const providers = await llm.listProviders();
      const pids = (Array.isArray(providers) ? providers : [])
        .map(extractProviderId)
        .filter((id): id is string => Boolean(id));
      const settled = await Promise.allSettled(pids.map((pid) => llm.listModels!(pid)));
      models = settled.flatMap((r) =>
        r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : [],
      );
    } else if (provider !== undefined) {
      models = await llm.listModels(provider);
    } else {
      // No listProviders and no explicit provider: never call listModels(undefined) (DSH throws NO_ADAPTER).
      return 1;
    }
    if (!Array.isArray(models) || models.length === 0) return 1;
    const families = models.map(extractModelFamily).filter((f): f is string => f !== null);
    return Math.max(1, new Set(families).size);
  } catch {
    return 1;
  }
}

export function isWeakSandbox(agent?: DshAgent, ctx?: DshContext): boolean {
  const policy = (ctx ?? agent?.ctx)?.get?.('sandboxPolicy');
  const mode = (policy?.resolve?.({ session: agent?.session })?.mode ?? agent?.sandboxMode)?.trim();
  return !mode || mode === 'danger-full-access';
}
