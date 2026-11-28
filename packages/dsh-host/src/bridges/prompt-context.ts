/**
 * Layer 2 系统提示微胶囊桥接：T0/T1 与子代理严格 0 B 隐身，T2/T3 纯数据态 ≤ 260 B。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §5.3、§6.1。
 */
import { compileCapsule, type RunProjectionSummary } from '@berrycode/core';
import type { DshAgent, DshContext, DshDisposable, DshPluginConfig } from '../dsh-types.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../service.js';

const DEFAULT_PERIODIC_ASSESS_INTERVAL = 4;

function isAssessDue(
  state: BerrycodeRuntimeState,
  workspaceRoot: string,
  summary: Readonly<RunProjectionSummary>,
  interval: number,
): boolean {
  if (summary.tier !== 3) return false;
  const store = state.stores.get(workspaceRoot);
  if (!store) return false;
  try {
    const run = store.getActiveRun(workspaceRoot);
    return run !== null && run.runId === summary.runId && run.unitsDoneSinceAssess >= interval;
  } catch {
    return false;
  }
}

function buildActionHint(summary: Readonly<RunProjectionSummary>, assessDue: boolean): string {
  if (summary.state === 'SCOPING') return '调用 berry_plan 完成规划锁盘';
  if (summary.state === 'PAUSED') return summary.pauseReason ? `已暂停(${summary.pauseReason})，等待人工裁决` : '已暂停，等待人工裁决';
  if (assessDue) return '调用 berry_step(assess) 执行评估';
  if (summary.staleOracles > 0) return '复验失效 Oracle 后调用 berry_step';
  return '调用 berry_step 推进';
}

export function attachPromptContextBridge(
  ctx: DshContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  config: DshPluginConfig,
): DshDisposable {
  if (typeof ctx.inject !== 'function') return undefined;
  return ctx.inject(['systemPrompt'], (spCtx) => {
    const systemPrompt = spCtx.systemPrompt ?? spCtx.get?.('systemPrompt');
    if (!systemPrompt?.context) return;
    systemPrompt.context({
      name: 'berrycode-capsule',
      order: 20,
      interpolate: false,
      text: (agent?: DshAgent): string => {
        if (state.ablated || !agent || agent.parentId) return '';
        const sessionId = agent.sessionId;
        if (!sessionId) return '';
        const binding = state.sessionToRun.get(sessionId);
        if (!binding || binding.tier <= 1) return '';
        const summary = service.getActiveRunSummary(sessionId);
        if (!summary || summary.tier <= 1 || summary.state === 'IDLE') return '';
        const assessDue = isAssessDue(state, binding.workspaceRoot, summary, config.periodicAssessInterval ?? DEFAULT_PERIODIC_ASSESS_INTERVAL);
        const verbose = config.verboseCapsule === true;
        return compileCapsule(
          {
            tier: summary.tier, state: summary.state, objectiveRevision: summary.objectiveRevision,
            workspaceTreeEpoch: summary.workspaceTreeEpoch, activeUnitId: summary.activeUnitId,
            provenReqs: summary.provenReqs, totalReqs: summary.totalReqs, staleOracles: summary.staleOracles,
            assessDue, ...(verbose ? { actionHint: buildActionHint(summary, assessDue) } : {}),
          },
          { verbose },
        );
      },
    });
  });
}
