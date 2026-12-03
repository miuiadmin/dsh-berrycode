/**
 * Layer 2 HMR 热替换状态保活桥接：区分 'replacement' 与 'removal'。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §6.1。
 */
import type { DshContext, DshDisposable, DshPluginFiber } from '../dsh-types.js';
import { BerrycodeRuntimeState } from '../service.js';
import { clearRunGoalRef } from './goal-subagent.js';

export const HMR_RETAINER_SYMBOL = Symbol.for('dsh-berrycode.hmrRetainer');
const DEFAULT_PLUGIN_KEY = 'default';

export type DshHmrPluginFiber = DshPluginFiber & { readonly reason?: string };

export interface HmrRetainedBucket {
  readonly state: BerrycodeRuntimeState;
  readonly abortControllers: Map<string, AbortController>;
  readonly retainedAt: number;
}

type GlobalWithRetainer = typeof globalThis & {
  [HMR_RETAINER_SYMBOL]?: Map<string, HmrRetainedBucket>;
};

const getRetainerMap = (): Map<string, HmrRetainedBucket> =>
  ((globalThis as GlobalWithRetainer)[HMR_RETAINER_SYMBOL] ??= new Map<string, HmrRetainedBucket>());

/** 从跨模块隔离的全局 Symbol 槽位获取或创建 HMR 保活状态桶。 */
export function acquireRetainedState(pluginKey = DEFAULT_PLUGIN_KEY): HmrRetainedBucket {
  const map = getRetainerMap();
  const existing = map.get(pluginKey);
  if (existing) return existing;
  const bucket: HmrRetainedBucket = {
    state: new BerrycodeRuntimeState(),
    abortControllers: new Map(),
    retainedAt: Date.now(),
  };
  map.set(pluginKey, bucket);
  return bucket;
}

/** 在 HMR 保活的 `state` 上按全局 Symbol 读写槽位。 */
export function stateSlot<T>(state: BerrycodeRuntimeState, key: string, init: () => T): T {
  const rec = state as unknown as Record<symbol, T | undefined>;
  return (rec[Symbol.for(key)] ??= init());
}

/** 实测 DSH 0.2.2-rc.5 判定：区分插件 HMR 热替换（true）与真正卸载移除（false）。 */
export function isHmrReplacement(
  ctx: DshContext,
  fiber: DshHmrPluginFiber | undefined,
  callback: unknown,
): boolean {
  if (!fiber || fiber.reason === 'removal') return false;
  return (
    fiber.reason === 'replacement' ||
    Boolean(fiber.uid != null || (ctx.registry && !ctx.registry.has(callback)))
  );
}

function matchesPluginFiber(fiber: DshHmrPluginFiber, pluginCallback: unknown): boolean {
  const fiberCallback = fiber.callback ?? fiber.runtime?.callback;
  return fiberCallback === undefined || fiberCallback === pluginCallback;
}

function disposeRetainedBucket(bucket: HmrRetainedBucket, pluginKey: string): void {
  for (const controller of bucket.abortControllers.values()) {
    try {
      if (!controller.signal.aborted) {
        controller.abort('plugin_removed');
      }
    } catch {
      /* ignore */
    }
  }
  bucket.abortControllers.clear();
  bucket.state.disposeAllStores();
  const s = bucket.state;
  for (const b of s.sessionToRun.values()) {
    clearRunGoalRef(b.runId, s);
  }
  const mapsToClear = [
    s.sessionToRun,
    s.childToRootSession,
    s.childAgentToSession,
    s.childPolicies,
    s.pendingHumanAmendTokens,
    s.pendingHumanDebtTokens,
    s.preflightReceipts,
    s.clarificationAnswers,
    s.activeBackgroundWriters,
    s.liveWorkspaceWriters,
    s.seededWriters,
    s.turnStopInterventions,
    s.pauseReasons,
    s.reuseCatalogs,
  ];
  for (const map of mapsToClear) {
    map.clear();
  }
  const sRec = s as unknown as Record<symbol, unknown>;
  for (const symKey of [
    'dsh-berrycode.dispatchedSnapshots',
    'dsh-berrycode.pendingReadonlySpawns',
    'dsh-berrycode.runPinnedConfig',
    'dsh-berrycode.ablatedState',
    'dsh-berrycode.usageBaselines',
  ]) {
    const sym = Symbol.for(symKey);
    if (sRec[sym] instanceof Map) (sRec[sym] as Map<unknown, unknown>).clear();
    delete sRec[sym];
  }
  for (const symKey of [
    'dsh-berrycode.hostMem',
    'dsh-berrycode.assessGateMem',
    'dsh-berrycode.goalRefs',
    'dsh-berrycode.meterDedup',
    'dsh-berrycode.gitEngine',
  ]) {
    const sym = Symbol.for(symKey);
    const bag = sRec[sym] as Record<string, unknown> | undefined;
    if (bag && typeof bag === 'object') {
      for (const v of Object.values(bag)) {
        if (v instanceof Map || v instanceof Set) v.clear();
      }
    }
    delete sRec[sym];
  }
  const retainer = getRetainerMap();
  if (retainer.get(pluginKey) === bucket) {
    retainer.delete(pluginKey);
  }
}

/** 仅在真正 'removal' 时中止控制器、释放 SQLite 并清空保活槽；'replacement' 全量保活。 */
export function attachHmrRetainer(
  ctx: DshContext,
  pluginCallback: unknown,
  bucket: HmrRetainedBucket,
  pluginKey = DEFAULT_PLUGIN_KEY,
): DshDisposable {
  const ownFiber = (ctx as { readonly fiber?: DshHmrPluginFiber }).fiber;
  let lastFiber: DshHmrPluginFiber | undefined = ownFiber;
  let released = false;
  const releaseOnce = (): void => {
    if (!released) {
      released = true;
      disposeRetainedBucket(bucket, pluginKey);
    }
  };
  const unsubPlugin = ctx.on('internal/plugin', (fiber: DshHmrPluginFiber) => {
    if (ownFiber ? fiber !== ownFiber : !matchesPluginFiber(fiber, pluginCallback)) return;
    lastFiber = fiber;
    if (!isHmrReplacement(ctx, fiber, pluginCallback)) {
      releaseOnce();
    }
  });
  const unsubEffect = ctx.effect?.(() => () => {
    if (!isHmrReplacement(ctx, lastFiber, pluginCallback)) {
      releaseOnce();
    }
  });
  return () => {
    if (typeof unsubPlugin === 'function') unsubPlugin();
    if (typeof unsubEffect === 'function') unsubEffect();
  };
}
