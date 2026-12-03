/**
 * F7：派发内 commit 的守卫式撤销（宿主侧记录 / 读取 / 应用）。
 *
 * 对账判 CONTROL_PLANE_TAMPERED 且 HEAD 被移到派发前 HEAD 的直接子提交、新树仍含锁定 / 禁区改动时，
 * 写一条 `checkpoint` 事件 `{action: 'pending_git_undo', capturedHead, head, offenders}`（events.kind 有 CHECK 约束，复用既有事件族）。
 * `applyPendingGitUndo(runId, store)` 只应由 `handleResume` 在 `berrycode rollback --reanchor` 清除
 * CONTROL_PLANE_TAMPERED 之后调用：引擎做 `git reset --soft <capturedHead>`（永不 `--hard`），
 * 当前 HEAD 不是记录里的 commit、不是直接子提交、或树里已无记录的越权改动时拒绝。
 */
import {
  applyGuardedGitUndo,
  PENDING_GIT_HEAD_RESTORE_ACTION,
  PENDING_GIT_UNDO_ACTION,
  PENDING_GIT_UNDO_EVENT,
  PENDING_GIT_UNDO_RESOLVED_ACTION,
  type PendingGitUndoRecord,
  type SqliteStateStore,
} from '@berrycode/engines';
import { resolveRootRealpath } from './firewall-helpers.js';

export interface StoredPendingGitUndo extends PendingGitUndoRecord {
  readonly runId: string;
  readonly workspaceRoot: string;
}

interface StoredEvent {
  readonly kind: string;
  readonly payloadJson: string;
}

const actionOf = (ev: StoredEvent): string | null => {
  try {
    const action = (JSON.parse(ev.payloadJson) as { action?: unknown }).action;
    return typeof action === 'string' ? action : null;
  } catch {
    return null;
  }
};

export interface PendingGitUndoOutcome {
  readonly ok: boolean;
  /** 给 /berry resume 附加或作为失败原因的文本。 */
  readonly text: string;
}

/** 宿主侧可选端口：GitWorkspaceEngine.pendingGitUndoFor（测试替身未提供则不记录）。 */
interface PendingGitUndoPort {
  pendingGitUndoFor?: (
    repoRoot: string,
    mirrorId: string,
    lockedPaths: readonly string[],
    forbiddenGlobs: readonly string[],
  ) => Promise<PendingGitUndoRecord | null>;
}

const parseRecord = (ev: StoredEvent, runId: string, action: string): StoredPendingGitUndo | null => {
  try {
    const p = JSON.parse(ev.payloadJson) as Partial<PendingGitUndoRecord> & { workspaceRoot?: unknown; action?: unknown };
    if (p.action !== action) return null;
    if (typeof p.capturedHead !== 'string' || typeof p.head !== 'string' || !Array.isArray(p.offenders)) return null;
    if (typeof p.workspaceRoot !== 'string') return null;
    return {
      runId,
      workspaceRoot: p.workspaceRoot,
      capturedHead: p.capturedHead,
      head: p.head,
      offenders: p.offenders.filter((o): o is string => typeof o === 'string'),
      reason: typeof p.reason === 'string' ? p.reason : '',
    };
  } catch {
    return null;
  }
};

function loadPending(store: Pick<SqliteStateStore, 'listEvents'>, runId: string, action: string): StoredPendingGitUndo | null {
  let pending: StoredPendingGitUndo | null = null;
  for (const ev of store.listEvents(runId)) {
    if (ev.kind !== PENDING_GIT_UNDO_EVENT) continue;
    const a = actionOf(ev);
    if (a === PENDING_GIT_UNDO_RESOLVED_ACTION) pending = null;
    if (a === action) pending = parseRecord(ev, runId, action) ?? pending;
  }
  return pending;
}

/** 最近一条未撤销的 `pending_git_undo`；没有或已被 `pending_git_undo_resolved` 覆盖返回 null。 */
export function loadPendingGitUndo(store: Pick<SqliteStateStore, 'listEvents'>, runId: string): StoredPendingGitUndo | null {
  return loadPending(store, runId, PENDING_GIT_UNDO_ACTION);
}

/**
 * R7：最近一条未处置的 `pending_git_head_restore`（派发内 HEAD 被移到非直接子提交；只记录，HEAD 永不自动搬回）。
 * 与 F7 记录同族（`checkpoint` 事件），`pending_git_undo_resolved` 同样清除它。
 */
export function loadPendingGitHeadRestore(store: Pick<SqliteStateStore, 'listEvents'>, runId: string): StoredPendingGitUndo | null {
  return loadPending(store, runId, PENDING_GIT_HEAD_RESTORE_ACTION);
}

/**
 * 对账判 TAMPERED 且 F7 `pending_git_undo` 未命中时调用：HEAD 确实被移走才写检查点；同一 (captured, head) 已挂起 → 不重复写。
 */
export async function recordPendingGitHeadRestore(
  store: SqliteStateStore | undefined,
  deps: { readonly gitEngine: unknown },
  runId: string,
  workspaceRoot: string,
  mirrorId: string,
): Promise<StoredPendingGitUndo | null> {
  if (!store) return null;
  const engine = deps.gitEngine as { pendingGitHeadRestoreFor?: (root: string, mirrorId: string) => Promise<PendingGitUndoRecord | null> };
  if (typeof engine.pendingGitHeadRestoreFor !== 'function') return null;
  const rec = await engine.pendingGitHeadRestoreFor(workspaceRoot, mirrorId);
  if (!rec) return null;
  const pending = loadPendingGitHeadRestore(store, runId);
  if (pending && pending.head === rec.head && pending.capturedHead === rec.capturedHead) return pending;
  const stored: StoredPendingGitUndo = { ...rec, runId, workspaceRoot: resolveRootRealpath(workspaceRoot) };
  store.runInShortTx((tx) =>
    tx.appendEvent(runId, PENDING_GIT_UNDO_EVENT, JSON.stringify({ action: PENDING_GIT_HEAD_RESTORE_ACTION, ...stored })),
  );
  return stored;
}

/** 对账判 TAMPERED 后调用：HEAD 未动 / 非直接子提交 / 提交树干净 → 不写记录；同一记录已挂起 → 不重复写。 */
export async function recordPendingGitUndo(
  store: SqliteStateStore | undefined,
  deps: { readonly gitEngine: unknown },
  runId: string,
  workspaceRoot: string,
  mirrorId: string,
  lockedPaths: readonly string[],
  forbiddenGlobs: readonly string[],
): Promise<StoredPendingGitUndo | null> {
  if (!store) return null;
  const engine = deps.gitEngine as {
    pendingGitUndoFor?: PendingGitUndoPort['pendingGitUndoFor'];
  };
  if (typeof engine.pendingGitUndoFor !== 'function') return null;
  const rec = await engine.pendingGitUndoFor(workspaceRoot, mirrorId, lockedPaths, forbiddenGlobs);
  if (!rec) return null;
  const pending = loadPendingGitUndo(store, runId);
  if (pending && pending.head === rec.head && pending.capturedHead === rec.capturedHead) return pending;
  const stored: StoredPendingGitUndo = { ...rec, runId, workspaceRoot: resolveRootRealpath(workspaceRoot) };
  store.runInShortTx((tx) => tx.appendEvent(runId, PENDING_GIT_UNDO_EVENT, JSON.stringify({ action: PENDING_GIT_UNDO_ACTION, ...stored })));
  return stored;
}

/**
 * 守卫式撤销挂起的 commit。前置：Run 不再是 CONTROL_PLANE_TAMPERED（已由 `berrycode rollback --reanchor` 人工清除）。
 * 没有挂起记录返回 null；否则返回 ok / 拒绝原因，并把结果写成 `pending_git_undo_resolved`（仅 ok 时清除挂起）。
 */
export async function applyPendingGitUndo(runId: string, store: SqliteStateStore): Promise<PendingGitUndoOutcome | null> {
  const pending = loadPendingGitUndo(store, runId);
  if (!pending) return null;
  const run = store.runInShortTx((tx) => tx.getRun(runId));
  if (run?.pauseReason === 'CONTROL_PLANE_TAMPERED') {
    return { ok: false, text: `pending git undo for ${runId} withheld: run is still CONTROL_PLANE_TAMPERED; run \`berrycode rollback --reanchor\` first` };
  }
  const outcome = await applyGuardedGitUndo(resolveRootRealpath(pending.workspaceRoot), pending);
  const text = outcome.ok
    ? `undid in-dispatch commit ${pending.head.slice(0, 12)}: HEAD -> ${outcome.undoneHead.slice(0, 12)} (soft reset, worktree untouched; ` +
      `index realigned for ${outcome.restoredIndex.join(', ')})`
    : `pending git undo for ${runId} ${outcome.reason}`;
  if (outcome.ok) {
    const resolved = { action: PENDING_GIT_UNDO_RESOLVED_ACTION, applied: true, head: pending.head, undoneHead: outcome.undoneHead };
    store.runInShortTx((tx) => tx.appendEvent(runId, PENDING_GIT_UNDO_EVENT, JSON.stringify(resolved)));
  }
  return { ok: outcome.ok, text };
}
