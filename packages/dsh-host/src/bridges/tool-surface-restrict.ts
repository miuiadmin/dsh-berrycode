/**
 * BerryCode 2.0 M5: Physical tool pruning via `agent.ctx.tools.restrict()` (V2-R01 / F-06).
 *
 * Strictly restricted to read-only audit subagents on `agent/created` (one-shot, never toggled
 * on the root agent so prefix KV-Cache is never busted). Filters candidate allowlist against
 * `tools.definitions(child)` and excludes reserved `run_code` so DSH never throws on unknown tools.
 *
 * V2-R6: the read-only intent is also read from the pending-spawn marker (children are created inside
 * `startActivation`, before the spawner can register their policy), and `restrictReadonlyChildOnce` lets a
 * later listener apply the restriction regardless of `agent/created` listener order (never twice per child).
 */
import { dshAgentSessionId, disposeDsh, unwrapDshAgent, type DshAgent, type DshContext, type DshDisposable, type DshPluginConfig } from '../dsh-types.js';
import type { BerrycodeRuntimeState } from '../service.js';
import { READ_ONLY_TOOL_ALLOWLIST } from './firewall-post-exec.js';
import { isPendingReadonlyChild } from './workflow-readonly-surface.js';

export interface ToolSurfaceRestrictHandle {
  readonly restrictedCount: () => number;
  readonly dispose: () => void;
}

const RESERVED_NEVER_RESTRICT = new Set(['run_code']);
const RESTRICTED = new WeakMap<BerrycodeRuntimeState, Set<string>>();

const childKeys = (child: DshAgent): string[] => [child.id, dshAgentSessionId(child)].filter((v): v is string => typeof v === 'string' && v.length > 0);

export function applyReadonlyToolRestrict(
  child: DshAgent,
  allowlist: ReadonlySet<string> = READ_ONLY_TOOL_ALLOWLIST,
): DshDisposable {
  const childTools = child.ctx?.tools ?? child.ctx?.get?.('tools');
  if (!childTools?.restrict) return undefined;

  let allow: string[];
  if (typeof childTools.definitions === 'function') {
    const known = childTools.definitions(child).map((d) => d.name);
    allow = [...new Set(known.filter((n) => allowlist.has(n) && !RESERVED_NEVER_RESTRICT.has(n)))];
  } else {
    allow = [...allowlist].filter((n) => !RESERVED_NEVER_RESTRICT.has(n));
  }

  if (allow.length === 0) return undefined;
  try {
    return childTools.restrict({ allow });
  } catch {
    // Graceful fallback: tools.guard + tools/pre-execute still enforce readonly policy.
    return undefined;
  }
}

/** Read-only policy resolved at creation time: registered policy, else a pending read-only spawn of its parent. */
export function readonlyPolicyAtCreation(state: BerrycodeRuntimeState, child: DshAgent): 'readonly' | undefined {
  for (const k of childKeys(child)) {
    if (state.childPolicies.get(k) === 'readonly') return 'readonly';
  }
  return isPendingReadonlyChild(state, child) ? 'readonly' : undefined;
}

/** Apply the physical read-only tool surface to `child` at most once per runtime state; returns the disposer if applied. */
export function restrictReadonlyChildOnce(
  state: BerrycodeRuntimeState,
  child: DshAgent,
  allowlist?: ReadonlySet<string>,
): DshDisposable {
  const done = RESTRICTED.get(state) ?? new Set<string>();
  const keys = childKeys(child);
  if (keys.length === 0 || keys.some((k) => done.has(k))) return undefined;
  const d = applyReadonlyToolRestrict(child, allowlist);
  if (!d) return undefined;
  for (const k of keys) done.add(k);
  RESTRICTED.set(state, done);
  return d;
}

export function attachToolSurfaceRestrictBridge(
  ctx: DshContext,
  state: BerrycodeRuntimeState,
  config?: DshPluginConfig,
): ToolSurfaceRestrictHandle {
  const disposers: DshDisposable[] = [];
  let count = 0;

  if (config?.nativeToolRestrict === false) {
    return { restrictedCount: () => 0, dispose: () => {} };
  }

  const offCreated = ctx.on('agent/created', (raw) => {
    if (state.ablated) return;
    const child = unwrapDshAgent(raw);
    if (!child || readonlyPolicyAtCreation(state, child) !== 'readonly') return;
    const d = restrictReadonlyChildOnce(state, child);
    if (d) {
      count += 1;
      disposers.push(d);
    }
  });
  disposers.push(offCreated);

  return {
    restrictedCount: () => count,
    dispose: () => {
      RESTRICTED.delete(state);
      for (const d of disposers.splice(0)) disposeDsh(d);
    },
  };
}
