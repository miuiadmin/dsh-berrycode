/**
 * V2-R6 item 1: execution-identity hardening for the `tools/execute` around-dispatch wrapper.
 *
 * Installed DSH dispatcher facts (cordis `EventsService`): `prepend` registers with `unshift` (LIFO — a hook
 * registered later with `prepend` lands OUTSIDE every earlier one), `push` hooks registered after ours land
 * INSIDE ours, there is no priority field, and `waterfall` hands every hook the *same* `exec` object without
 * copying it (only `exec.arguments` is deep-frozen by the tools registry at creation). An inner hook can therefore
 * reassign `exec.arguments` / `exec.name` between our pre-check and the tool body, which reads both at dispatch.
 *
 * `armDispatchGuard` makes the wrapper's decision independent of listener order:
 *  - the decision `tools/pre-execute` already computed for this token is reused (same arguments object + snapshot);
 *  - otherwise the identity-only denials that post-exec reconciliation cannot repair are re-derived here
 *    (read-only subagent, R1 control-plane / credential paths);
 *  - the identity slots of the approved `exec` (`name`, `arguments`, `token`, …) are locked non-writable /
 *    non-configurable and the arguments deep-frozen; an accessor in any slot fails closed;
 *  - the wrapped `next()` re-hashes `name` + `arguments` right before the inner chain runs (mismatch → blocked).
 */
import { BERRY_ERROR_CODES, sha256Hex, type BerryErrorCode, type FirewallDecision, type WriteIntent } from '@berrycode/core';
import type { DshPreExecuteDecision, DshToolExecution, DshToolResult } from '../dsh-types.js';
import { snapArgs } from './firewall-helpers.js';

/** Slots the tool body / scheduler read at dispatch. `signal` is deliberately absent (the registry reassigns it). */
const IDENTITY_SLOTS = ['name', 'arguments', 'token', 'callId', 'agent', 'sessionId', 'cwd', 'parent', 'toolSet'] as const;

const berryCodeOr = (v: unknown, fallback: BerryErrorCode): BerryErrorCode =>
  typeof v === 'string' && (BERRY_ERROR_CODES as readonly string[]).includes(v) ? (v as BerryErrorCode) : fallback;

const tokenKey = (exec: DshToolExecution): string | symbol | null =>
  typeof exec.token === 'symbol' || (typeof exec.token === 'string' && exec.token.length > 0) ? exec.token : null;

const freezeDeep = (value: unknown, seen: WeakSet<object>): void => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const v of Object.values(value as Record<string, unknown>)) freezeDeep(v, seen);
  Object.freeze(value);
};

/** Identity hash of the slots that drive our decision; `null` when the arguments are not hashable plain data. */
export function executionIdentityHash(exec: DshToolExecution): string | null {
  try {
    return sha256Hex(`${exec.name}\0${JSON.stringify(exec.arguments ?? null)}`);
  } catch {
    return null;
  }
}

/** Reuse contract of the synchronous `tools.guard` pre-evaluation (same run / tool / paths / arguments object / snapshot). */
export interface GuardEvalCacheEntry {
  readonly runId: string;
  readonly tool: string;
  readonly pathsKey: string;
  readonly args: unknown;
  readonly argsSnap: string;
  readonly results: Map<object, FirewallDecision | Promise<FirewallDecision>>;
}

/** 同一 token 的 guard 同步预判结果可复用：Run / 工具 / 解析路径 / 参数对象与快照全同才命中。 */
export function isGuardCacheHit(
  cached: GuardEvalCacheEntry | undefined,
  runId: string,
  exec: DshToolExecution,
  resolvedPaths: readonly string[],
  argsSnap: string | null,
): boolean {
  if (!cached || argsSnap === null) return false;
  return (
    cached.runId === runId &&
    cached.tool === exec.name &&
    cached.pathsKey === resolvedPaths.join('\0') &&
    cached.args === exec.arguments &&
    cached.argsSnap === argsSnap
  );
}


export const isCacheToken = (t: unknown): t is string | symbol =>
  typeof t === 'symbol' || (typeof t === 'string' && t.length > 0);

/** Write intent handed to the external guards: resolved paths, tool, content payload and the raw arguments. */
export const buildWriteIntent = (exec: DshToolExecution, paths: readonly string[]): WriteIntent => {
  const args = exec.arguments;
  const contentKeys = ['content', 'new_string', 'new_str', 'file_text', 'patch', 'input'] as const;
  const content = args ? contentKeys.map((k) => args[k]).find((v): v is string => typeof v === 'string') : undefined;
  return {
    paths,
    tool: exec.name,
    ...(content !== undefined ? { content } : {}),
    ...(args ? { arguments: args } : {}),
  };
};

interface IdentityMemo {
  readonly args: unknown;
  readonly snap: string | null;
  readonly decision: DshPreExecuteDecision;
}

/** Decisions already computed by our `tools/pre-execute` hook, keyed by execution token (bounded). */
const PRE_DECISIONS = new Map<string | symbol, IdentityMemo>();

/** Called by the pre-execute hook so the around-dispatch layer can reuse its result without re-evaluating guards. */
export function rememberPreDecision(exec: DshToolExecution, decision: DshPreExecuteDecision): void {
  const tok = tokenKey(exec);
  if (tok === null) return;
  if (PRE_DECISIONS.size >= 64) PRE_DECISIONS.delete(PRE_DECISIONS.keys().next().value!);
  PRE_DECISIONS.set(tok, { args: exec.arguments, snap: snapArgs(exec.arguments), decision });
}

function recallPreDecision(exec: DshToolExecution): IdentityMemo | undefined {
  const tok = tokenKey(exec);
  const entry = tok === null ? undefined : PRE_DECISIONS.get(tok);
  if (tok !== null) PRE_DECISIONS.delete(tok);
  return entry && entry.args === exec.arguments && entry.snap === snapArgs(exec.arguments) ? entry : undefined;
}

type CoreDecisionOf = (exec: DshToolExecution) => DshPreExecuteDecision | { readonly reason: string; readonly info?: Record<string, unknown> } | undefined;

/**
 * Denials that must hold before the body runs no matter which listener ran first. Lease / scope / locked-test
 * denials stay with the unconditional reconcile layer (write → rollback keeps its existing error-code contract).
 */
function preDispatchDecision(exec: DshToolExecution, coreDecision: CoreDecisionOf): DshPreExecuteDecision {
  const recalled = recallPreDecision(exec);
  if (recalled) return recalled.decision;
  const decision = coreDecision(exec);
  if (!decision?.info) return undefined;
  const info = decision.info;
  if (info.policy !== 'readonly' && !/^R1_/.test(String(info.violationCode ?? ''))) return undefined;
  return decision as DshPreExecuteDecision;
}

export interface DispatchGuard {
  /** Failure result to return instead of dispatching (`undefined` = dispatch allowed). */
  readonly failure: DshToolResult | undefined;
  /** The wrapped `next`: re-derives the identity right before the inner chain runs. */
  readonly dispatch: (next: () => Promise<DshToolResult>) => Promise<DshToolResult>;
}

/** Locks (or fails closed on) the execution identity and returns the order-independent pre-dispatch decision. */
export function armDispatchGuard(
  exec: DshToolExecution,
  coreDecision: CoreDecisionOf,
  failureOf: (reason: string, code: BerryErrorCode) => DshToolResult,
): DispatchGuard {
  const pre = preDispatchDecision(exec, coreDecision);
  if (pre) return { failure: failureOf(pre.reason, berryCodeOr(pre.info?.code, 'FIREWALL_BLOCKED')), dispatch: unreachable };
  const identity = executionIdentityHash(exec);
  const lock = lockExecutionIdentity(exec, identity);
  if (!lock.ok) return { failure: failureOf(`[FIREWALL_BLOCKED] ${lock.reason}`, 'FIREWALL_BLOCKED'), dispatch: unreachable };
  return {
    failure: undefined,
    dispatch: async (next) => {
      if (executionIdentityHash(exec) !== identity) {
        return failureOf('[FIREWALL_BLOCKED] tool execution identity changed between firewall check and dispatch', 'FIREWALL_BLOCKED');
      }
      return next();
    },
  };
}

const unreachable = async (): Promise<DshToolResult> => {
  throw new Error('firewall: dispatch after a refused pre-check');
};

export interface IdentityLock {
  readonly ok: boolean;
  readonly reason: string;
}

/** Make the approved identity immutable for every hook inside us; an accessor slot (getter swap trick) fails closed. */
export function lockExecutionIdentity(exec: DshToolExecution, hash: string | null): IdentityLock {
  if (hash === null) return { ok: false, reason: 'tool arguments are not plain JSON data' };
  freezeDeep(exec.arguments, new WeakSet());
  const record = exec as unknown as Record<string, unknown>;
  for (const slot of IDENTITY_SLOTS) {
    if (!Object.prototype.hasOwnProperty.call(record, slot)) continue;
    const desc = Object.getOwnPropertyDescriptor(record, slot);
    if (!desc || !('value' in desc)) return { ok: false, reason: `execution slot "${slot}" is an accessor` };
    if (!desc.configurable) {
      if (desc.writable) return { ok: false, reason: `execution slot "${slot}" is writable and non-configurable` };
      continue;
    }
    try {
      Object.defineProperty(record, slot, { ...desc, writable: false, configurable: false });
    } catch (err) {
      return { ok: false, reason: `cannot lock execution slot "${slot}": ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (executionIdentityHash(exec) !== hash) return { ok: false, reason: 'execution identity changed while locking' };
  return { ok: true, reason: '' };
}
