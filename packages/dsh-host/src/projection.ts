/**
 * SessionProjection 单行 Dock 投影桥接（Layer 2：零 /api/berrycode.v1 RPC，T0/T1 返 null 零渲染）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §6.1。
 */
import type { RunProjectionSummary } from '@berrycode/core';
import type { DshContext, DshDisposable } from './dsh-types.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from './service.js';

export const BERRYCODE_PROJECTION_ID = 'dsh-berrycode' as const;

interface SessionProjectionsRuntime {
  readonly register?: (spec: {
    readonly id: string;
    readonly name?: string;
    readonly project: (session: unknown) => Readonly<RunProjectionSummary> | null;
  }) => Promise<DshDisposable> | DshDisposable;
  readonly appendPluginRecord?: (session: unknown, kind: string, payload: Readonly<RunProjectionSummary> | null) => Promise<void> | void;
}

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

function projectActiveRun(session: unknown, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState): Readonly<RunProjectionSummary> | null {
  if (state.ablated) return null;
  const sessionId = resolveSessionId(session);
  if (!sessionId) return null;
  const summary = service.getActiveRunSummary(sessionId);
  return summary && summary.tier > 1 && summary.state !== 'IDLE' ? summary : null;
}

/** 挂载 `dsh-berrycode` 会话投影：T0/T1 与空闲态返回 null（零 Dock），活跃 T2/T3 返回精简状态摘要。 */
export function attachSessionProjection(ctx: DshContext, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState): DshDisposable {
  if (typeof ctx.inject !== 'function') return undefined;
  let disposed = false;
  let innerDispose: DshDisposable;
  const outerDispose = ctx.inject(['sessionProjections'], async (projCtx) => {
    const svc = getProjectionsService(projCtx);
    if (!svc?.register) return;
    try {
      const d = await svc.register({
        id: BERRYCODE_PROJECTION_ID,
        name: BERRYCODE_PROJECTION_ID,
        project: (session) => projectActiveRun(session, service, state),
      });
      if (disposed) { if (typeof d === 'function') d(); } else { innerDispose = d; }
    } catch { /* host projection schema mismatch — degrades to /berry status */ }
  });
  return () => {
    disposed = true;
    if (typeof innerDispose === 'function') innerDispose();
    innerDispose = undefined;
    if (typeof outerDispose === 'function') outerDispose();
  };
}

/** 经原生 `sessionProjections.appendPluginRecord` 推送投影更新；Headless 缺失时静默无操作。 */
export async function emitProjectionUpdate(ctx: DshContext, sessionId: string, summary: Readonly<RunProjectionSummary> | null): Promise<boolean> {
  const svc = getProjectionsService(ctx);
  if (!svc?.appendPluginRecord) return false;
  try {
    await svc.appendPluginRecord(sessionId, BERRYCODE_PROJECTION_ID, summary);
    return true;
  } catch { return false; }
}
