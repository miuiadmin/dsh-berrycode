/**
 * V2-R6 item 3: pending read-only spawn marker.
 *
 * DSH creates a subagent *inside* `subagents.startActivation()` (the workflow engine's PTC host does the same with
 * `provider: 'spawn'`, `parent: <root agent>`), so `agent/created` fires before the spawner's `await` returns and
 * before it can register `childPolicies.set(id, 'readonly')`. The physical `tools.restrict()` on `agent/created`
 * therefore never saw a read-only child and the firewall handler filed it as `r1_r4`.
 *
 * Spawners mark the parent *before* calling `startActivation` and clear it in `finally`; `agent/created` handlers
 * read (not consume) the marker and treat a child of the marked parent as read-only at creation time.
 */
import type { BerrycodeRuntimeState } from '../service.js';
import { dshAgentParentId, type DshAgent } from '../dsh-types.js';

export const PENDING_READONLY_SPAWNS_SYMBOL = Symbol.for('dsh-berrycode.pendingReadonlySpawns');

type StateWithPending = BerrycodeRuntimeState & {
  [PENDING_READONLY_SPAWNS_SYMBOL]?: Map<string, number>;
};

const getPendingMap = (state: BerrycodeRuntimeState, create: boolean): Map<string, number> | undefined => {
  const rec = state as StateWithPending;
  return rec[PENDING_READONLY_SPAWNS_SYMBOL] ?? (create ? (rec[PENDING_READONLY_SPAWNS_SYMBOL] = new Map<string, number>()) : undefined);
};

const parentKeys = (parent: DshAgent | undefined): string[] =>
  [parent?.id, parent?.sessionId, parent?.session?.id].filter((v): v is string => typeof v === 'string' && v.length > 0);

/** Mark every child created next for this parent as read-only (ref-counted; nesting-safe). */
export function markPendingReadonlySpawn(state: BerrycodeRuntimeState, parent: DshAgent | undefined): void {
  const keys = parentKeys(parent);
  if (keys.length === 0) return;
  const map = getPendingMap(state, true)!;
  for (const k of keys) map.set(k, (map.get(k) ?? 0) + 1);
}

export function clearPendingReadonlySpawn(state: BerrycodeRuntimeState, parent: DshAgent | undefined): void {
  const map = getPendingMap(state, false);
  if (!map) return;
  for (const k of parentKeys(parent)) {
    const n = (map.get(k) ?? 0) - 1;
    if (n <= 0) map.delete(k);
    else map.set(k, n);
  }
}

/** Whether `child`'s parent (by agent id or parent session) currently has a pending read-only spawn. */
export function isPendingReadonlyChild(state: BerrycodeRuntimeState, child: DshAgent): boolean {
  const map = getPendingMap(state, false);
  if (!map) return false;
  const parentId = dshAgentParentId(child);
  return parentId !== undefined && parentId.length > 0 && (map.get(parentId) ?? 0) > 0;
}

/** Run `start()` with the parent marked read-only: every child it creates (synchronously inside) is read-only. */
export async function withPendingReadonlySpawn<T>(
  state: BerrycodeRuntimeState,
  parent: DshAgent | undefined,
  start: () => T | PromiseLike<T>,
): Promise<T> {
  markPendingReadonlySpawn(state, parent);
  try {
    return await start();
  } finally {
    clearPendingReadonlySpawn(state, parent);
  }
}
