/**
 * Layer 2 系统提示微胶囊桥接：T0/T1 与子代理严格 0 B 隐身，T2/T3 纯数据态 ≤ 260 B。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §5.3、§6.1。
 */
import { compileCapsule, type RunProjectionSummary } from '@berrycode/core';
import { disposeDsh, dshAgentParentId, dshAgentSessionId, unwrapDshAgent, type DshAgentEventArg, type DshContext, type DshDisposable, type DshPluginConfig } from '../dsh-types.js';
import { resolveAssessDue } from '../projection.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../service.js';

function buildActionHint(summary: Readonly<RunProjectionSummary>, assessDue: boolean): string {
  if (summary.state === 'SCOPING') return '调用 berry_plan 完成规划锁盘';
  if (summary.state === 'PAUSED') return summary.pauseReason ? `已暂停(${summary.pauseReason})，等待人工裁决` : '已暂停，等待人工裁决';
  if (assessDue) return '调用 berry_step(assess) 执行评估';
  return '调用 berry_step 推进';
}

export function attachPromptContextBridge(
  ctx: DshContext, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, config: DshPluginConfig,
): DshDisposable {
  if (typeof ctx.inject !== 'function') return undefined;
  let disposed = false;
  let innerDispose: DshDisposable;
  const outerDispose = ctx.inject(['systemPrompt'], (spCtx) => {
    const systemPrompt = spCtx.get?.('systemPrompt') ?? spCtx.systemPrompt;
    if (!systemPrompt?.context) return;
    const d = systemPrompt.context({
      name: 'berrycode-capsule', order: 20, interpolate: false,
      text: (raw?: DshAgentEventArg): string => {
        const agent = unwrapDshAgent(raw);
        if (state.ablated || !agent || Boolean(dshAgentParentId(agent) || agent.session?.header?.origin === 'subagent' || (agent.session?.header?.delegationDepth ?? 0) > 0)) return '';
        const sessionId = dshAgentSessionId(agent);
        if (!sessionId) return '';
        const binding = state.sessionToRun.get(sessionId);
        if (!binding || binding.tier <= 1) return '';
        let summary: Readonly<RunProjectionSummary> | null;
        try { summary = service.getActiveRunSummary(sessionId); } catch { return ''; }
        if (!summary || summary.tier <= 1 || summary.state === 'IDLE') return '';
        const assessDue = resolveAssessDue(state, binding.workspaceRoot, summary, config.periodicAssessInterval);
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
    if (disposed) { disposeDsh(d); } else { const prev = innerDispose; innerDispose = d; disposeDsh(prev); }
  });
  return () => { disposed = true; const prev = innerDispose; innerDispose = undefined; disposeDsh(prev); disposeDsh(outerDispose); };
}
