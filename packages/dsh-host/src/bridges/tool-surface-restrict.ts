/**
 * BerryCode 2.0 M5: Physical tool pruning via `agent.ctx.tools.restrict()` (V2-R01 / F-06).
 *
 * Strictly restricted to read-only audit subagents on `agent/created` (one-shot, never toggled
 * on the root agent so prefix KV-Cache is never busted). Filters candidate allowlist against
 * `tools.definitions(child)` and excludes reserved `run_code` so DSH never throws on unknown tools.
 */
import { dshAgentSessionId, disposeDsh, unwrapDshAgent, type DshAgent, type DshContext, type DshDisposable, type DshPluginConfig } from '../dsh-types.js';
import type { BerrycodeRuntimeState } from '../service.js';
import { READ_ONLY_TOOL_ALLOWLIST } from './firewall-post-exec.js';

export interface ToolSurfaceRestrictHandle {
  readonly restrictedCount: () => number;
  readonly dispose: () => void;
}

const RESERVED_NEVER_RESTRICT = new Set(['run_code']);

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
    if (!child) return;
    const childSid = dshAgentSessionId(child);
    const policy =
      (child.id ? state.childPolicies.get(child.id) : undefined) ??
      (childSid ? state.childPolicies.get(childSid) : undefined);
    if (policy !== 'readonly') return;
    const d = applyReadonlyToolRestrict(child);
    if (d) {
      count += 1;
      disposers.push(d);
    }
  });
  disposers.push(offCreated);

  return {
    restrictedCount: () => count,
    dispose: () => {
      for (const d of disposers.splice(0)) disposeDsh(d);
    },
  };
}
