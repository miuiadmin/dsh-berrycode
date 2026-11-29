/** DSH 0.2.2-rc.5 原生能力探测门面与单一全局 session/event 计量订阅（Layer 2）。契约依据：.agents/plans/dsh-host/design.md §3 与 docs/ARCHITECTURE.md §6.1。 */
import { fileURLToPath } from 'node:url';
import { disposeDsh, dshAgentSessionId, type DshAgent, type DshContext, type DshDisposable, type DshGoalsService, type DshLlmModelInfo, type DshLlmService, type DshSessionEvent, type DshSubagentsService, type DshTokenMeterService, type DshWorkflowEngine } from './dsh-types.js';
const DEFAULT_SKILL_FS_MODULE = '@deepseek-ai/dsh-skill-filesystem', DEFAULT_PROVIDER_NAME = 'dsh-berrycode';
const TOOL_EVENT_TYPES = new Set(['tool/call', 'tool/result', 'tool/executed', 'tool/completed', 'tools/post-execute']);
const ASK_USER_TOOLS = new Set(['ask_user_question', 'mcp__hapi__ask_user_question']);
const NON_FINAL_STATUSES = new Set(['streaming', 'pending', 'in_progress']);
const FAMILY_RULES: readonly (readonly [RegExp, string])[] = [
  [/^claude/, 'claude'], [/^deepseek/, 'deepseek'], [/^(?:gpt|o[1-9]|chatgpt|codex)(?:[-._]|$)/, 'openai'],
  [/^gemini/, 'gemini'], [/^qwen/, 'qwen'], [/^llama/, 'llama'], [/^(?:mistral|mixtral|codestral)/, 'mistral'], [/^grok/, 'grok'], [/^(?:kimi|moonshot)/, 'kimi'], [/^glm/, 'glm'],
];
export const READ_ONLY_AUDIT_TOOLS: ReadonlySet<string> = new Set(['read', 'read_file', 'read_image', 'grep', 'glob', 'list_files', 'ls', 'find', 'search', 'stat', 'working_directory', 'list_agents', 'get_goal', 'job_list', 'job_output', 'git_status', 'git_diff', 'git_log']);
export interface UsageBuckets { readonly uncachedInput: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; }
export interface RunUsageSnapshot extends UsageBuckets { readonly totalTokens: number; readonly costUsd: number | null; readonly pricingUnavailable: boolean; }
export interface MountBundledSkillsOptions { readonly bundledSkillDir?: string; readonly providerName?: string; readonly loadSkillFilesystem?: () => Promise<unknown>; }
export interface SessionEventMeterOptions {
  readonly resolveRunId: (sessionId: string) => string | null | undefined;
  readonly onJobSettled?: (event: DshSessionEvent) => void;
  readonly onUsageUpdated?: (runId: string, deltaTokens: number, snapshot: RunUsageSnapshot, event: DshSessionEvent) => void;
  readonly onClarificationResolved?: (runId: string, answers: readonly { readonly questionId: string; readonly answer: string }[]) => void;
  readonly onUserMessage?: (session: unknown, event: DshSessionEvent) => void;
  readonly resolveCostUsd?: (buckets: UsageBuckets, event: DshSessionEvent) => number | null | undefined;
}
export interface SessionEventMeter { readonly getUsage: (runId: string) => RunUsageSnapshot; readonly getReadOnlyToolCount: (agentId: string) => number; readonly resetRun: (runId: string) => void; readonly dispose: () => void; }
interface ExtendedSessionEvent extends DshSessionEvent { readonly id?: string; readonly messageId?: string; readonly attemptId?: string; readonly final?: boolean; readonly isFinal?: boolean; }
interface UsageEntry { buckets: UsageBuckets; costUsd: number | null; finalized: boolean; }
interface MutableTotals { uncachedInput: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number; pricingUnavailable: boolean; }
export function probeToolForAgent(ctx: DshContext, toolName: string, agent?: DshAgent): unknown {
  const fromCtx = (ctx.tools ?? ctx.get?.('tools'))?.get?.(toolName, agent);
  return fromCtx !== undefined ? fromCtx : (agent?.ctx?.tools ?? agent?.ctx?.get?.('tools'))?.get?.(toolName, agent);
}
export function probeServiceForAgent<T = unknown>(ctx: DshContext, serviceName: string, agent?: DshAgent): T | undefined {
  const fromAgent = agent?.ctx?.get?.<T>(serviceName);
  if (fromAgent !== undefined) return fromAgent;
  let fromPreset: T | undefined;
  if (agent) { try { fromPreset = (ctx.get?.('agentPresets') ?? ctx.agentPresets)?.serviceFor?.<T>(agent, serviceName); } catch { /* real DSH requires agent.ctx */ } }
  return fromPreset !== undefined ? fromPreset : ctx.get?.<T>(serviceName);
}
export const probeWorkflowEngine = (ctx: DshContext, agent?: DshAgent): DshWorkflowEngine | undefined => probeServiceForAgent<DshWorkflowEngine>(ctx, 'workflowEngine', agent);
export const probeGoalsService = (ctx: DshContext, agent?: DshAgent): DshGoalsService | undefined => probeServiceForAgent<DshGoalsService>(ctx, 'goals', agent);
export const probeSubagentsService = (ctx: DshContext, agent?: DshAgent): DshSubagentsService | undefined => probeServiceForAgent<DshSubagentsService>(ctx, 'subagents', agent);
export const probeAskUserTool = (ctx: DshContext, agent?: DshAgent): unknown => probeToolForAgent(ctx, 'ask_user_question', agent) ?? probeToolForAgent(ctx, 'mcp__hapi__ask_user_question', agent);
export const probeTokenMeter = (ctx: DshContext, agent?: DshAgent): DshTokenMeterService | undefined => probeServiceForAgent<DshTokenMeterService>(ctx, 'tokenMeter', agent);
export const probeLlmService = (ctx: DshContext, agent?: DshAgent): DshLlmService | undefined => probeServiceForAgent<DshLlmService>(ctx, 'llm', agent);
export const probeSpillStore = (ctx: DshContext, agent?: DshAgent): unknown => probeServiceForAgent(ctx, 'spillStore', agent);
export async function readContextPressure(ctx: DshContext, agent?: DshAgent, session?: unknown): Promise<unknown> {
  const meter = probeTokenMeter(ctx, agent);
  if (typeof meter?.contextPressure !== 'function') return null;
  try { return (await meter.contextPressure(session)) ?? null; } catch { return null; }
}
export function mountBundledSkills(ctx: DshContext, options: MountBundledSkillsOptions = {}): DshDisposable {
  if (typeof ctx.inject !== 'function') return undefined;
  const bundledSkillDir = options.bundledSkillDir ?? fileURLToPath(new URL('../skills/', import.meta.url));
  const providerName = options.providerName ?? DEFAULT_PROVIDER_NAME, loader = options.loadSkillFilesystem ?? (() => import(String(DEFAULT_SKILL_FS_MODULE)));
  return ctx.inject(['skills'], async (skillCtx) => {
    let skillFilesystem: unknown;
    try { skillFilesystem = await loader(); } catch { return; }
    if (!skillFilesystem || typeof skillCtx.plugin !== 'function') return;
    skillCtx.plugin(skillFilesystem, { providerName, includeDefaultRoots: false, bundledSkillDir, watch: false });
  });
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const asCount = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const sumBuckets = (b: UsageBuckets): number => b.uncachedInput + b.output + b.cacheRead + b.cacheWrite;
const parseObj = (v: unknown): Record<string, unknown> | null => { if (typeof v === 'string') { try { const p: unknown = JSON.parse(v); return isRecord(p) ? p : null; } catch { return null; } } return isRecord(v) ? v : null; };
const isPendingOrErr = (r: Record<string, unknown>): boolean => r.isError === true || r.status === 'pending' || r.pending === true;
const extractTextBlocks = (v: unknown): string | null => Array.isArray(v) ? (v.filter((b): b is Record<string, unknown> => isRecord(b) && b.type === 'text' && typeof b.text === 'string').map((b) => String(b.text)).join('\n').trim() || null) : null;
function extractBuckets(event: DshSessionEvent): UsageBuckets | null {
  const p = event.payload ?? event.data;
  let raw: unknown = event.usage ?? (isRecord(p?.usage) ? p.usage : undefined);
  if (!isRecord(raw) && Array.isArray(p?.stream)) {
    for (let i = p.stream.length - 1; i >= 0; i -= 1) { const ch = p.stream[i], item = isRecord(ch) && ch.type === 'chunk' && isRecord(ch.chunk) ? ch.chunk : ch; if (isRecord(item) && (item.type === 'usage' || isRecord(item.usage))) { raw = isRecord(item.usage) ? item.usage : item; break; } }
  }
  if (!isRecord(raw)) return null;
  // 仅累加 4 个互斥桶，严禁叠加 reasoningTokens
  return { uncachedInput: asCount(raw.uncachedInput ?? raw.inputTokens), output: asCount(raw.output ?? raw.outputTokens), cacheRead: asCount(raw.cacheRead ?? raw.cacheReadTokens), cacheWrite: asCount(raw.cacheWrite ?? raw.cacheWriteTokens) };
}
export function extractAskUserClarificationAnswers(result: unknown): readonly { readonly questionId: string; readonly answer: string }[] | null {
  let cur = parseObj(result);
  for (let i = 0; i < 2 && cur; i += 1) {
    if (isPendingOrErr(cur)) return null;
    if (isRecord(cur.value)) { cur = cur.value; continue; }
    if (Array.isArray(cur.content)) { const txt = extractTextBlocks(cur.content); cur = txt ? parseObj(txt) : null; continue; }
    const n = cur.content ?? cur.result;
    if (n === undefined) break;
    cur = parseObj(n);
  }
  if (!cur || isPendingOrErr(cur) || !Array.isArray(cur.answers)) return null;
  const out = cur.answers.filter(isRecord).map((a, i) => {
    const sel = Array.isArray(a.selected) ? a.selected.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean).join(', ') : (asStr(a.selected)?.trim() ?? '');
    return { questionId: asStr(a.id) ?? asStr(a.questionId) ?? `Q${i + 1}`, answer: [sel, asStr(a.custom)?.trim() ?? ''].filter(Boolean).join('; ') || (a.selected === undefined && a.custom === undefined ? (asStr(a.answer)?.trim() ?? '') : '') || '(skipped — default recommended)' };
  });
  return out.length > 0 ? out : null;
}
export function attachSessionEventMeter(ctx: DshContext, options: SessionEventMeterOptions): SessionEventMeter {
  const runTotals = new Map<string, MutableTotals>(), recordedByKey = new Map<string, UsageEntry>(), runKeys = new Map<string, Set<string>>();
  const anonAttemptBySession = new Map<string, { readonly runId: string; readonly entry: UsageEntry }>(), readOnlyToolCounts = new Map<string, number>();
  const seenToolCalls = new Set<string>(), toolCallsById = new Map<string, string>();
  const toSnapshot = (runId: string): RunUsageSnapshot => {
    const t = runTotals.get(runId);
    if (!t) { const u = !options.resolveCostUsd; return { uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: u ? null : 0, pricingUnavailable: u }; }
    return { uncachedInput: t.uncachedInput, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, totalTokens: sumBuckets(t), costUsd: t.pricingUnavailable ? null : t.costUsd, pricingUnavailable: t.pricingUnavailable };
  };
  const applyDelta = (totals: MutableTotals, next: UsageBuckets, prev: UsageBuckets | null, nextCost: number | null, prevCost: number | null): number => {
    totals.uncachedInput += next.uncachedInput - (prev?.uncachedInput ?? 0); totals.output += next.output - (prev?.output ?? 0);
    totals.cacheRead += next.cacheRead - (prev?.cacheRead ?? 0); totals.cacheWrite += next.cacheWrite - (prev?.cacheWrite ?? 0);
    if (nextCost !== null) totals.costUsd += nextCost - (prevCost ?? 0); else if (!options.resolveCostUsd) totals.pricingUnavailable = true;
    return sumBuckets(next) - (prev ? sumBuckets(prev) : 0);
  };
  const emitClarification = (sid: string | undefined, raw: unknown): boolean => {
    const runId = sid && options.onClarificationResolved ? options.resolveRunId(sid) : undefined;
    const answers = runId ? extractAskUserClarificationAnswers(raw) : null;
    if (runId && answers) { options.onClarificationResolved?.(runId, answers); return true; }
    return false;
  };
  const unsubscribe = ctx.on('session/event', (first: ExtendedSessionEvent, second?: DshSessionEvent) => {
    const isPair = second !== undefined, raw = (second ?? first) as ExtendedSessionEvent & { readonly data?: Record<string, unknown> };
    const sessSid = isPair ? asStr((first as unknown as { readonly id?: unknown })?.id) : undefined, payload = raw.data ?? raw.payload;
    const event: ExtendedSessionEvent = { ...raw, ...(sessSid && !raw.sessionId ? { sessionId: sessSid } : {}), ...(payload ? { payload } : {}) };
    if (event.type === 'job/settled') { options.onJobSettled?.(event); return; }
    if (event.type === 'user/message') {
      if (isRecord(payload?.source) && payload.source.kind === 'user-question-reply') {
        const sid = asStr(event.sessionId) ?? asStr(payload.sessionId), msgContent = isRecord(payload.message) ? payload.message.content : payload.content;
        if (!emitClarification(sid, payload) && sid && options.onClarificationResolved) {
          const runId = options.resolveRunId(sid), txt = extractTextBlocks(msgContent);
          if (runId && txt) options.onClarificationResolved(runId, [{ questionId: 'Q1', answer: txt }]);
        }
      }
      if (isPair) options.onUserMessage?.(first, event);
      return;
    }
    if (event.type === 'ask_user/resolved') { if (event.status !== 'denied' && event.status !== 'error' && event.status !== 'pending') emitClarification(asStr(event.sessionId) ?? asStr(payload?.sessionId), payload ?? event); return; }
    if (TOOL_EVENT_TYPES.has(event.type)) {
      const msg = isRecord(payload?.message) ? payload.message : undefined;
      const callId = asStr(msg?.toolCallId) ?? asStr(payload?.callId) ?? asStr(payload?.toolCallId) ?? asStr(payload?.token);
      if (event.type === 'tool/call') {
        const callName = (asStr(event.toolName) ?? asStr(payload?.toolName) ?? asStr(payload?.name))?.toLowerCase();
        if (callId && callName) { if (toolCallsById.size > 1024) toolCallsById.clear(); toolCallsById.set(callId, callName); }
        if (isPair) return;
      }
      const agentId = asStr(event.agentId) ?? asStr(payload?.agentId) ?? sessSid;
      const toolName = (asStr(event.toolName) ?? asStr(payload?.toolName) ?? asStr(payload?.name) ?? (callId ? toolCallsById.get(callId) : undefined))?.toLowerCase();
      if (event.type === 'tool/result' && callId) toolCallsById.delete(callId);
      const isErr = event.status === 'denied' || event.status === 'error' || payload?.isError === true || msg?.isError === true || Boolean(payload?.error);
      if (event.type !== 'tool/call' && toolName && ASK_USER_TOOLS.has(toolName)) { if (!isErr && event.status !== 'pending') emitClarification(asStr(event.sessionId) ?? asStr(payload?.sessionId), msg ?? payload ?? event); return; }
      if (!agentId || !toolName || !READ_ONLY_AUDIT_TOOLS.has(toolName) || isErr) return;
      if (callId) { const callKey = `${agentId}:${callId}`; if (seenToolCalls.has(callKey)) return; seenToolCalls.add(callKey); }
      readOnlyToolCounts.set(agentId, (readOnlyToolCounts.get(agentId) ?? 0) + 1);
      return;
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return;
    const isFinalFlag = payload?.final ?? payload?.isFinal ?? event.final ?? event.isFinal;
    if (event.type === 'assistant/attempt' && (isFinalFlag === false || (event.status !== undefined && NON_FINAL_STATUSES.has(event.status)))) return;
    const sessionId = asStr(event.sessionId) ?? asStr(payload?.sessionId), runId = sessionId ? options.resolveRunId(sessionId) : undefined, buckets = runId ? extractBuckets(event) : null;
    if (!sessionId || !runId || !buckets) return;
    const rawCost = options.resolveCostUsd?.(buckets, event), nextCost = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
    let totals = runTotals.get(runId);
    if (!totals) { totals = { uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, pricingUnavailable: !options.resolveCostUsd }; runTotals.set(runId, totals); }
    const msgId = isRecord(payload?.message) ? asStr(payload.message.id) : undefined, isMessage = event.type === 'assistant/message';
    const dedupId = asStr(payload?.messageId) ?? msgId ?? asStr(event.messageId) ?? asStr(payload?.turnId) ?? asStr(payload?.id) ?? asStr(event.id) ?? asStr(payload?.attemptId) ?? asStr(event.attemptId);
    let deltaTokens: number;
    if (dedupId) {
      const key = `${sessionId}:${dedupId}`, existing = recordedByKey.get(key);
      if (existing?.finalized) return;
      const prevCost = existing?.costUsd ?? null;
      deltaTokens = applyDelta(totals, buckets, existing?.buckets ?? null, nextCost, prevCost);
      recordedByKey.set(key, { buckets, costUsd: nextCost ?? prevCost, finalized: isMessage });
      const keys = runKeys.get(runId) ?? new Set<string>(); keys.add(key); runKeys.set(runId, keys);
    } else if (isMessage) {
      const prevAnon = anonAttemptBySession.get(sessionId), prev = prevAnon && prevAnon.runId === runId ? prevAnon.entry : null;
      if (prev) anonAttemptBySession.delete(sessionId);
      deltaTokens = applyDelta(totals, buckets, prev?.buckets ?? null, nextCost, prev?.costUsd ?? null);
    } else {
      deltaTokens = applyDelta(totals, buckets, null, nextCost, null);
      anonAttemptBySession.set(sessionId, { runId, entry: { buckets, costUsd: nextCost, finalized: false } });
    }
    options.onUsageUpdated?.(runId, deltaTokens, toSnapshot(runId), event);
  });
  const onToolAsk = (exec: { readonly name: string; readonly sessionId?: string; readonly agent?: DshAgent }, result: unknown): void => {
    if (ASK_USER_TOOLS.has(exec.name.toLowerCase())) emitClarification(asStr(exec.sessionId) ?? dshAgentSessionId(exec.agent) ?? asStr(exec.agent?.id), result);
  };
  const unsubscribeToolRes = options.onClarificationResolved ? ctx.on('tools/result', (exec, result) => onToolAsk(exec, result)) : undefined;
  const unsubscribePostExec = options.onClarificationResolved ? ctx.on('tools/post-execute', (exec, result, next) => { onToolAsk(exec, result); return typeof next === 'function' ? next() : undefined; }) : undefined;
  return {
    getUsage: toSnapshot, getReadOnlyToolCount: (agentId) => readOnlyToolCounts.get(agentId) ?? 0,
    resetRun: (runId) => { runTotals.delete(runId); const keys = runKeys.get(runId); if (keys) { for (const k of keys) recordedByKey.delete(k); runKeys.delete(runId); } for (const [sid, anon] of anonAttemptBySession) if (anon.runId === runId) anonAttemptBySession.delete(sid); },
    dispose: () => { toolCallsById.clear(); disposeDsh(unsubscribe); disposeDsh(unsubscribeToolRes); disposeDsh(unsubscribePostExec); },
  };
}
export function extractModelFamily(model: string | DshLlmModelInfo): string | null {
  const raw = typeof model === 'string' ? model : (asStr(model.family) ?? asStr(model.id) ?? asStr(model.name)), leaf = raw?.trim().toLowerCase().split(/[/:]/).pop() ?? '';
  if (!leaf) return null;
  for (const [re, family] of FAMILY_RULES) if (re.test(leaf)) return family;
  return /^([a-z][a-z0-9]*)/.exec(leaf)?.[1] ?? null;
}
export async function detectAvailableModelFamilies(ctx: DshContext, provider?: string, agent?: DshAgent): Promise<number> {
  const llm = probeLlmService(ctx, agent);
  if (!llm?.listModels) return 1;
  try {
    let models: readonly (string | DshLlmModelInfo)[];
    if (provider === undefined && typeof llm.listProviders === 'function') {
      const providers = await llm.listProviders(), settled = await Promise.allSettled((Array.isArray(providers) ? providers : []).map((p) => llm.listModels!(typeof p === 'string' ? p : p.id)));
      models = settled.flatMap((r) => (r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []));
    } else models = await llm.listModels(provider);
    if (!Array.isArray(models) || models.length === 0) return 1;
    return Math.max(1, new Set(models.map(extractModelFamily).filter((f): f is string => f !== null)).size);
  } catch { return 1; }
}
export function isWeakSandbox(agent?: DshAgent, ctx?: DshContext): boolean {
  const mode = ((ctx ?? agent?.ctx)?.get?.('sandboxPolicy')?.resolve?.({ session: agent?.session })?.mode ?? agent?.sandboxMode)?.trim();
  return !mode || mode === 'danger-full-access';
}
