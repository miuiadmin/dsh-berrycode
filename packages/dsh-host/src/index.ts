/**
 * Layer 2 DSH Cordis 插件入口（dsh-berrycode 自包含 Bundle 主模块）。
 * 契约依据：docs/ARCHITECTURE.md §2 & §6.1–§6.2、.agents/plans/dsh-host/design.md §1 & §3–§4。
 */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  ContextPrewarmerEngine,
  ControlPlaneTamperedError,
  GitWorkspaceEngine,
  exportFlightReport,
} from '@berrycode/engines';
import { attachFirewallPostExecBridge } from './bridges/firewall-post-exec.js';
import { ensureRunGoalDriver } from './bridges/goal-subagent.js';
import { acquireRetainedState, attachHmrRetainer } from './bridges/hmr-retainer.js';
import { attachPromptContextBridge } from './bridges/prompt-context.js';
import { attachStopGateBridge } from './bridges/stop-gate.js';
import { runHostAssessmentWorkflow, runHostPreflightWorkflow } from './bridges/workflow-assess-gate.js';
import type { AssessCheckpoint } from './bridges/workflow-templates.js';
import { attachSessionEventMeter, mountBundledSkills } from './capabilities.js';
import { registerBerryCommands } from './commands.js';
import type { DshContext, DshDisposable, DshPluginConfig } from './dsh-types.js';
import { attachSessionProjection, emitProjectionUpdate } from './projection.js';
import { BerrycodeServiceImpl } from './service.js';
import { registerBerryTools } from './tools.js';

export const name = 'dsh-berrycode';
export const inject = ['agents', 'tools'] as const;
export const provide = ['berrycode'] as const;

export function apply(ctx: DshContext, config: DshPluginConfig = {}): BerrycodeServiceImpl {
  const bucket = acquireRetainedState(name);
  const state = bucket.state;
  if (config.ablated !== undefined) state.ablated = config.ablated;

  const service = new BerrycodeServiceImpl(state);
  if (typeof ctx.provide === 'function') ctx.provide('berrycode', service);
  else (ctx as unknown as Record<string, unknown>).berrycode = service;

  attachHmrRetainer(ctx, apply, bucket, name);

  const disposers: DshDisposable[] = [];
  disposers.push(mountBundledSkills(ctx, { bundledSkillDir: fileURLToPath(new URL('../skills/', import.meta.url)) }));

  const meter = attachSessionEventMeter(ctx, {
    resolveRunId: (sid) => state.sessionToRun.get(state.resolveRootSession(sid))?.runId ?? null,
    onJobSettled: (event) => {
      if (!event.jobId) return;
      for (const writers of state.activeBackgroundWriters.values()) writers.delete(event.jobId);
    },
    onClarificationResolved: (runId, answers) => { if ([...state.sessionToRun.values()].some((b) => b.runId === runId && b.tier === 3)) state.clarificationAnswers.set(runId, answers); },
    onUsageUpdated: (runId, _deltaTokens, totals) => {
      const binding = [...state.sessionToRun.values()].find((b) => b.runId === runId);
      const store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
      if (!store) return;
      try {
        store.updateRunFields(runId, {
          spentTokens: totals.totalTokens,
          ...(totals.costUsd !== null ? { spentUsd: totals.costUsd } : {}),
        });
      } catch (err) {
        if (err instanceof ControlPlaneTamperedError) state.pauseReasons.set(runId, 'CONTROL_PLANE_TAMPERED');
      }
    },
  });
  disposers.push(() => meter.dispose());

  disposers.push(attachPromptContextBridge(ctx, service, state, config));
  const gitEngine = new GitWorkspaceEngine(config.dshHome ? { dshHome: config.dshHome } : {});
  const firewall = attachFirewallPostExecBridge(ctx, {
    state,
    service,
    gitEngine,
    ...(config.dshHome ? { dshHome: config.dshHome } : {}),
  });
  disposers.push(() => firewall.dispose());
  disposers.push(attachStopGateBridge(ctx, state));
  disposers.push(attachSessionProjection(ctx, service, state));

  const gateDeps = { state, meter, config };
  disposers.push(
    registerBerryTools(ctx, service, state, {
      runPreflightWorkflow: async ({ runId, workspaceRoot, agent }) => {
        const res = await runHostPreflightWorkflow(ctx, gateDeps, {
          runId,
          workspaceRoot,
          ...(agent ? { agent } : {}),
        });
        if (!res.ok) throw new Error(`${res.errorCode}: ${res.detail}`);
        return {
          workflowId: res.workflowId,
          blockingQuestions: res.blockingQuestions,
          ...(res.codebaseSummary !== undefined ? { codebaseSummary: res.codebaseSummary } : {}),
        };
      },
      runAssessmentWorkflow: async ({ runId, workspaceRoot, checkpoint, agent }) => {
        const res = await runHostAssessmentWorkflow(ctx, gateDeps, {
          runId,
          workspaceRoot,
          checkpoint: checkpoint as AssessCheckpoint,
          ...(agent ? { agent } : {}),
        });
        if (agent?.sessionId) {
          emitProjectionUpdate(ctx, agent.sessionId, service.getActiveRunSummary(agent.sessionId));
        }
        if (!res.ok) {
          return {
            ok: false,
            verdict: 'REMEDIATION_REQUIRED' as const,
            workflowId: res.workflowId,
            errorCode: res.errorCode,
            detail: res.detail,
          };
        }
        return { ok: true, verdict: res.verdict, workflowId: res.workflowId };
      },
      onSliceRefined: (runId) => {
        const binding = [...state.sessionToRun.values()].find((b) => b.runId === runId);
        const store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
        if (binding && store) new ContextPrewarmerEngine({ store, workspaceRoot: binding.workspaceRoot }).compileSliceReuseCatalog(runId);
      },
      onUnitVerified: (_runId, _unitId, workspaceRoot, changedPaths) => {
        const store = state.stores.get(workspaceRoot);
        if (store) new ContextPrewarmerEngine({ store, workspaceRoot }).recordGreenExports(workspaceRoot, changedPaths ?? []);
      },
    }),
  );

  disposers.push(
    registerBerryCommands(ctx, service, state, config, {
      onStartUltracode: async ({ runId, objective, sessionId }) => {
        await ensureRunGoalDriver(ctx, undefined, { runId, objective });
        emitProjectionUpdate(ctx, sessionId, service.getActiveRunSummary(sessionId));
      },
      onAssess: async ({ runId, workspaceRoot }) => {
        const res = await runHostAssessmentWorkflow(ctx, gateDeps, { runId, workspaceRoot, checkpoint: 'manual' });
        return res.ok ? `评估完成 (${res.verdict})` : `评估未通过 (${res.errorCode ?? 'FAILED'}): ${res.detail ?? ''}`;
      },
      onExport: async ({ runId, workspaceRoot, format }) => {
        const store = state.stores.get(workspaceRoot);
        if (!store) return '无活跃存储实例';
        const dshHome = config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
        const out = exportFlightReport({
          store,
          runId,
          exportDir: join(dshHome, 'berrycode', 'exports'),
          ...(format === 'curia' ? { writeCuriaDir: join(workspaceRoot, '.agents') } : {}),
        });
        return format === 'curia' ? (out.curiaReportPath ?? out.mdPath) : format === 'json' ? out.jsonPath : out.mdPath;
      },
    }),
  );

  ctx.effect?.(() => () => {
    for (const d of disposers.splice(0)) if (typeof d === 'function') d();
  });

  return service;
}

export * from './dsh-types.js';
export * from './capabilities.js';
export * from './service.js';
export * from './tools.js';
export * from './commands.js';
export * from './projection.js';
export * from './bridges/prompt-context.js';
export * from './bridges/hmr-retainer.js';
export * from './bridges/stop-gate.js';
export * from './bridges/firewall-post-exec.js';
export * from './bridges/workflow-templates.js';
export * from './bridges/workflow-assess-gate.js';
export * from './bridges/goal-subagent.js';
