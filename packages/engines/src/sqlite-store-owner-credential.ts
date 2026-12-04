/**
 * R14-B：进程序列化的 Run 所有权凭据（`<state.db>.owner`，`0600`）。
 *
 * 为什么需要它：`open()` 不重建内存能力（`#owners`），所以重启后的宿主对自己仍持有的 Run 无法继续写；但
 * W101 F-01 又要求「从未声明拥有该 Run 的 store 一律拒绝写」。在同一个进程里，两个 store 的 `process.pid` 完全相同，
 * DB 行本身无法表达「是哪个**进程**写的」。凭据补上这一维：
 *  - 记录写凭据的进程 pid + 该进程的**启动时刻**（`processStartEpoch`）；
 *  - 记录**持有者**是否仍在进程内（同一进程里后开的第二个 store 不得顺着同一份凭据认领）；
 *  - `open()` 只把同时满足这两条的 Run 认回 `#owners`。
 *
 * 失败语义：凭据缺失 / 损坏 / 旧格式 / 启动时刻不可得 → 视为**无凭据**（回到 R14 之前的行为，绝不扩大权限），
 * 且绝不让开库失败。写入尽力而为。
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { MAX_LEASE_MS } from './sqlite-store-lease.js';

/** 单条 Run 所有权凭据。`processStartEpoch` 为 null 表示当时不可得（这类凭据永远不会被认回）。 */
export interface OwnerCredential {
  readonly runId: string;
  readonly sessionId: string;
  readonly pid: number;
  readonly processStartEpoch: number | null;
  readonly leaseExpiresAt: number;
}

/** 行读取结果（由 store 注入，避免本模块依赖 SQL）。 */
export type RowSnapshot = { readonly sessionId: string | null; readonly ownerPid: number } | null;

/** 凭据文件路径（与 `state.db` 同目录）。 */
export const credentialPathFor = (dbPath: string): string => `${dbPath}.owner`;

const isCredential = (v: unknown): v is OwnerCredential => {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.runId === 'string' &&
    c.runId.length > 0 &&
    typeof c.sessionId === 'string' &&
    c.sessionId.length > 0 &&
    typeof c.pid === 'number' &&
    typeof c.leaseExpiresAt === 'number' &&
    (c.processStartEpoch === null || typeof c.processStartEpoch === 'number')
  );
};

/** 读回凭据；任何异常（缺失 / 损坏 / 旧格式）都返回 null，即「没有凭据」。 */
export const readOwnerCredential = (dbPath: string): OwnerCredential | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(credentialPathFor(dbPath), 'utf8'));
    return isCredential(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/** 尽力写入凭据（临时文件 + 原子 rename，`0600`）；失败只记日志，绝不影响主流程。 */
export const writeOwnerCredential = (dbPath: string, cred: OwnerCredential): void => {
  const target = credentialPathFor(dbPath);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(cred), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
    chmodSync(target, 0o600);
  } catch (err) {
    try {
      console.error(`[berrycode] owner credential not persisted at ${target}: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      /* logging must never throw */
    }
  }
};

/**
 * 进程内的持有登记：`<dbPath>|<runId>` → 仍在持有它的 store 标识集合。重启意味着旧持有者已 `close()`，
 * 因此「有别的 store 仍持有」时不得认领——这正是 W101 F-01 的「外来 store」情形。
 */
const liveHolders = new Map<string, Set<string>>();

const holderKey = (dbPath: string, runId: string): string => `${dbPath}|${runId}`;

/**
 * 本进程**真正拥有过**的 (dbPath, runId, sessionId)：`createRun`/`claimLease`/`renewRunLease` 成功时登记。
 * 认领只承认这里出现过的会话——「重启」的前提是本进程此前确实持有过该 Run；一个由**别的会话**建立、只是恰好
 * 写在同一个 db 里的 Run（W102 F-12 的 `sess-other-proc`）永远不会被本进程认领。
 */
const ownedInThisProcess = new Set<string>();

const ownedKey = (dbPath: string, runId: string, sessionId: string): string => `${dbPath}|${runId}|${sessionId}`;

/** 登记「本进程拥有过该 Run」（由 `#markOwner` 调用）。 */
export const noteOwnership = (dbPath: string, runId: string, sessionId: string): void => {
  ownedInThisProcess.add(ownedKey(dbPath, runId, sessionId));
};

/** 本进程是否真的拥有过该 (Run, 会话)。 */
export const ownedHere = (dbPath: string, runId: string, sessionId: string): boolean => ownedInThisProcess.has(ownedKey(dbPath, runId, sessionId));

/** 登记本 store 持有该 Run。 */
export const registerHolder = (dbPath: string, holderId: string, runId: string): void => {
  liveHolders.set(holderKey(dbPath, runId), (liveHolders.get(holderKey(dbPath, runId)) ?? new Set<string>()).add(holderId));
};

/** 撤销本 store 对该 Run 的持有登记。 */
export const releaseHolder = (dbPath: string, holderId: string, runId: string): void => {
  const set = liveHolders.get(holderKey(dbPath, runId));
  if (!set) return;
  set.delete(holderId);
  if (set.size === 0) liveHolders.delete(holderKey(dbPath, runId));
};

/** 是否已有**其他** store 持有该 Run。 */
export const heldByAnother = (dbPath: string, holderId: string, runId: string): boolean =>
  [...(liveHolders.get(holderKey(dbPath, runId)) ?? [])].some((h) => h !== holderId);

/** 解析事件 payload；缺失返回 null、损坏返回 undefined（调用方据此判「无接管」/ 失败关闭）。 */
export const parseJsonOrNull = (raw: string | undefined): unknown => {
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/**
 * 「已记录所有权」：行内会话 + 最新 `recovery` 事件。该事件把所有权记给了别的 (session, pid) 时返回 null
 * （他人合法接管，W101 F-03/F-04）；解析失败同样返回 null（失败关闭）。
 */
export const recordedOwnerSessionId = (input: {
  readonly rowSessionId: string | null;
  readonly rowPid: number;
  readonly lastRecovery: unknown;
}): string | null => {
  const sid = input.rowSessionId;
  if (sid === null || sid.length === 0) return null;
  if (input.lastRecovery === null) return sid;
  if (typeof input.lastRecovery !== 'object') return null;
  const rec = input.lastRecovery as { readonly newOwnerSessionId?: unknown; readonly newOwnerPid?: unknown };
  return rec.newOwnerSessionId === sid && Number(rec.newOwnerPid) === input.rowPid ? null : sid;
};

/** 登记持有者并写凭据（由 `#markOwner` 调用）。 */
export const claimAndCredential = (input: {
  readonly dbPath: string;
  readonly holderId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly ownerPid: number;
  readonly leaseExpiresAt: number;
  readonly startEpoch: (pid: number) => number | null;
}): void => {
  registerHolder(input.dbPath, input.holderId, input.runId);
  noteOwnership(input.dbPath, input.runId, input.sessionId);
  // 凭据记录的是**该 Run 的 owner 进程**（不是写凭据的进程）：只有 owner 进程亲自重启时才能认回它。
  // 一个由别的进程 `createRun` 的 Run（W102 F-12 的 ownerPid=42001）因此永远不会被本进程认领。
  writeOwnerCredential(input.dbPath, {
    runId: input.runId,
    sessionId: input.sessionId,
    pid: input.ownerPid,
    processStartEpoch: input.startEpoch(input.ownerPid),
    leaseExpiresAt: input.leaseExpiresAt,
  });
};

/**
 * `open()` 时的认领判定（三条，缺一不可）：
 *  1. 凭据是本进程写下的（同一启动时刻）且未越过防篡改窗口；
 *  2. 同一进程里没有**其他** store 仍持有该 Run；
 *  3. 行内 owner 仍是凭据里的会话。
 * 返回认领所需的字段，或 null。
 */
export const adoptOnOpen = (input: {
  readonly dbPath: string;
  readonly holderId: string;
  readonly startEpoch: number | null;
  readonly now: number;
  readonly lookupRow: (runId: string) => RowSnapshot;
}): { readonly runId: string; readonly sessionId: string; readonly ownerPid: number; readonly leaseExpiresAt: number } | null => {
  const cred = readOwnerCredential(input.dbPath);
  const own =
    cred !== null &&
    cred.pid === process.pid &&
    input.startEpoch !== null &&
    cred.processStartEpoch === input.startEpoch &&
    cred.leaseExpiresAt >= input.now - MAX_LEASE_MS;
  const row = own ? input.lookupRow(cred.runId) : null;
  if (cred === null || row === null || !own) return null;
  if (heldByAnother(input.dbPath, input.holderId, cred.runId)) return null;
  if (row.sessionId !== cred.sessionId || !ownedHere(input.dbPath, cred.runId, cred.sessionId)) return null;
  return { runId: cred.runId, sessionId: cred.sessionId, ownerPid: row.ownerPid, leaseExpiresAt: cred.leaseExpiresAt };
};

/**
 * R14-B：`ownerSessionOf` 的便捷入口——把「行 + 最新 recovery payload」打包。
 */
export const recordedOwnerFrom = (input: {
  readonly row: RowSnapshot;
  readonly recoveryPayload: string | undefined;
}): string | null =>
  recordedOwnerSessionId({
    rowSessionId: input.row?.sessionId ?? null,
    rowPid: input.row?.ownerPid ?? Number.NaN,
    lastRecovery: parseJsonOrNull(input.recoveryPayload),
  });

/**
 * R14-B：`#recordedOwnerSessionId` 的完整入口（行快照 + 最新 recovery 由调用方查好后传入）。
 */
export const recordedOwnerOf = (input: {
  readonly row: RowSnapshot;
  readonly recoveryPayload: string | undefined;
}): string | null => recordedOwnerFrom({ row: input.row, recoveryPayload: input.recoveryPayload });


/**
 * R14-B：`#recordedOwnerSessionId` 与 `#adoptOwnCredential` 的完整实现——把「查行/查事件/判定/记账」一次做完。
 * store 只注入一个极薄的 SQL 执行器与内存能力回调，因此本文件承担全部复杂度，`sqlite-store.ts` 保持精简。
 */
export interface CredentialHost {
  readonly dbPath: string;
  readonly holderId: string;
  readonly startEpoch: number | null;
  readonly now: () => number;
  readonly rowOf: (runId: string) => { readonly sessionId: string | null; readonly ownerPid: number } | null;
  readonly recoveryPayloadOf: (runId: string) => string | undefined;
  readonly markOwner: (runId: string, sessionId: string, ownerPid: number, leaseExpiresAt: number) => void;
  readonly markOwning: () => void;
}

/** 「已记录所有权」：他人合法接管后返回 null（W101 F-03/F-04）。 */
export const recordedOwnerOfHost = (host: CredentialHost, runId: string): string | null =>
  recordedOwnerFrom({ row: host.rowOf(runId), recoveryPayload: host.recoveryPayloadOf(runId) });

/** `open()` 认领：命中则回填内存能力。 */
export const adoptCredentialOnHost = (host: CredentialHost): void => {
  const a = adoptOnOpen({
    dbPath: host.dbPath,
    holderId: host.holderId,
    startEpoch: host.startEpoch,
    now: host.now(),
    lookupRow: (id) => host.rowOf(id),
  });
  if (a === null) return;
  host.markOwner(a.runId, a.sessionId, a.ownerPid, a.leaseExpiresAt);
  host.markOwning();
};

/**
 * R14-B：`ownerSessionOf` 的完整回退（含查询）。store 只提供「查行」与「查最新 recovery payload」两个惰性取值。
 */
export const ownerSessionFrom = (input: {
  readonly rowOf: () => { readonly sessionId: string | null; readonly ownerPid: number } | null;
  readonly recoveryPayloadOf: () => string | undefined;
}): string | null => recordedOwnerFrom({ row: input.rowOf(), recoveryPayload: input.recoveryPayloadOf() });

/** R14-B：`CredentialHost` 的构造（store 只传原始查询与回调）。 */
export const makeCredentialHost = (input: {
  readonly dbPath: string;
  readonly holderId: string;
  readonly startEpoch: number | null;
  readonly now: () => number;
  readonly rowOf: (runId: string) => { readonly sessionId: string | null; readonly ownerPid: number } | null;
  readonly recoveryPayloadOf: (runId: string) => string | undefined;
  readonly markOwner: (runId: string, sessionId: string, ownerPid: number, leaseExpiresAt: number) => void;
  readonly markOwning: () => void;
}): CredentialHost => input;

/** R14-B：Run 行快照（store 注入执行器）。 */
export const rowSnapshotOf = (db: { prepare: (sql: string) => { get: (...args: string[]) => unknown } }, runId: string): RowSnapshot => {
  const r = db.prepare('SELECT owner_session_id,owner_pid FROM runs WHERE run_id=?').get(runId) as
    | { owner_session_id?: unknown; owner_pid?: unknown }
    | undefined;
  return r === undefined ? null : { sessionId: r.owner_session_id == null ? null : String(r.owner_session_id), ownerPid: Number(r.owner_pid) };
};

/** R14-B：该 Run 最新 `recovery` 事件的 payload（无则 undefined）。 */
export const recoveryPayloadOf = (db: { prepare: (sql: string) => { get: (...args: string[]) => unknown } }, runId: string): string | undefined => {
  const sql = "SELECT payload_json FROM events WHERE run_id=? AND kind='recovery' ORDER BY seq DESC LIMIT 1";
  const r = db.prepare(sql).get(runId) as { payload_json?: unknown } | undefined;
  return typeof r?.payload_json === 'string' ? r.payload_json : undefined;
};
