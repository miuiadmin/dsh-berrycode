/**
 * Layer 2 DSH Cordis 插件入口（dsh-berrycode 自包含 Bundle 主模块）。
 * 契约依据：docs/ARCHITECTURE.md §2 & §6.1–§6.2、.agents/plans/dsh-host/design.md §1 & §3–§4。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { globMatches, transitionRun } from '@berrycode/core';
import {
  ContextPrewarmerEngine, ControlPlaneTamperedError, exportFlightReport,
  GitWorkspaceEngine, listDirtyPaths, recoverCrashNonDestructively, runDiffGuard, runNativeAnalyzers,
} from '@berrycode/engines';
import { attachFirewallPostExecBridge } from './bridges/firewall-post-exec.js';
import { clearRunGoalRef, dispatchFreshSubagent, ensureRunGoalDriver, releaseRunGoal } from './bridges/goal-subagent.js';
import { acquireRetainedState, attachHmrRetainer } from './bridges/hmr-retainer.js';
import { attachPromptContextBridge } from './bridges/prompt-context.js';
import { attachStopGateBridge } from './bridges/stop-gate.js';
import { runHostAssessmentWorkflow, runHostPreflightWorkflow } from './bridges/workflow-assess-gate.js';
import type { AssessCheckpoint } from './bridges/workflow-templates.js';
import { attachSessionEventMeter, mountBundledSkills, probeAskUserTool, probeSubagentsService } from './capabilities.js';
import { executeBerryCommand, parseBerryCommand, registerBerryCommands } from './commands.js';
import { disposeDsh, dshAgentSessionId, type DshAgent, type DshContext, type DshDisposable, type DshPluginConfig } from './dsh-types.js';
import { attachSessionProjection, emitProjectionUpdate } from './projection.js';
import { BerrycodeServiceImpl, buildRunSnapshot } from './service.js';
import { buildHostGitDiff, registerBerryTools } from './tools.js';
import { fenceUntrusted } from './untrusted-fence.js';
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
  const resolveAgent = (cmdAgent: DshAgent | undefined, sessionId: string): DshAgent | undefined => {
    const a = ctx.get?.('agents') ?? ctx.agents;
    return cmdAgent ?? a?.get?.(sessionId) ?? a?.bySession?.(sessionId);
  };
  const emitProj = (sid: string): void => { void emitProjectionUpdate(ctx, sid, service.getActiveRunSummary(sid), undefined, state, config); };
  const pendingBoots = new Map<string, Promise<unknown>>();
  const disposers: DshDisposable[] = [];
  disposers.push(mountBundledSkills(ctx, { bundledSkillDir: fileURLToPath(new URL('../skills/', import.meta.url)) }));
  const usageBaselines = new Map<string, { readonly tokens: number; readonly usd: number }>();
  const meter = attachSessionEventMeter(ctx, {
    resolveRunId: (sid) => state.sessionToRun.get(state.resolveRootSession(sid))?.runId ?? null,
    resolveCostUsd: (_b, ev) => (typeof ev.payload?.costUsd === 'number' && Number.isFinite(ev.payload.costUsd) && ev.payload.costUsd >= 0 ? ev.payload.costUsd : null),
    onUserMessage: (first, ev) => {
      if (state.ablated) return;
      const sess = first as { readonly id?: string; readonly header?: { readonly cwd?: string } } | undefined;
      const content = ev.payload?.content as readonly { readonly type?: string; readonly text?: string }[] | undefined;
      const text = (content ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
      if (!sess?.id || !/^\/(?:berry|ultracode)(?:\s|$)/i.test(text) || state.sessionToRun.has(state.resolveRootSession(sess.id))) return;
      if (parseBerryCommand(text).kind !== 'start') return;
      const agent = resolveAgent(undefined, sess.id);
      const workspaceRoot = ctx.get?.('workingDirectory')?.get?.(sess) ?? sess.header?.cwd ?? agent?.workspaceRoot ?? agent?.cwd ?? process.cwd();
      const boot = executeBerryCommand(text, { sessionId: sess.id, workspaceRoot, ...(agent ? { agent } : {}) }, { state, service, config }).finally(() => { pendingBoots.delete(sess.id!); });
      pendingBoots.set(sess.id, boot);
    },
    onJobSettled: (event) => {
      const jid = event.jobId ?? (typeof event.payload?.jobId === 'string' ? event.payload.jobId : '');
      const tok = typeof event.payload?.token === 'string' ? event.payload.token : '';
      const keys = [...(jid ? [jid, `bg:${jid}`, `pty:${jid}`] : []), ...(tok ? [`bg:${tok}`, `pty:${tok}`] : [])];
      state.settleWriters(keys);
    },
    onClarificationResolved: (runId, answers) => { if ([...state.sessionToRun.values()].some((b) => b.runId === runId && b.tier === 3)) state.clarificationAnswers.set(runId, answers); },
    onUsageUpdated: (runId, _deltaTokens, totals) => {
      const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
      const store = entry ? state.stores.get(entry[1].workspaceRoot) : undefined;
      if (!entry || !store) return;
      try {
        let base = usageBaselines.get(runId);
        if (!base) { const cur = store.runInShortTx((tx) => tx.getRun(runId)); if (!cur) return; base = { tokens: cur.spentTokens, usd: cur.spentUsd }; usageBaselines.set(runId, base); }
        const spentTokens = base.tokens + totals.totalTokens;
        const spentUsd = base.usd + (totals.costUsd ?? 0);
        store.updateRunFields(runId, { spentTokens, spentUsd });
        const paused = store.runInShortTx((tx) => {
          const run = tx.getRun(runId);
          if (!run || run.state === 'IDLE' || run.state === 'PAUSED') return false;
          const elapsedHours = Math.max(0, (Date.now() - run.startedAt) / 3_600_000);
          if (!((run.maxBudgetUsd !== null && spentUsd >= run.maxBudgetUsd) || (run.maxHours !== null && elapsedHours >= run.maxHours))) return false;
          const ev = run.state === 'SCOPING' ? ({ type: 'pause_scoping', reason: 'BUDGET_EXCEEDED' } as const) : run.state === 'VERIFYING' ? ({ type: 'breaker_or_redline', reason: 'BUDGET_EXCEEDED' } as const) : ({ type: 'pause_or_stop', reason: 'BUDGET_EXCEEDED' } as const);
          const tr = transitionRun(buildRunSnapshot(run, tx.listRequirements(runId), tx.listUnits(runId), tx.listOracles(runId), {
            maxRemediationRounds: config.maxRemediationRounds ?? 3,
            budget: { maxUsd: run.maxBudgetUsd, spentUsd, maxTokens: null, spentTokens, maxHours: run.maxHours, elapsedHours },
            invariantEvidence: { attestationOk: false },
          }), ev);
          if (!tr.ok) return false;
          state.pauseReasons.set(runId, 'BUDGET_EXCEEDED');
          tx.updateRunState(runId, tr.to, tr.outcome);
          tx.appendEvent(runId, 'transition', JSON.stringify({ event: tr.event, from: tr.from, to: tr.to, reason: 'BUDGET_EXCEEDED', pauseReason: 'BUDGET_EXCEEDED', spentUsd, elapsedHours }));
          return true;
        });
        if (paused) emitProj(entry[0]);
      } catch (err) {
        if (err instanceof ControlPlaneTamperedError || (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED') state.pauseReasons.set(runId, 'CONTROL_PLANE_TAMPERED');
      }
    },
  });
  disposers.push(() => meter.dispose(), state.onRunCleared((rid) => { usageBaselines.delete(rid); meter.resetRun(rid); queueMicrotask(() => clearRunGoalRef(rid)); }));

  disposers.push(attachPromptContextBridge(ctx, service, state, config));
  const gitEngine = new GitWorkspaceEngine(config.dshHome ? { dshHome: config.dshHome } : {});
  const firewall = attachFirewallPostExecBridge(ctx, { state, service, gitEngine, ...(config.dshHome ? { dshHome: config.dshHome } : {}), ...(config.allowPersistentPtyAsWriter !== undefined ? { allowPersistentPtyAsWriter: config.allowPersistentPtyAsWriter } : {}) });
  disposers.push(() => firewall.dispose());
  disposers.push(attachStopGateBridge(ctx, state));
  disposers.push(attachSessionProjection(ctx, service, state, config));
  const gateDeps = { state, meter, ...(config.maxRemediationRounds !== undefined ? { maxRemediationRounds: config.maxRemediationRounds } : {}) };
  // W110：斜杠命令通道探测。直接在插件作用域裸读未 inject 的服务会抛错，因此用可选注入：
  // 真实 DSH 只有宿主挂载 webApp 才回调；回调内再 get 一次确认（兼容 mock 的无条件回调）。
  // 未观测到 webApp（ACP/headless，或探测不到）时保持自举入口可用。
  let hasWebApp: boolean | undefined;
  disposers.push(disposeDsh(ctx.inject(['webApp'], (subCtx) => {
    try { hasWebApp = subCtx.get?.('webApp') !== undefined; } catch { hasWebApp = true; }
  })));
  disposers.push(
    registerBerryTools(ctx, service, state, {
      awaitPendingBoot: (sid) => pendingBoots.get(sid),
      canAskUser: (agent) => !(Boolean(agent?.session) && probeAskUserTool(ctx, agent) === undefined),
      commandDeps: () => ({ config }),
      // W110：斜杠命令通道检测——web/desktop（dsh-web-app）提供 webApp 服务，用户能打 /berry；
      // ACP/headless 没有该服务，模型只能靠 berry_plan(action=start) 自举。显式配置优先。
      bootstrapPlanTool: () => config.bootstrapPlanTool === 'always' ? true : config.bootstrapPlanTool === 'never' ? false : hasWebApp !== true,
      runPreflightWorkflow: async ({ runId, workspaceRoot, agent }) => {
        const res = await runHostPreflightWorkflow(ctx, gateDeps, { runId, workspaceRoot, ...(agent ? { agent } : {}) });
        if (!res.ok) return { ok: false, workflowId: res.workflowId, errorCode: res.errorCode, detail: res.detail };
        return { ok: true, workflowId: res.workflowId, blockingQuestions: res.blockingQuestions, codebaseSummary: res.codebaseSummary, autoResolvedDecisions: res.report.autoResolvedDecisions };
      },
      runAssessmentWorkflow: async ({ runId, workspaceRoot, checkpoint, agent }) => {
        const catalog = state.reuseCatalogs.get(runId);
        const res = await runHostAssessmentWorkflow(ctx, gateDeps, { runId, workspaceRoot, checkpoint: checkpoint as AssessCheckpoint, ...(agent ? { agent } : {}), ...(catalog ? { reuseCatalog: catalog } : {}) });
        const sid = dshAgentSessionId(agent);
        if (sid) emitProj(sid);
        if (!res.ok) return { ok: false, verdict: 'REMEDIATION_REQUIRED' as const, workflowId: res.workflowId, errorCode: res.errorCode, detail: res.detail };
        return { ok: true, verdict: res.verdict, workflowId: res.workflowId, paused: res.paused, ...(res.pauseReason ? { pauseReason: res.pauseReason } : {}), ...(res.remediationTasks ? { remediationTasks: res.remediationTasks } : {}), ...(res.remediationUnitIds ? { remediationUnitIds: res.remediationUnitIds } : {}) };
      },
      dispatchR2Subagent: async ({ runId, unitId, touchedPaths, failureSummary, agent }) => {
        const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
        const binding = entry?.[1], store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
        const prewarmer = binding && store ? new ContextPrewarmerEngine({ store, workspaceRoot: binding.workspaceRoot }) : undefined;
        const parentAgent = agent ?? (entry ? resolveAgent(undefined, entry[0]) : undefined);
        const safeUnit = unitId.replace(/[^\w.:-]/g, '').slice(0, 120);
        const res = await dispatchFreshSubagent(ctx, { state, config, ...(prewarmer ? { prewarmer } : {}) }, { runId, unitId, phase: 'firefighting', touchedPaths, mechanical: false, prompt: `[R2 FIREFIGHTING] Unit ${safeUnit} failed; diagnose root cause cleanly.\n${fenceUntrusted('test-build-output', failureSummary)}`, ...(parentAgent ? { parentAgent } : {}), ...(binding ? { repoRoot: binding.workspaceRoot } : {}) });
        return { dispatched: res.activation !== undefined, selection: res.route.selection };
      },
      onSliceRefined: (runId) => {
        const binding = [...state.sessionToRun.values()].find((b) => b.runId === runId), store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
        if (binding && store) state.reuseCatalogs.set(runId, new ContextPrewarmerEngine({ store, workspaceRoot: binding.workspaceRoot }).compileSliceReuseCatalog(runId));
      },
      onAmended: async ({ runId, workspaceRoot, affectedSlices, agent }) => {
        const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
        const agentSid = dshAgentSessionId(agent), rootSession = entry?.[0] ?? (agentSid ? state.resolveRootSession(agentSid) : undefined);
        const resolved = agent ?? (rootSession ? resolveAgent(undefined, rootSession) : undefined);
        const sub = probeSubagentsService(ctx, resolved);
        let cancelledSubagents = 0;
        if (rootSession && sub?.cancel) {
          const descKeys = [...state.childToRootSession.keys()].filter((k) => k !== rootSession && state.resolveRootSession(k) === rootSession);
          const agentsSvc = ctx.get?.('agents') ?? ctx.agents;
          const agentToSess = new Map<string, string>(state.childAgentToSession), sessToAgent = new Map<string, string>();
          for (const [aid, sid] of agentToSess) sessToAgent.set(sid, aid);
          for (const a of [...(agentsSvc?.list?.() ?? []), ...(sub.list?.(resolved?.id) ?? []), ...(resolved?.id ? (sub.list?.() ?? []) : [])]) { const sid = dshAgentSessionId(a); if (a?.id && sid) { agentToSess.set(a.id, sid); sessToAgent.set(sid, a.id); } }
          const targets = new Map<string, Set<string>>();
          for (const k of descKeys) {
            const byId = !agentToSess.has(k) && !sessToAgent.has(k) ? agentsSvc?.get?.(k) : undefined;
            const bySess = !agentToSess.has(k) && !sessToAgent.has(k) && !byId ? agentsSvc?.bySession?.(k) : undefined;
            const aid = agentToSess.has(k) ? k : (sessToAgent.get(k) ?? byId?.id ?? bySess?.id ?? k);
            if (!aid || aid === resolved?.id) continue;
            const keys = targets.get(aid) ?? new Set<string>();
            keys.add(aid); keys.add(k);
            const paired = agentToSess.get(aid) ?? dshAgentSessionId(byId) ?? dshAgentSessionId(bySess);
            if (paired) keys.add(paired);
            targets.set(aid, keys);
          }
          for (const [aid, keys] of targets) {
            try { await sub.cancel(aid, 'superseded_by_amendment'); cancelledSubagents += 1; state.childAgentToSession.delete(aid); for (const k of keys) if (k !== rootSession) { state.childToRootSession.delete(k); state.childPolicies.delete(k); } } catch { /* keep live guard entries */ }
          }
          for (const k of descKeys) if (state.childToRootSession.has(k) && state.resolveRootSession(k) !== rootSession) state.childToRootSession.set(k, rootSession);
        }
        const catalog = state.reuseCatalogs.get(runId);
        const a3 = (entry?.[1].tier ?? 0) >= 3 ? await runHostAssessmentWorkflow(ctx, gateDeps, { runId, workspaceRoot, checkpoint: 'amendment', affectedSlices, ...(resolved ? { agent: resolved } : {}), ...(catalog ? { reuseCatalog: catalog } : {}) })
          : undefined;
        if (rootSession) emitProj(rootSession);
        if (a3 && !a3.ok) return { ok: false, cancelledSubagents, a3Verdict: a3.verdict, errorCode: a3.errorCode, detail: a3.detail };
        return { cancelledSubagents, ...(a3 ? { a3Verdict: a3.verdict } : {}) };
      },
      onUnitVerified: (_runId, _unitId, workspaceRoot, changedPaths) => {
        const store = state.stores.get(workspaceRoot);
        if (store) new ContextPrewarmerEngine({ store, workspaceRoot }).recordGreenExports(workspaceRoot, changedPaths ?? []);
      },
      onRunClosed: (runId) => { meter.resetRun(runId); usageBaselines.delete(runId); clearRunGoalRef(runId); },
      ...(config.runAnalyzers !== undefined ? { runAnalyzers: config.runAnalyzers } : {}),
    }),
  );

  disposers.push(
    registerBerryCommands(ctx, service, state, config, {
      onStartUltracode: async ({ runId, objective, sessionId, agent }) => {
        const ws = state.sessionToRun.get(sessionId)?.workspaceRoot;
        if (ws && existsSync(join(ws, '.git'))) state.runWipBaselines.set(runId, (await listDirtyPaths(ws)).filter((d) => d.status !== '!').map((d) => d.path));
        await ensureRunGoalDriver(ctx, resolveAgent(agent, sessionId), { runId, objective, sessionId });
        emitProj(sessionId);
      },
      onAssess: async ({ runId, workspaceRoot, sessionId, agent }) => {
        const resolved = resolveAgent(agent, sessionId), catalog = state.reuseCatalogs.get(runId);
        const res = await runHostAssessmentWorkflow(ctx, gateDeps, { runId, workspaceRoot, checkpoint: 'manual', ...(resolved ? { agent: resolved } : {}), ...(catalog ? { reuseCatalog: catalog } : {}) });
        emitProj(sessionId);
        return res.ok ? `评估完成 (${res.verdict})` : `评估未通过 (${res.errorCode ?? 'FAILED'}): ${res.detail ?? ''}`;
      },
      onReview: async ({ runId, workspaceRoot }) => {
        const isGit = existsSync(join(workspaceRoot, '.git')), dirty = isGit ? await listDirtyPaths(workspaceRoot) : [];
        const diffText = isGit ? await buildHostGitDiff(workspaceRoot, dirty) : '';
        const changedPaths = dirty.filter((d) => d.status !== '!' && d.status !== 'R_ORIG').map((d) => d.path);
        const dg = runDiffGuard({ repoRoot: workspaceRoot, changedPaths, diffText }), na = await runNativeAnalyzers(workspaceRoot, changedPaths);
        const findings = [
          ...dg.findings.map((f) => ({ source: 'diff-guard', ruleId: f.ruleId, severity: f.severity, path: f.path, ...(f.line !== undefined ? { line: f.line } : {}), message: f.message })),
          ...na.findings.map((f) => ({ source: f.analyzer, severity: f.severity, path: f.path, ...(f.line !== undefined ? { line: f.line } : {}), message: f.message })),
        ];
        return JSON.stringify({ ok: dg.ok && na.ok, runId, changedPaths, analyzersRun: na.analyzersRun, diffGuardOk: dg.ok, nativeAnalyzersOk: na.ok, findings });
      },
      onResume: async ({ runId, workspaceRoot, sessionId, agent }) => {
        meter.resetRun(runId); usageBaselines.delete(runId);
        const store = state.stores.get(workspaceRoot);
        const snap = store?.runInShortTx((tx) => ({ run: tx.getRun(runId), units: tx.listUnits(runId) }));
        const activeUnit = snap?.run?.activeUnitId ? snap.units.find((u) => u.unitId === snap.run!.activeUnitId) : undefined;
        const globs = activeUnit?.allowedWriteGlobs ?? [];
        const isGit = existsSync(join(workspaceRoot, '.git'));
        const dirty = isGit ? await listDirtyPaths(workspaceRoot) : [];
        const normGlobs = globs.map((g) => g.replace(/^(?:\.\/)+/, ''));
        const managedPaths = [...new Set([...normGlobs.filter((g) => !/[*?[\]{}]/.test(g)), ...dirty.filter((d) => d.status !== '!').map((d) => d.path).filter((p) => normGlobs.some((g) => globMatches(g, p)))])];
        const lastEventsSummary = (store?.listEvents(runId) ?? []).slice(-6).map((e) => `${e.kind}: ${e.payloadJson.slice(0, 120)}`);
        const plan = isGit
          ? await recoverCrashNonDestructively({ repoRoot: workspaceRoot, runId, state: snap?.run?.state ?? 'EXECUTING', activeUnitId: snap?.run?.activeUnitId ?? null, managedPaths, ...(state.runWipBaselines.has(runId) ? { preRunWipPaths: state.runWipBaselines.get(runId)! } : {}), pendingIntegrationTreeSha: snap?.run?.pendingIntegrationTreeSha ?? null, lastEventsSummary })
          : null;
        if (plan?.degraded) return JSON.stringify({ degraded: true, error: 'INFRA_UNHEALTHY: crash snapshot failed; refusing to resume with unrecovered dirty state. Retry after clearing the git lock or opt into manual recovery.', briefing: plan.briefing });
        if (!state.reuseCatalogs.has(runId) && store) { const c = new ContextPrewarmerEngine({ store, workspaceRoot }).compileSliceReuseCatalog(runId); if (c) state.reuseCatalogs.set(runId, c); }
        const resolved = resolveAgent(agent, sessionId), catalog = state.reuseCatalogs.get(runId);
        const a4 = snap?.run && snap.run.tier >= 3 ? await runHostAssessmentWorkflow(ctx, gateDeps, { runId, workspaceRoot, checkpoint: 'recovery', ...(resolved ? { agent: resolved } : {}), ...(plan ? { recoveryDrift: plan.restoredPaths.length > 0 } : {}), ...(catalog ? { reuseCatalog: catalog } : {}) })
          : null;
        emitProj(sessionId);
        return JSON.stringify({ briefing: plan?.briefing ?? null, ...(plan?.deletedPaths ? { deletedPaths: plan.deletedPaths } : {}), ...(a4 ? { assessment: { ok: a4.ok, verdict: a4.verdict, mode: a4.mode, ...(a4.ok ? {} : { errorCode: a4.errorCode }) } } : {}) });
      },
      onCancel: ({ runId, sessionId }) => { meter.resetRun(runId); usageBaselines.delete(runId); clearRunGoalRef(runId); emitProj(sessionId); },
      onAbort: async ({ runId, sessionId, agent }) => {
        meter.resetRun(runId); usageBaselines.delete(runId);
        await releaseRunGoal(ctx, resolveAgent(agent, sessionId), runId, 'aborted'); clearRunGoalRef(runId);
        emitProj(sessionId);
      },
      onExport: async ({ runId, workspaceRoot, format }) => {
        const store = state.stores.get(workspaceRoot);
        if (!store) return '无活跃存储实例';
        const dshHome = config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), out = exportFlightReport({ store, runId, exportDir: join(dshHome, 'berrycode', 'exports'), ...(format === 'curia' ? { writeCuriaDir: join(workspaceRoot, '.agents') } : {}) });
        return format === 'curia' ? (out.curiaReportPath ?? out.mdPath) : format === 'json' ? out.jsonPath : out.mdPath;
      },
    }),
  );

  ctx.effect?.(() => () => { for (const d of disposers.splice(0)) disposeDsh(d); });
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
