/**
 * R15: the one place an opened handle's integrity verdict is chosen.
 *
 * Call it at the very end of construction: it installs `openIntegrity` / `openIntegrityState` (verified vs.
 * `skipped-forensic`) and points forensic handles at a sentinel that answers `FORENSIC_UNVERIFIED` or an observed
 * `CONTROL_PLANE_TAMPERED`, never `{ ok: true }`. A verified handle keeps answering exactly what it answered before.
 */
import type { IntegritySentinelResult } from '@berrycode/core';
import { ControlPlaneTamperedError } from './sqlite-store-codec.js';
import {
  forensicSentinelResult,
  observeForensicIntegrity,
  FORENSIC_OPEN_STATE,
  openIntegrityOf,
  VERIFIED_OPEN_STATE,
  type ForensicObservation,
  type OpenIntegrityState,
} from './sqlite-store-forensic.js';

export type { ForensicObservation, OpenIntegrityAccessors, OpenIntegrityStatus, OpenIntegrityState } from './sqlite-store-forensic.js';

/** 句柄暴露的取证观察入口（`sqlite-store.ts` 的箭头方法，自带 this）。 */
type OpenHandle = { readonly forensicObserve?: () => ForensicObservation };

/** R15 构造收尾：装 `openIntegrity` / `openIntegrityState`，并把取证句柄的哨兵换成「永不说通过」的取证哨兵。 */
export function verifyOpenIntegrity<T extends object>(store: T, skipped = openIntegrityOf(store) === 'skipped-forensic'): T {
  Object.defineProperty(store, 'openIntegrityState', { value: skipped ? FORENSIC_OPEN_STATE : VERIFIED_OPEN_STATE, enumerable: false });
  Object.defineProperty(store, 'openIntegrity', { value: skipped ? 'skipped-forensic' : 'verified', enumerable: false });
  if (!skipped) return store;
  Object.defineProperty(store, 'assertIntegritySentinel', { value: forensicSentinelOf(store), enumerable: false, configurable: true });
  return store;
}

/** 取证句柄的哨兵：观察到的篡改优先，否则未核验；永不 `ok: true`。 */
const forensicSentinelOf = (store: object): (() => IntegritySentinelResult) => () => forensicSentinelResult(observeHandle(store));

const NO_HANDLE: ForensicObservation = { status: 'unobservable', detail: 'handle exposes no state DB' };

/** 读一次已打开句柄的取证观察（只读）；句柄缺状态库时返回 `unobservable`，绝不当成通过。 */
export function observeHandle(store: object): ForensicObservation {
  const observe = (store as Partial<OpenHandle>).forensicObserve;
  return typeof observe === 'function' ? Reflect.apply(observe, store, []) : NO_HANDLE;
}

/** 快照结论 → 对外哨兵结论：失败保持 `CONTROL_PLANE_TAMPERED`，成功（快照三元组）投影成 `{ ok: true }`。 */
export function toSentinel(r: object): IntegritySentinelResult {
  return 'ok' in r ? { ok: false, code: 'CONTROL_PLANE_TAMPERED', detail: String((r as { detail?: string }).detail) } : { ok: true };
}

/** 哨兵失败结论一律按篡改失败关闭抛出（写路径与关库重置点沿用这一行为）。 */
export function throwing<T extends object>(capture: () => T): T {
  const r = capture();
  if ('ok' in r) throw new ControlPlaneTamperedError(String((r as { detail?: string }).detail));
  return r;
}
