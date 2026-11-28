/**
 * 可选扩展示范：重型驾驶舱只读 API（/api/berrycode.v1/status）与侧栏抽屉投影（独立计账，不占核心 7,200 LOC）。
 * 仅消费 `ctx.berrycode.getActiveRunSummary(sessionId)`，与核心单行 Dock 彻底解耦。
 */
import type { BerrycodeService, RunProjectionSummary } from '../../../packages/core/src/ports.js';

export const name = 'dsh-berrycode-cockpit';
export const inject = ['berrycode'] as const;
export const COCKPIT_STATUS_ROUTE = '/api/berrycode.v1/status' as const;

export interface CockpitRequest {
  readonly method?: string;
  readonly path?: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
}
export interface CockpitResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
export type CockpitRouteHandler = (req: CockpitRequest) => CockpitResponse;
export interface CockpitContext {
  readonly berrycode?: BerrycodeService;
  readonly http?: { readonly get?: (path: string, handler: CockpitRouteHandler) => (() => void) | void };
  readonly get?: <T = unknown>(service: string) => T | undefined;
  readonly effect?: (fn: () => (() => void) | void) => (() => void) | void;
}
export interface CockpitConfig { readonly registerRoute?: (path: string, handler: CockpitRouteHandler) => (() => void) | void; }
export interface SidebarDrawerPayload {
  readonly visible: boolean;
  readonly endpoint: typeof COCKPIT_STATUS_ROUTE;
  readonly sessionId: string;
  readonly badge: string;
  readonly progress: { readonly provenReqs: number; readonly totalReqs: number; readonly percent: number; readonly staleOracles: number };
  readonly run: Readonly<RunProjectionSummary> | null;
  readonly alerts: readonly string[];
}
export interface CockpitHandle {
  readonly endpoint: typeof COCKPIT_STATUS_ROUTE;
  readonly handleStatusRequest: CockpitRouteHandler;
  readonly getSidebarDrawer: (sessionId: string) => SidebarDrawerPayload;
  readonly dispose: () => void;
}

const JSON_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
});

const jsonResponse = (status: number, payload: unknown): CockpitResponse => ({
  status, headers: JSON_HEADERS, body: JSON.stringify(payload),
});
const cleanInline = (value: string): string =>
  value.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').replace(/\s+/g, ' ').trim();

/** 仅依据只读 RunProjectionSummary 构造可选重型侧栏抽屉载荷。 */
export function buildSidebarDrawer(sessionId: string, summary: Readonly<RunProjectionSummary> | null): SidebarDrawerPayload {
  if (!summary || summary.tier <= 1 || summary.state === 'IDLE') {
    return Object.freeze({
      visible: false, endpoint: COCKPIT_STATUS_ROUTE, sessionId, badge: 'IDLE',
      progress: Object.freeze({ provenReqs: 0, totalReqs: 0, percent: 0, staleOracles: 0 }),
      run: null, alerts: Object.freeze([]),
    });
  }
  const percent = summary.totalReqs > 0 ? Math.max(0, Math.min(100, Math.round((summary.provenReqs / summary.totalReqs) * 100))) : 0;
  const pauseReason = summary.pauseReason ? cleanInline(summary.pauseReason) : '';
  const alerts: string[] = [];
  if (pauseReason) alerts.push(`PAUSED:${pauseReason}`);
  if (summary.staleOracles > 0) alerts.push(`STALE_ORACLES:${summary.staleOracles}`);
  const badge = pauseReason ? `T${summary.tier} · ${summary.state} (${pauseReason})` : `T${summary.tier} · ${summary.state}`;
  return Object.freeze({
    visible: true, endpoint: COCKPIT_STATUS_ROUTE, sessionId, badge,
    progress: Object.freeze({ provenReqs: summary.provenReqs, totalReqs: summary.totalReqs, percent, staleOracles: summary.staleOracles }),
    run: summary, alerts: Object.freeze(alerts),
  });
}

export function apply(ctx: CockpitContext, config: CockpitConfig = {}): CockpitHandle {
  const berrycode = ctx.berrycode ?? ctx.get?.<BerrycodeService>('berrycode');
  if (!berrycode) throw new Error(`${name}: missing required Cordis service "berrycode"`);

  let disposed = false;
  const getSidebarDrawer = (sessionId: string): SidebarDrawerPayload =>
    buildSidebarDrawer(sessionId, disposed ? null : berrycode.getActiveRunSummary(sessionId));

  const handleStatusRequest: CockpitRouteHandler = (req) => {
    if (disposed) return jsonResponse(503, { ok: false, error: 'COCKPIT_DISPOSED' });
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') return jsonResponse(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    if (req.path && req.path.split('?')[0] !== COCKPIT_STATUS_ROUTE) return jsonResponse(404, { ok: false, error: 'NOT_FOUND' });
    const sessionId = req.query?.sessionId?.trim();
    if (!sessionId) return jsonResponse(400, { ok: false, error: 'MISSING_SESSION_ID' });
    const summary = berrycode.getActiveRunSummary(sessionId);
    return jsonResponse(200, {
      ok: true, apiVersion: 'berrycode.v1', readOnly: true, sessionId,
      active: summary !== null, summary, drawer: buildSidebarDrawer(sessionId, summary),
    });
  };

  const routeDisposer = config.registerRoute?.(COCKPIT_STATUS_ROUTE, handleStatusRequest)
    ?? ctx.http?.get?.(COCKPIT_STATUS_ROUTE, handleStatusRequest);
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (typeof routeDisposer === 'function') routeDisposer();
  };
  ctx.effect?.(() => dispose);
  return { endpoint: COCKPIT_STATUS_ROUTE, handleStatusRequest, getSidebarDrawer, dispose };
}
