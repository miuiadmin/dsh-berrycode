/**
 * Layer 2 DSH Cordis 插件入口（dsh-berrycode 自包含 Bundle 主模块）。
 * 契约依据：docs/ARCHITECTURE.md §2 & §6.1–§6.2、.agents/plans/dsh-host/design.md §1 & §3–§4。
 */
import { fileURLToPath } from 'node:url';
import { ControlPlaneTamperedError, GitWorkspaceEngine } from '@berrycode/engines';
import { attachFirewallPostExecBridge } from './bridges/firewall-post-exec.js';
import { acquireRetainedState, attachHmrRetainer } from './bridges/hmr-retainer.js';
import { attachPromptContextBridge } from './bridges/prompt-context.js';
import { attachStopGateBridge } from './bridges/stop-gate.js';
import { attachSessionEventMeter, mountBundledSkills } from './capabilities.js';
import { registerBerryCommands } from './commands.js';
import type { DshContext, DshDisposable, DshPluginConfig } from './dsh-types.js';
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
  disposers.push(registerBerryTools(ctx, service, state));
  disposers.push(registerBerryCommands(ctx, service, state, config));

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
export * from './bridges/prompt-context.js';
export * from './bridges/hmr-retainer.js';
export * from './bridges/stop-gate.js';
export * from './bridges/firewall-post-exec.js';
