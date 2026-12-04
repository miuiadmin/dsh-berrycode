/**
 * Goal 长跑驱动与 Fresh Subagent 派发桥接（Layer 2：模型路由 + 零 LLM 预热 + 子代理策略登记）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §4.4、§5.3、§6.1。
 */
import { randomUUID } from 'node:crypto';
import {
  PREWARM_PACK_MAX_BYTES,
  capsuleBytes,
  resolveModelTarget,
  routeModelForTask,
  truncateUtf8,
  type ContextPrewarmerPort,
  type ModelRouteDecision,
  type PrewarmContextPack,
  type ResolvedModelTarget,
  type TaskPhase,
} from '@berrycode/core';
import {
  detectAvailableModelFamilies,
  discoverModelCatalog,
  extractModelFamily,
  probeGoalsService,
  probeSubagentsService,
} from '../capabilities.js';
import {
  dshAgentSessionId,
  type DshAgent,
  type DshContext,
  type DshGoalsService,
  type DshPluginConfig,
  type DshSubagentActivationOptions,
} from '../dsh-types.js';
import type { BerrycodeRuntimeState, ChildGuardPolicy } from '../service.js';
import { fenceUntrusted } from '../untrusted-fence.js';
import { withPendingReadonlySpawn } from './workflow-readonly-surface.js';

/** V2-R11: alias of the single-source pack cap in @berrycode/core (kept for existing importers). */
export const SUBAGENT_PREWARM_MAX_BYTES = PREWARM_PACK_MAX_BYTES;

export interface EnsureRunGoalDriverInput {
  readonly runId: string;
  readonly objective: string;
  readonly sessionId?: string;
  readonly maxGoalRounds?: number;
}

export interface EnsureRunGoalDriverResult {
  readonly driver: 'goals' | 'followup' | 'none';
  readonly goal?: unknown;
}

export interface DispatchFreshSubagentDeps {
  readonly state: BerrycodeRuntimeState;
  readonly config?: DshPluginConfig;
  readonly prewarmer?: ContextPrewarmerPort;
}

export interface DispatchFreshSubagentInput {
  readonly runId: string;
  readonly unitId: string;
  readonly phase: TaskPhase;
  readonly touchedPaths: readonly string[];
  readonly mechanical: boolean;
  readonly prompt: string;
  readonly parentAgent?: DshAgent;
  readonly readOnly?: boolean;
  readonly provider?: string;
  readonly repoRoot?: string;
}

export interface DispatchFreshSubagentResult {
  readonly route: ModelRouteDecision;
  readonly prewarmBytes: number;
  readonly activation: unknown;
}

interface GoalRef {
  readonly goalId: string;
  readonly revision?: number;
}

const pickStr = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

interface GoalRefStore {
  readonly runGoals: Map<string, GoalRef>;
  readonly releasedRunGoals: Set<string>;
}

const GOAL_REFS_SYMBOL = Symbol.for('dsh-berrycode.goalRefs');
const RUNTIME_STATE_SYMBOL = Symbol.for('dsh-berrycode.runtimeState');
const GOAL_REFS_FALLBACK_SYMBOL = Symbol.for('dsh-berrycode.goalRefsFallback');

function getGoalRefStore(state?: BerrycodeRuntimeState, ctx?: DshContext): GoalRefStore {
  const target =
    state ??
    ((ctx as unknown as Record<symbol, unknown> | undefined)?.[RUNTIME_STATE_SYMBOL] as
      | BerrycodeRuntimeState
      | undefined);
  const holder = (target ?? globalThis) as unknown as Record<symbol, GoalRefStore | undefined>;
  const sym = target ? GOAL_REFS_SYMBOL : GOAL_REFS_FALLBACK_SYMBOL;
  return (holder[sym] ??= { runGoals: new Map(), releasedRunGoals: new Set() });
}

function extractGoalRef(v: unknown): GoalRef | null {
  const r = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  const goalId = pickStr(r?.id) ?? pickStr(r?.goalId);
  if (!goalId) return null;
  return typeof r?.revision === 'number' ? { goalId, revision: r.revision } : { goalId };
}

function formatPrewarmBlock(
  pack: PrewarmContextPack,
  maxBytes = SUBAGENT_PREWARM_MAX_BYTES,
): string {
  const sections: string[] = [];
  const details: string[] = [];
  if (pack.reuseCatalog.trim()) {
    sections.push(`[L1 Reuse Catalog]\n${pack.reuseCatalog.trim()}`);
  }
  if (pack.neighborExports.trim()) {
    details.push(`Exports:\n${pack.neighborExports.trim()}`);
  }
  if (pack.coChangeHints.length > 0) {
    details.push(`Co-change: ${pack.coChangeHints.join(', ')}`);
  }
  if (pack.relevantNotes.length > 0) {
    details.push(`Notes:\n${pack.relevantNotes.join('\n')}`);
  }
  if (pack.curiaActivePointers.length > 0) {
    details.push(`Curia:\n${pack.curiaActivePointers.join('\n')}`);
  }
  if (details.length > 0) {
    sections.push(`[Prewarm Context]\n${details.join('\n')}`);
  }
  if (sections.length === 0) return '';
  const budget = Math.max(0, Math.min(maxBytes, SUBAGENT_PREWARM_MAX_BYTES));
  return truncateUtf8(sections.join('\n\n'), budget);
}

function resolveRootSessionAndRepo(
  state: BerrycodeRuntimeState,
  input: DispatchFreshSubagentInput,
): { readonly rootSession: string | null; readonly repoRoot: string } {
  const fallbackRoot =
    input.repoRoot ??
    input.parentAgent?.session?.header?.cwd ??
    input.parentAgent?.workspaceRoot ??
    input.parentAgent?.cwd ??
    process.cwd();
  const parentSid = dshAgentSessionId(input.parentAgent) ?? input.parentAgent?.id;
  if (parentSid) {
    const root = state.resolveRootSession(parentSid);
    if (state.sessionToRun.has(root)) {
      return {
        rootSession: root,
        repoRoot: input.repoRoot ?? state.sessionToRun.get(root)?.workspaceRoot ?? fallbackRoot,
      };
    }
  }
  for (const [sid, binding] of state.sessionToRun) {
    if (binding.runId === input.runId) {
      return { rootSession: sid, repoRoot: input.repoRoot ?? binding.workspaceRoot };
    }
  }
  return {
    rootSession: parentSid ? state.resolveRootSession(parentSid) : null,
    repoRoot: fallbackRoot,
  };
}

function registerChildActivation(
  state: BerrycodeRuntimeState,
  activation: unknown,
  rootSession: string | null,
  policy: ChildGuardPolicy,
): void {
  const rec =
    typeof activation === 'object' && activation !== null
      ? (activation as Record<string, unknown>)
      : null;
  const nested =
    rec && typeof rec.agent === 'object' && rec.agent !== null
      ? (rec.agent as Record<string, unknown>)
      : null;
  const nestedSess =
    nested && typeof nested.session === 'object' && nested.session !== null
      ? (nested.session as Record<string, unknown>)
      : null;
  const childId =
    pickStr(activation) ??
    pickStr(rec?.childId) ??
    pickStr(rec?.agentId) ??
    pickStr(rec?.id) ??
    pickStr(nested?.id);
  const childSessionId =
    pickStr(rec?.sessionId) ?? pickStr(nested?.sessionId) ?? pickStr(nestedSess?.id);
  if (childId && childSessionId) {
    state.childAgentToSession.set(childId, childSessionId);
  }
  const ids = [childId, childSessionId].filter((v): v is string => v !== null);
  for (const id of new Set(ids)) {
    state.childPolicies.set(id, policy);
    if (rootSession) {
      state.childToRootSession.set(id, rootSession);
    }
  }
}

function markGoalReleased(store: GoalRefStore, runId: string): void {
  store.runGoals.delete(runId);
  store.releasedRunGoals.add(runId);
}

async function releaseRealGoal(
  goals: DshGoalsService,
  agent: DshAgent | undefined,
  runId: string,
  store: GoalRefStore,
): Promise<boolean> {
  if (!agent) return false;
  const live = goals.get ? await goals.get(agent) : null;
  const liveRec =
    typeof live === 'object' && live !== null ? (live as Record<string, unknown>) : null;
  const ref = extractGoalRef(live) ?? store.runGoals.get(runId);
  const phase = liveRec?.phase ?? liveRec?.status;
  if (ref && typeof goals.pause === 'function' && (phase === undefined || phase === 'active')) {
    await goals.pause(agent, { id: ref.goalId, revision: ref.revision ?? 1 });
  } else if (typeof goals.disarm === 'function') {
    await goals.disarm(agent);
  } else {
    return false;
  }
  markGoalReleased(store, runId);
  return true;
}

async function releaseLegacyGoal(
  goals: DshGoalsService,
  agent: DshAgent | undefined,
  runId: string,
  store: GoalRefStore,
): Promise<boolean> {
  const cached = store.runGoals.get(runId);
  const fetched = goals.get ? extractGoalRef(await goals.get(dshAgentSessionId(agent))) : null;
  const ref = fetched ?? cached ?? (goals.get ? null : { goalId: runId });
  if (!ref || !goals.update) return false;
  await goals.update({
    goalId: ref.goalId,
    ...(ref.revision !== undefined ? { revision: ref.revision } : {}),
    action: 'pause',
  });
  markGoalReleased(store, runId);
  return true;
}

/** A human amendment can return an executing run to SCOPING. Do not drive that goal while the user is deciding. */
export async function disarmOwnedGoalForPlanning(ctx: DshContext, agent: DshAgent | undefined, runId: string): Promise<void> {
  const ref = getGoalRefStore(undefined, ctx).runGoals.get(runId);
  const goals = probeGoalsService(ctx, agent);
  if (!ref || !agent || !goals?.get || !goals.disarm) return;
  try {
    const live = extractGoalRef(await goals.get(agent));
    if (live?.goalId === ref.goalId) await goals.disarm(agent);
  } catch {
    // No other goal is an acceptable target.
  }
}

async function resumeOwnedGoal(
  goals: DshGoalsService, agent: DshAgent | undefined, runId: string, store: GoalRefStore,
): Promise<unknown> {
  const owned = store.runGoals.get(runId);
  if (!owned || !agent || !goals.get || !goals.resume) return undefined;
  const live = await goals.get(agent);
  const ref = extractGoalRef(live);
  if (!ref || ref.goalId !== owned.goalId || typeof ref.revision !== 'number') return undefined;
  const view = live as Record<string, unknown>;
  if (view.phase === 'complete') return undefined;
  if (view.phase === 'active' && view.activation === 'armed') return live;
  return goals.resume(agent, { id: ref.goalId, revision: ref.revision });
}

/** 优先挂载原生 ctx.goals 驱动长跑；精简 Profile 缺失时无异常降级至 agent.followup。 */
export async function ensureRunGoalDriver(
  ctx: DshContext,
  agent: DshAgent | undefined,
  input: EnsureRunGoalDriverInput,
  state?: BerrycodeRuntimeState,
): Promise<EnsureRunGoalDriverResult> {
  const goals = probeGoalsService(ctx, agent);
  const sid = input.sessionId ?? dshAgentSessionId(agent);
  const goalStore = getGoalRefStore(state, ctx);
  if (goals?.create) {
    try {
      const resumed = await resumeOwnedGoal(goals, agent, input.runId, goalStore);
      if (resumed) return { driver: 'goals', goal: resumed };
      const req = {
        objective: input.objective,
        ...(input.maxGoalRounds !== undefined ? { maxGoalRounds: input.maxGoalRounds } : {}),
      };
      const isReal = Boolean(
        agent &&
          (typeof goals.pause === 'function' ||
            typeof goals.disarm === 'function' ||
            goals.create.length >= 2 ||
            (agent.session && typeof goals.update !== 'function')),
      );
      const goal = isReal
        ? await goals.create(agent!, req)
        : await goals.create({ ...req, ...(sid ? { sessionId: sid } : {}) });
      const ref = extractGoalRef(goal);
      if (ref) {
        goalStore.runGoals.set(input.runId, ref);
        goalStore.releasedRunGoals.delete(input.runId);
      }
      return { driver: 'goals', goal };
    } catch {
      /* fallback to agent.followup */
    }
  }
  if (typeof agent?.followup === 'function') {
    const text =
      `[BERRYCODE RUN ${input.runId}] Continue driving objective.\n` +
      fenceUntrusted('objective', input.objective);
    const msg = agent.session
      ? ({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'dsh-berrycode' },
        } as const)
      : text;
    try {
      await agent.followup(msg);
      return { driver: 'followup' };
    } catch {
      /* zero-throw contract */
    }
  }
  return { driver: 'none' };
}

/** 安全释放（暂停）活跃 Run 的原生 Goal 驱动；缺失服务或调用失败时零异常返回 false。 */
export async function releaseRunGoal(
  ctx: DshContext,
  agent: DshAgent | undefined,
  runId: string,
  _reason?: string,
  state?: BerrycodeRuntimeState,
): Promise<boolean> {
  const goalStore = getGoalRefStore(state, ctx);
  if (goalStore.releasedRunGoals.has(runId)) return false;
  const goals = probeGoalsService(ctx, agent);
  if (!goals) return false;
  const isReal = typeof goals.pause === 'function' || typeof goals.disarm === 'function';
  if (!isReal && !goals.update) return false;
  try {
    return isReal
      ? await releaseRealGoal(goals, agent, runId, goalStore)
      : await releaseLegacyGoal(goals, agent, runId, goalStore);
  } catch {
    return false;
  }
}

function deleteRunFromStore(store: GoalRefStore | undefined, runId: string): void {
  store?.runGoals.delete(runId);
  store?.releasedRunGoals.delete(runId);
}

export function clearRunGoalRef(runId: string, state?: BerrycodeRuntimeState): void {
  if (state) {
    deleteRunFromStore((state as unknown as Record<symbol, GoalRefStore | undefined>)[GOAL_REFS_SYMBOL], runId);
    return;
  }
  const g = globalThis as unknown as Record<symbol, unknown>;
  deleteRunFromStore(g[GOAL_REFS_FALLBACK_SYMBOL] as GoalRefStore | undefined, runId);
  const retainer = g[Symbol.for('dsh-berrycode.hmrRetainer')] as Map<string, { state?: BerrycodeRuntimeState }> | undefined;
  for (const bucket of retainer?.values() ?? []) {
    deleteRunFromStore((bucket.state as unknown as Record<symbol, GoalRefStore | undefined> | undefined)?.[GOAL_REFS_SYMBOL], runId);
  }
}

function buildRealAgentOptions(
  route: ModelRouteDecision,
  resolvedTarget: ResolvedModelTarget | null,
): DshSubagentActivationOptions['agentOptions'] | undefined {
  if (resolvedTarget) {
    return {
      provider: resolvedTarget.provider,
      model: resolvedTarget.model,
      ...(resolvedTarget.reasoningEffort
        ? { reasoningEffort: resolvedTarget.reasoningEffort }
        : {}),
    };
  }
  const effortMap: Partial<Record<ModelRouteDecision['selection'], string>> = {
    frontier: 'high',
    fast: 'low',
    standard: 'medium',
  };
  const fallbackEffort = effortMap[route.selection];
  return fallbackEffort ? { reasoningEffort: fallbackEffort } : undefined;
}

function buildMockAgentOptions(
  route: ModelRouteDecision,
  resolvedTarget: ResolvedModelTarget | null,
): Record<string, unknown> {
  if (resolvedTarget) {
    return {
      provider: resolvedTarget.provider,
      model: resolvedTarget.model,
      selection: route.selection,
      preferOrthogonalFamily: route.preferOrthogonalFamily,
    };
  }
  if (route.selection === 'inherit') return {};
  return {
    selection: route.selection,
    preferOrthogonalFamily: route.preferOrthogonalFamily,
  };
}

function buildActivationOptions(
  input: DispatchFreshSubagentInput,
  fullPrompt: string,
  route: ModelRouteDecision,
  resolvedTarget: ResolvedModelTarget | null,
): DshSubagentActivationOptions {
  if (input.parentAgent?.session) {
    const realOpts = buildRealAgentOptions(route, resolvedTarget);
    return {
      provider: 'spawn',
      label: input.unitId,
      prompt: [{ type: 'text', text: fullPrompt }],
      parent: input.parentAgent,
      signal: new AbortController().signal,
      delivery: 'caller',
      maxDepth: 1,
      ...(realOpts ? { agentOptions: realOpts } : {}),
    };
  }
  return {
    prompt: fullPrompt,
    maxDepth: 1,
    ...(input.parentAgent ? { parent: input.parentAgent } : {}),
    agentOptions: buildMockAgentOptions(route, resolvedTarget),
  };
}

/** 派发隔离 Fresh Subagent：动态路由模型、注入 <=2.2KB 预热包（零主控污染）并登记子代理守卫策略。 */
export async function dispatchFreshSubagent(
  ctx: DshContext,
  deps: DispatchFreshSubagentDeps,
  input: DispatchFreshSubagentInput,
): Promise<DispatchFreshSubagentResult> {
  const [availableFamilies, catalog] = await Promise.all([
    detectAvailableModelFamilies(ctx, input.provider, input.parentAgent),
    discoverModelCatalog(ctx, input.parentAgent),
  ]);
  const route = routeModelForTask({
    phase: input.phase,
    touchedPaths: input.touchedPaths,
    mechanical: input.mechanical,
    availableFamilies,
    ...(deps.config?.economyMechanical !== undefined
      ? { economyMechanical: deps.config.economyMechanical }
      : {}),
  });
  const parentFamily = input.parentAgent?.model
    ? extractModelFamily(input.parentAgent.model)
    : null;
  const resolvedTarget = resolveModelTarget(
    route,
    catalog,
    deps.config?.modelOverrides,
    parentFamily,
  );
  const { rootSession, repoRoot } = resolveRootSessionAndRepo(deps.state, input);
  const pack = deps.prewarmer
    ? await deps.prewarmer.buildSubagentPack({
        repoRoot,
        runId: input.runId,
        unitId: input.unitId,
        targetPaths: input.touchedPaths,
        maxBytes: SUBAGENT_PREWARM_MAX_BYTES,
      })
    : null;
  const prewarmBudget = SUBAGENT_PREWARM_MAX_BYTES - 256;
  const prewarmBlock = pack
    ? fenceUntrusted('prewarm-context', formatPrewarmBlock(pack, prewarmBudget), prewarmBudget)
    : '';
  const prewarmBytes = prewarmBlock ? capsuleBytes(prewarmBlock) : 0;
  const fullPrompt = prewarmBlock ? `${prewarmBlock}\n\n${input.prompt}` : input.prompt;

  const activationOpts = buildActivationOptions(input, fullPrompt, route, resolvedTarget);
  const subagents = probeSubagentsService(ctx, input.parentAgent);
  const start = () => subagents?.startActivation?.(activationOpts);
  // V2-R6：子代理在 startActivation 内部创建（agent/created 先于本 await 返回），只读意图须在调用前登记。
  const activation: unknown = input.readOnly
    ? await withPendingReadonlySpawn(deps.state, input.parentAgent, start)
    : await start();
  registerChildActivation(deps.state, activation, rootSession, input.readOnly ? 'readonly' : 'r1_r4');
  return { route, prewarmBytes, activation };
}
