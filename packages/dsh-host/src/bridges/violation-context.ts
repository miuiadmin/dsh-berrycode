/**
 * BerryCode 2.0 M5.4 (V2-R02): non-closing firewall violations (rollback / oracle marked dirty / tamper)
 * reach the model as 1–2 lines of `additionalContexts` through `tools/post-execute`.
 * Fed by `FirewallBridgeDeps.onReconciled`; keyed by the same exec id the firewall uses.
 */
import { disposeDsh, type DshContext, type DshToolExecution } from '../dsh-types.js';
import type { FirewallReconcileNotice } from './firewall-post-exec.js';

const MAX_PENDING = 256;

export interface ViolationContextBridge {
  readonly onReconciled: (notice: FirewallReconcileNotice) => void;
  readonly dispose: () => void;
}

const execKey = (exec: DshToolExecution): string =>
  (typeof exec.callId === 'string' && exec.callId ? exec.callId : undefined) ??
  (typeof exec.token === 'string' ? exec.token : 'exec');

/** Builds at most two short lines for a reconcile notice; returns [] when nothing was rolled back or invalidated. */
export function buildViolationContextLines(notice: FirewallReconcileNotice): string[] {
  const lines: string[] = [];
  if (notice.controlPlaneTampered) {
    lines.push(`[BERRYCODE] ${notice.tool}: control plane tampered; run paused. Stop and tell the human.`);
    return lines;
  }
  if (!notice.result.ok) {
    const paths = notice.result.rolledBackPaths.slice(0, 3).join(', ') || 'workspace changes';
    const code = notice.result.violationCode ?? 'FIREWALL_BLOCKED';
    lines.push(`[BERRYCODE ${code}] ${notice.tool} write rolled back (${paths}); stay inside allowedWriteGlobs.`);
  }
  if (notice.invalidatedOracles.length > 0) {
    const ids = notice.invalidatedOracles.slice(0, 5).join(', ');
    lines.push(`[BERRYCODE] Oracles marked dirty by this edit: ${ids}; re-verify via submit_unit.`);
  }
  return lines.slice(0, 2);
}

function mergeContexts(base: unknown, lines: readonly string[]): unknown {
  const obj = base && typeof base === 'object' ? (base as { additionalContexts?: unknown }) : undefined;
  const prev = Array.isArray(obj?.additionalContexts) ? (obj.additionalContexts as unknown[]) : [];
  return { ...(obj ?? {}), additionalContexts: [...prev, ...lines] };
}

export function attachViolationContextBridge(ctx: DshContext): ViolationContextBridge {
  const pending = new Map<string, string[]>();
  const onReconciled = (notice: FirewallReconcileNotice): void => {
    const lines = buildViolationContextLines(notice);
    if (lines.length === 0) return;
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
    pending.set(notice.token, lines);
  };
  const off = ctx.on('tools/post-execute', async (exec, _result, next) => {
    const base = await next?.();
    const key = execKey(exec);
    const lines = pending.get(key);
    if (!lines) return base;
    pending.delete(key);
    return mergeContexts(base, lines);
  });
  return {
    onReconciled,
    dispose: () => {
      pending.clear();
      disposeDsh(off);
    },
  };
}
