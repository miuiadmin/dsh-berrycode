/**
 * SessionProjection 单行 Dock 投影桥接（Layer 2：零 /api/berrycode.v1 RPC，T0/T1 返 null 零渲染）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §6.1。
 */
import type { RunProjectionSummary } from '@berrycode/core';
import type { DshContext, DshDisposable, DshPluginConfig } from './dsh-types.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from './service.js';

export const BERRYCODE_PROJECTION_ID = 'dsh-berrycode' as const;

interface SessionProjectionsRuntime {
  readonly register?: (spec: {
    readonly id: string; readonly name?: string; readonly key?: string; readonly stateVersion?: number;
    readonly init?: () => Readonly<RunProjectionSummary> | null;
    readonly apply?: (prev: Readonly<RunProjectionSummary> | null, ev: { readonly type?: string; readonly data?: Readonly<RunProjectionSummary> | null }) => Readonly<RunProjectionSummary> | null;
    readonly wire?: { readonly view: (s: Readonly<RunProjectionSummary> | null) => Readonly<RunProjectionSummary> | null; readonly summary?: boolean };
    readonly project: (session: unknown) => Readonly<RunProjectionSummary> | null;
  }) => Promise<DshDisposable | { readonly dispose?: () => void | Promise<void> }> | DshDisposable | { readonly dispose?: () => void | Promise<void> };
  readonly appendPluginRecord?: (session: unknown, kind: string, payload: Readonly<RunProjectionSummary> | null) => Promise<void> | void;
}

const safeDispose = (fn: DshDisposable): void => { if (typeof fn === 'function') { try { fn(); } catch { /* ignore */ } } };

function getProjectionsService(ctx: DshContext): SessionProjectionsRuntime | undefined {
  return ctx.get?.<SessionProjectionsRuntime>('sessionProjections') ?? (ctx.sessionProjections as unknown as SessionProjectionsRuntime | undefined);
}

function resolveSessionId(session: unknown): string | null {
  if (typeof session === 'string' && session.length > 0) return session;
  if (typeof session === 'object' && session !== null) {
    const rec = session as { readonly id?: unknown; readonly sessionId?: unknown };
    if (typeof rec.id === 'string' && rec.id.length > 0) return rec.id;
    if (typeof rec.sessionId === 'string' && rec.sessionId.length > 0) return rec.sessionId;
  }
  return null;
}

/** 统一计算 assessDue（供 prompt-context 与 sessionProjections 共享，保证同口径）。 */
export function resolveAssessDue(
  state: BerrycodeRuntimeState, workspaceRoot: string, summary: Readonly<RunProjectionSummary>, interval?: number,
): boolean {
  if (summary.staleOracles > 0) return true;
  if (interval === undefined) return Boolean(summary.assessDue);
  if (summary.tier < 3 || summary.pauseReason === 'CONTROL_PLANE_TAMPERED') return false;
  const store = state.stores.get(workspaceRoot);
  if (!store) return Boolean(summary.assessDue);
  try {
    const run = store.getActiveRun(workspaceRoot);
    return run !== null && run.runId === summary.runId && run.unitsDoneSinceAssess >= interval;
  } catch { return Boolean(summary.assessDue); }
}

function projectActiveRun(
  session: unknown, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, config?: DshPluginConfig,
): Readonly<RunProjectionSummary> | null {
  if (state.ablated) return null;
  const sessionId = resolveSessionId(session);
  if (!sessionId) return null;
  const binding = state.sessionToRun.get(state.resolveRootSession(sessionId));
  if (!binding || binding.tier <= 1) return null;
  let summary: Readonly<RunProjectionSummary> | null;
  try { summary = service.getActiveRunSummary(sessionId); } catch { return null; }
  if (!summary || summary.tier <= 1 || summary.state === 'IDLE') return null;
  if (config?.periodicAssessInterval === undefined) return summary;
  const assessDue = resolveAssessDue(state, binding.workspaceRoot, summary, config.periodicAssessInterval);
  return summary.assessDue === assessDue ? summary : Object.freeze({ ...summary, assessDue });
}

/** 挂载 `dsh-berrycode` 会话投影：T0/T1 与空闲态返回 null（零 Dock），活跃 T2/T3 返回精简状态摘要。 */
export function attachSessionProjection(
  ctx: DshContext, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, config?: DshPluginConfig,
): DshDisposable {
  if (typeof ctx.inject !== 'function') return undefined;
  let disposed = false;
  let innerDispose: DshDisposable;
  const outerDispose = ctx.inject(['sessionProjections'], async (projCtx) => {
    const svc = getProjectionsService(projCtx);
    if (!svc?.register) return;
    try {
      const d = await svc.register({
        id: BERRYCODE_PROJECTION_ID, name: BERRYCODE_PROJECTION_ID, key: BERRYCODE_PROJECTION_ID, stateVersion: 1,
        init: () => null,
        apply: (prev, ev) => (ev?.type === 'berrycode/projection' ? (ev.data ?? null) : prev),
        wire: { view: (s) => s, summary: true },
        project: (session) => projectActiveRun(session, service, state, config),
      });
      const disposeFn = typeof d === 'function' ? d : (typeof d?.dispose === 'function' ? () => { try { void Promise.resolve(d.dispose?.()).catch(() => {}); } catch { /* ignore */ } } : undefined);
      if (disposed) { safeDispose(disposeFn); } else { const prev = innerDispose; innerDispose = disposeFn; safeDispose(prev); }
    } catch { /* host projection schema mismatch — degrades to /berry status */ }
  });
  return () => { disposed = true; const prev = innerDispose; innerDispose = undefined; safeDispose(prev); safeDispose(outerDispose); };
}

/** 经原生 `sessionProjections.appendPluginRecord` 或 `session.append` 推送投影更新；Headless 缺失时静默无操作。 */
export async function emitProjectionUpdate(ctx: DshContext, sessionId: string, summary: Readonly<RunProjectionSummary> | null): Promise<boolean> {
  const svc = getProjectionsService(ctx);
  if (svc?.appendPluginRecord) {
    try { await svc.appendPluginRecord(sessionId, BERRYCODE_PROJECTION_ID, summary); return true; } catch { return false; }
  }
  const sess = (ctx.agents ?? ctx.get?.('agents'))?.bySession?.(sessionId)?.session;
  if (typeof sess?.append === 'function') {
    try { await sess.append('berrycode/projection', summary); return true; } catch { return false; }
  }
  return false;
}
