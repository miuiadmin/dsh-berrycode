/**
 * SessionProjection 单行 Dock 投影桥接（Layer 2：零 /api/berrycode.v1 RPC，T0/T1 返 null 零渲染）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §6.1。
 */
import type { RunProjectionSummary } from '@berrycode/core';
import { disposeDsh, type DshContext, type DshDisposable, type DshPluginConfig } from './dsh-types.js';
import type { BerrycodeRuntimeState, BerrycodeServiceImpl } from './service.js';

export const BERRYCODE_PROJECTION_ID = 'dsh-berrycode' as const;
export const BERRYCODE_PROJECTION_EVENT_TYPE = 'plugin:dsh-berrycode/projection' as const;
const DSH_SESSION_MODULE = '@deepseek-ai/dsh-session';

type ProjectionSchema = {
  readonly parse: (v: unknown) => Readonly<RunProjectionSummary> | null;
};

type AppendPluginRecordFn = (
  session: unknown,
  type: string,
  data: Readonly<RunProjectionSummary> | null,
) => Promise<void> | void;

const PROJECTION_SCHEMA: ProjectionSchema = {
  parse(v) {
    if (v === null) return null;
    const r =
      typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    if (
      !r ||
      typeof r.runId !== 'string' ||
      typeof r.tier !== 'number' ||
      typeof r.state !== 'string'
    ) {
      throw new TypeError('Invalid dsh-berrycode projection');
    }
    return v as Readonly<RunProjectionSummary>;
  },
};

let cachedAppendPluginRecord: AppendPluginRecordFn | null | undefined;

async function loadAppendPluginRecord(): Promise<AppendPluginRecordFn | null> {
  if (cachedAppendPluginRecord !== undefined) return cachedAppendPluginRecord;
  try {
    const mod = (await import(String(DSH_SESSION_MODULE))) as {
      readonly appendPluginRecord?: unknown;
    };
    cachedAppendPluginRecord =
      typeof mod?.appendPluginRecord === 'function'
        ? (mod.appendPluginRecord as AppendPluginRecordFn)
        : null;
  } catch {
    cachedAppendPluginRecord = null;
  }
  return cachedAppendPluginRecord;
}

interface SessionProjectionsRuntime {
  readonly register?: (spec: {
    readonly id: string;
    readonly name?: string;
    readonly key?: string;
    readonly stateVersion?: number;
    readonly stateSchema?: ProjectionSchema;
    readonly init?: () => Readonly<RunProjectionSummary> | null;
    readonly apply?: (
      prev: Readonly<RunProjectionSummary> | null,
      ev: { readonly type?: string; readonly data?: Readonly<RunProjectionSummary> | null },
    ) => Readonly<RunProjectionSummary> | null;
    readonly wire?: {
      readonly view: (s: Readonly<RunProjectionSummary> | null) => Readonly<RunProjectionSummary> | null;
      readonly viewSchema?: ProjectionSchema;
      readonly summary?: boolean;
    };
    readonly project: (session: unknown) => Readonly<RunProjectionSummary> | null;
  }) =>
    | Promise<DshDisposable | { readonly dispose?: () => void | Promise<void> }>
    | DshDisposable
    | { readonly dispose?: () => void | Promise<void> };
  readonly appendPluginRecord?: (
    session: unknown,
    kind: string,
    payload: Readonly<RunProjectionSummary> | null,
  ) => Promise<void> | void;
}

const getProjectionsService = (ctx: DshContext): SessionProjectionsRuntime | undefined =>
  typeof ctx.get === 'function'
    ? ctx.get<SessionProjectionsRuntime>('sessionProjections')
    : (ctx.sessionProjections as unknown as SessionProjectionsRuntime | undefined);

const visibleProjection = (
  s: Readonly<RunProjectionSummary> | null | undefined,
): Readonly<RunProjectionSummary> | null => (!s || s.tier <= 1 || s.state === 'IDLE' ? null : s);

function resolveSessionId(session: unknown): string | null {
  if (typeof session === 'string' && session.length > 0) return session;
  if (typeof session !== 'object' || session === null) return null;
  const rec = session as { readonly id?: unknown; readonly sessionId?: unknown };
  if (typeof rec.id === 'string' && rec.id.length > 0) return rec.id;
  if (typeof rec.sessionId === 'string' && rec.sessionId.length > 0) return rec.sessionId;
  return null;
}

/** 统一计算 assessDue（供 prompt-context 与 sessionProjections 共享，保证同口径）。 */
export function resolveAssessDue(
  state: BerrycodeRuntimeState,
  workspaceRoot: string,
  summary: Readonly<RunProjectionSummary>,
  interval?: number,
): boolean {
  if (summary.staleOracles > 0) return true;
  if (interval === undefined) return Boolean(summary.assessDue);
  if (summary.tier < 3 || summary.pauseReason === 'CONTROL_PLANE_TAMPERED') return false;
  const store = state.stores.get(workspaceRoot);
  if (!store) return Boolean(summary.assessDue);
  try {
    const run = store.getActiveRun(workspaceRoot);
    return run !== null && run.runId === summary.runId && run.unitsDoneSinceAssess >= interval;
  } catch {
    return Boolean(summary.assessDue);
  }
}

function projectActiveRun(
  session: unknown,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  config?: DshPluginConfig,
): Readonly<RunProjectionSummary> | null {
  if (state.ablated) return null;
  const sessionId = resolveSessionId(session);
  if (!sessionId) return null;
  const binding = state.sessionToRun.get(state.resolveRootSession(sessionId));
  if (!binding || binding.tier <= 1) return null;

  let summary: Readonly<RunProjectionSummary> | null;
  try {
    summary = service.getActiveRunSummary(sessionId);
  } catch {
    return null;
  }
  if (!summary || summary.tier <= 1 || summary.state === 'IDLE') return null;
  if (config?.periodicAssessInterval === undefined) return summary;

  const assessDue = resolveAssessDue(
    state,
    binding.workspaceRoot,
    summary,
    config.periodicAssessInterval,
  );
  return summary.assessDue === assessDue ? summary : Object.freeze({ ...summary, assessDue });
}

/** 挂载 `dsh-berrycode` 会话投影：T0/T1 与空闲态返回 null（零 Dock），活跃 T2/T3 返回精简状态摘要。 */
export function attachSessionProjection(
  ctx: DshContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  config?: DshPluginConfig,
): DshDisposable {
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
        key: BERRYCODE_PROJECTION_ID,
        stateVersion: 1,
        stateSchema: PROJECTION_SCHEMA,
        init: () => null,
        apply: (prev, ev) =>
          ev?.type === BERRYCODE_PROJECTION_EVENT_TYPE || ev?.type === 'berrycode/projection'
            ? visibleProjection(ev.data)
            : prev,
        wire: { view: visibleProjection, viewSchema: PROJECTION_SCHEMA, summary: true },
        project: (session) => projectActiveRun(session, service, state, config),
      });
      if (disposed) {
        disposeDsh(d);
      } else {
        const prev = innerDispose;
        innerDispose = d;
        disposeDsh(prev);
      }
    } catch {
      /* host projection schema mismatch — degrades to /berry status */
    }
  });

  return () => {
    disposed = true;
    const prev = innerDispose;
    innerDispose = undefined;
    disposeDsh(prev);
    disposeDsh(outerDispose);
  };
}

/**
 * 经原生 `sessionProjections.appendPluginRecord` 或 `@deepseek-ai/dsh-session` 的 `appendPluginRecord`
 * 推送投影更新；Headless 缺失时静默无操作。
 */
export async function emitProjectionUpdate(
  ctx: DshContext,
  sessionId: string,
  summary: Readonly<RunProjectionSummary> | null,
  appendRecord?: AppendPluginRecordFn,
  state?: BerrycodeRuntimeState,
  config?: DshPluginConfig,
): Promise<boolean> {
  let clean = state?.ablated ? null : visibleProjection(summary);
  if (clean && state && config?.periodicAssessInterval !== undefined) {
    const binding = state.sessionToRun.get(state.resolveRootSession(sessionId));
    if (binding) {
      const assessDue = resolveAssessDue(
        state,
        binding.workspaceRoot,
        clean,
        config.periodicAssessInterval,
      );
      if (clean.assessDue !== assessDue) {
        clean = { ...clean, assessDue };
      }
    }
  }

  const payload =
    clean === null ? null : (JSON.parse(JSON.stringify(clean)) as Readonly<RunProjectionSummary>);
  const svc = getProjectionsService(ctx);
  if (svc?.appendPluginRecord) {
    try {
      await svc.appendPluginRecord(sessionId, BERRYCODE_PROJECTION_ID, payload);
      return true;
    } catch {
      return false;
    }
  }

  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents;
  const sess = (agents?.get?.(sessionId) ?? agents?.bySession?.(sessionId))?.session;
  const writer = appendRecord ?? (sess ? await loadAppendPluginRecord() : null);
  if (sess && writer) {
    try {
      await writer(sess, BERRYCODE_PROJECTION_EVENT_TYPE, payload);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
