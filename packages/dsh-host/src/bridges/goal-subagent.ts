/**
 * Goal 长跑驱动与 Fresh Subagent 派发桥接（Layer 2：模型路由 + 零 LLM 预热 + 子代理策略登记）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §4.4、§5.3、§6.1。
 */
import {
  capsuleBytes, routeModelForTask, truncateUtf8,
  type ContextPrewarmerPort, type ModelRouteDecision, type PrewarmContextPack, type TaskPhase,
} from '@berrycode/core';
import { detectAvailableModelFamilies, probeGoalsService, probeSubagentsService } from '../capabilities.js';
import type { DshAgent, DshContext, DshPluginConfig } from '../dsh-types.js';
import type { BerrycodeRuntimeState, ChildGuardPolicy } from '../service.js';

export const SUBAGENT_PREWARM_MAX_BYTES = 2200;

export interface EnsureRunGoalDriverInput { readonly runId: string; readonly objective: string; readonly sessionId?: string; readonly maxGoalRounds?: number; }
export interface EnsureRunGoalDriverResult { readonly driver: 'goals' | 'followup' | 'none'; readonly goal?: unknown; }
export interface DispatchFreshSubagentDeps { readonly state: BerrycodeRuntimeState; readonly config?: DshPluginConfig; readonly prewarmer?: ContextPrewarmerPort; }
export interface DispatchFreshSubagentInput {
  readonly runId: string; readonly unitId: string; readonly phase: TaskPhase;
  readonly touchedPaths: readonly string[]; readonly mechanical: boolean; readonly prompt: string;
  readonly parentAgent?: DshAgent; readonly readOnly?: boolean; readonly provider?: string; readonly repoRoot?: string;
}
export interface DispatchFreshSubagentResult { readonly route: ModelRouteDecision; readonly prewarmBytes: number; readonly activation: unknown; }

const pickStr = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const runGoals = new Map<string, { readonly goalId: string; readonly revision?: number }>();
const extractGoalRef = (v: unknown) => { const r = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null; const goalId = pickStr(r?.id) ?? pickStr(r?.goalId); return goalId ? (typeof r?.revision === 'number' ? { goalId, revision: r.revision } : { goalId }) : null; };

function formatPrewarmBlock(pack: PrewarmContextPack, maxBytes = SUBAGENT_PREWARM_MAX_BYTES): string {
  const sections: string[] = [];
  if (pack.reuseCatalog.trim()) sections.push(`[L1 Reuse Catalog]\n${pack.reuseCatalog.trim()}`);
  const details: string[] = [];
  if (pack.neighborExports.trim()) details.push(`Exports:\n${pack.neighborExports.trim()}`);
  if (pack.coChangeHints.length > 0) details.push(`Co-change: ${pack.coChangeHints.join(', ')}`);
  if (pack.relevantNotes.length > 0) details.push(`Notes:\n${pack.relevantNotes.join('\n')}`);
  if (pack.curiaActivePointers.length > 0) details.push(`Curia:\n${pack.curiaActivePointers.join('\n')}`);
  if (details.length > 0) sections.push(`[Prewarm Context]\n${details.join('\n')}`);
  return sections.length === 0 ? '' : truncateUtf8(sections.join('\n\n'), Math.max(0, Math.min(maxBytes, SUBAGENT_PREWARM_MAX_BYTES)));
}

function resolveRootSessionAndRepo(state: BerrycodeRuntimeState, input: DispatchFreshSubagentInput) {
  const fallbackRoot = input.repoRoot ?? input.parentAgent?.workspaceRoot ?? input.parentAgent?.cwd ?? process.cwd();
  const parentSid = input.parentAgent?.sessionId;
  if (parentSid) {
    const root = state.resolveRootSession(parentSid);
    return { rootSession: root, repoRoot: input.repoRoot ?? state.sessionToRun.get(root)?.workspaceRoot ?? fallbackRoot };
  }
  for (const [sid, binding] of state.sessionToRun) if (binding.runId === input.runId) return { rootSession: sid, repoRoot: input.repoRoot ?? binding.workspaceRoot };
  return { rootSession: input.parentAgent?.id ? state.resolveRootSession(input.parentAgent.id) : null, repoRoot: fallbackRoot };
}

function registerChildActivation(state: BerrycodeRuntimeState, activation: unknown, rootSession: string | null, policy: ChildGuardPolicy): void {
  const rec = typeof activation === 'object' && activation !== null ? (activation as Record<string, unknown>) : null;
  const nested = rec && typeof rec.agent === 'object' && rec.agent !== null ? (rec.agent as Record<string, unknown>) : null;
  const childId = pickStr(activation) ?? pickStr(rec?.agentId) ?? pickStr(rec?.id) ?? pickStr(nested?.id);
  const childSessionId = pickStr(rec?.sessionId) ?? pickStr(nested?.sessionId);
  if (childId && childSessionId) state.childAgentToSession.set(childId, childSessionId);
  for (const id of new Set([childId, childSessionId].filter((v): v is string => v !== null))) {
    state.childPolicies.set(id, policy);
    if (rootSession) state.childToRootSession.set(id, rootSession);
  }
}

/** 优先挂载原生 ctx.goals 驱动长跑；精简 Profile 缺失时无异常降级至 agent.followup。 */
export async function ensureRunGoalDriver(ctx: DshContext, agent: DshAgent | undefined, input: EnsureRunGoalDriverInput): Promise<EnsureRunGoalDriverResult> {
  const goals = probeGoalsService(ctx, agent), sid = input.sessionId ?? agent?.sessionId;
  if (goals?.create) {
    try {
      const goal = await goals.create({ objective: input.objective, ...(sid ? { sessionId: sid } : {}), ...(input.maxGoalRounds !== undefined ? { maxGoalRounds: input.maxGoalRounds } : {}) });
      const ref = extractGoalRef(goal);
      if (ref) runGoals.set(input.runId, ref);
      return { driver: 'goals', goal };
    } catch { /* fallback to agent.followup */ }
  }
  if (typeof agent?.followup === 'function') {
    try { await agent.followup(`[BERRYCODE RUN ${input.runId}] Continue driving objective: ${input.objective}`); return { driver: 'followup' }; } catch { /* zero-throw contract */ }
  }
  return { driver: 'none' };
}

/** 安全释放（暂停）活跃 Run 的原生 Goal 驱动；缺失服务或调用失败时零异常返回 false。 */
export async function releaseRunGoal(ctx: DshContext, agent: DshAgent | undefined, runId: string, _reason?: string): Promise<boolean> {
  const goals = probeGoalsService(ctx, agent);
  if (!goals?.update) return false;
  try {
    const cached = runGoals.get(runId), ref = (goals.get ? extractGoalRef(await goals.get(agent?.sessionId)) : null) ?? cached ?? (goals.get ? null : { goalId: runId });
    if (!ref) return false;
    await goals.update({ goalId: ref.goalId, ...(ref.revision !== undefined ? { revision: ref.revision } : {}), action: 'pause' });
    runGoals.delete(runId);
    return true;
  } catch { return false; }
}
export function clearRunGoalRef(runId: string): void { runGoals.delete(runId); }

/** 派发隔离 Fresh Subagent：动态路由模型、注入 <=2.2KB 预热包（零主控污染）并登记子代理守卫策略。 */
export async function dispatchFreshSubagent(
  ctx: DshContext,
  deps: DispatchFreshSubagentDeps,
  input: DispatchFreshSubagentInput,
): Promise<DispatchFreshSubagentResult> {
  const availableFamilies = await detectAvailableModelFamilies(ctx, input.provider, input.parentAgent);
  const route = routeModelForTask({
    phase: input.phase, touchedPaths: input.touchedPaths, mechanical: input.mechanical, availableFamilies,
    ...(deps.config?.economyMechanical !== undefined ? { economyMechanical: deps.config.economyMechanical } : {}),
  });
  const { rootSession, repoRoot } = resolveRootSessionAndRepo(deps.state, input);
  const pack = deps.prewarmer
    ? await deps.prewarmer.buildSubagentPack({ repoRoot, runId: input.runId, unitId: input.unitId, targetPaths: input.touchedPaths, maxBytes: SUBAGENT_PREWARM_MAX_BYTES })
    : null;
  const prewarmBlock = pack ? formatPrewarmBlock(pack, SUBAGENT_PREWARM_MAX_BYTES) : '';
  const prewarmBytes = prewarmBlock ? capsuleBytes(prewarmBlock) : 0;
  const fullPrompt = prewarmBlock ? `${prewarmBlock}\n\n${input.prompt}` : input.prompt;
  const agentOptions = route.selection === 'inherit' ? {} : { selection: route.selection, preferOrthogonalFamily: route.preferOrthogonalFamily };
  const activation = await probeSubagentsService(ctx, input.parentAgent)?.startActivation?.({
    prompt: fullPrompt, maxDepth: 1, ...(input.parentAgent ? { parent: input.parentAgent } : {}), agentOptions,
  });
  registerChildActivation(deps.state, activation, rootSession, input.readOnly ? 'readonly' : 'r1_r4');
  return { route, prewarmBytes, activation };
}
