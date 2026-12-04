/** @berrycode/engines R5 租约时钟 / owner 进程身份纯判定（Layer 1，零 I/O 之外的依赖）；被 sqlite-store.ts 复用。 */

/** 单个租约最长有效期（= 默认续租窗口 30 分钟）；`lease_expires_at` 超过 `now + MAX_LEASE_MS` 视为时钟回拨 / 行被篡改 → 按过期处理。 */
export const MAX_LEASE_MS = 1_800_000;
/** owner 进程启动时刻允许晚于「所有权记录时刻」的容差（`ps lstart` 秒级分辨率 + 小幅 NTP 校正）。 */
export const OWNER_START_SKEW_MS = 60_000;
/** 守护时钟判定异常的容差：墙钟与单调时钟的差值超过它才算回拨 / 跳变。 */
export const CLOCK_SKEW_TOLERANCE_MS = 2_000;

export interface GuardedClock {
  readonly now: () => number;
  /** 最近一次检测到的墙钟异常（`regress` / `jump`），无异常为 null。 */
  readonly anomaly: () => string | null;
}

/**
 * R5 守护时钟：以单调时钟为节拍，墙钟只在「与单调推进一致（±容差）」时被采纳。
 * 墙钟回拨（租约被拉长）→ 只按单调推进前进；墙钟前跳（所有租约瞬间过期 → 批量接管）→ 同样只按单调推进前进。
 * 仅用于未注入 `now` 的生产打开；测试注入的时钟是权威。
 */
export function createGuardedClock(wall: () => number = () => Date.now(), mono: () => number = () => performance.now()): GuardedClock {
  let lastWall: number | null = null;
  let lastMono = 0;
  let lastAnomaly: string | null = null;
  const now = (): number => {
    const w = wall();
    const m = mono();
    if (lastWall === null) {
      lastWall = w;
      lastMono = m;
      return w;
    }
    const monoDelta = Math.max(0, m - lastMono);
    const backwards = w < lastWall - CLOCK_SKEW_TOLERANCE_MS && monoDelta > 0;
    const forwards = w > lastWall + monoDelta + CLOCK_SKEW_TOLERANCE_MS;
    if (backwards || forwards) {
      const kind = backwards ? 'backwards' : 'forwards';
      lastAnomaly = `${backwards ? 'regress' : 'jump'}: wall clock moved ${kind} ${Math.abs(w - lastWall)}ms while the monotonic clock advanced ${Math.round(monoDelta)}ms`;
      lastWall = lastWall + monoDelta;
      lastMono = m;
      return lastWall;
    }
    lastWall = w;
    lastMono = m;
    return w;
  };
  return { now, anomaly: () => lastAnomaly };
}

/** R5：租约有效 = 未过期 且 不超过 `now + MAX_LEASE_MS`（更远的到期时刻只能来自时钟回拨或行被改写）。 */
export const leaseValid = (leaseExpiresAt: number, now: number): boolean =>
  leaseExpiresAt > now && leaseExpiresAt <= now + MAX_LEASE_MS;

/**
 * R5 owner 存活：pid 存活，且（启用身份判定时）该 pid 对应进程的启动时刻不晚于所有权记录时刻 + 容差。
 * owner 进程不可能在它记录所有权之后才启动，因此「pid 号被无关进程复用」会被判为已死，不再阻塞接管；
 * 启动时刻不可得（无 /proc、ps 不可用）或未启用身份判定时回退到 pid-only。
 */
export function isOwnerProcessAlive(input: {
  readonly pid: number;
  readonly pidAlive: (pid: number) => boolean;
  readonly identityEnabled: boolean;
  readonly processStartEpoch: (pid: number) => number | null;
  /** 所有权记录时刻（recovery 事件 created_at 或 started_at）；不可得传 null → pid-only。 */
  readonly ownershipRecordedAt: number | null;
}): boolean {
  if (!input.pidAlive(input.pid)) return false;
  if (!input.identityEnabled || input.ownershipRecordedAt === null) return true;
  const started = input.processStartEpoch(input.pid);
  if (started === null) return true;
  return started <= input.ownershipRecordedAt + OWNER_START_SKEW_MS;
}

/**
 * R14-A：Run 级写入的续约语句。按 `(owner_session_id, owner_pid)` 校验所有权，并要求 `lease_expires_at>=?`（防篡改窗口
 * 下界，即 `now - MAX_LEASE_MS`）：更早到期的行仍被拒绝，过期租约不会因偶发写入被静默复活（W101 F-01）。
 */
export const RENEW_LEASE_SQL =
  'UPDATE runs SET lease_expires_at=?,updated_at=? WHERE run_id=? AND owner_session_id=? AND owner_pid=? AND lease_expires_at>=?';

/** R14-A2：显式心跳。所有者主动续租，因此不设窗口下界——这正是取代「过期即自锁」的路径。 */
const HEARTBEAT_SQL = 'UPDATE runs SET lease_expires_at=?,updated_at=? WHERE run_id=? AND owner_session_id=? AND owner_pid=?';

/** R14-A2：`leaseMs` 夹到 `[1, MAX_LEASE_MS]`；非有限值回退到 `MAX_LEASE_MS`。 */
export const clampLeaseMs = (leaseMs: number): number =>
  Math.min(MAX_LEASE_MS, Math.max(1, Math.trunc(Number.isFinite(leaseMs) ? leaseMs : MAX_LEASE_MS)));

/**
 * R14-A2：执行一次心跳，返回是否续租成功。`holder` 是本 store 对该 Run 的内存能力（必须是调用方会话），否则不写库。
 * UPDATE 同时校验行内的 `(owner_session_id, owner_pid)`，所以「能力丢了 / 行已易主」都会失败关闭。
 */
export const heartbeat = (
  db: LeaseDb,
  holder: boolean,
  input: { readonly runId: string; readonly sessionId: string; readonly pid: number; readonly at: number; readonly ms: number },
): boolean =>
  holder && Number(db.prepare(HEARTBEAT_SQL).run(input.at + input.ms, input.at, input.runId, input.sessionId, input.pid).changes) > 0;

/** R14-A2：心跳载荷构造器（`at` 每次取当前时刻；`leaseMs` 夹到 `[1, MAX_LEASE_MS]`）。 */
/** R14-A2 / R14-A：一次续租的参数（`ms` 已夹好，`at` 为执行时刻）。 */
export interface LeaseBeat {
  readonly runId: string;
  readonly sessionId: string;
  readonly pid: number;
  readonly at: number;
  readonly ms: number;
}

export const heartbeatPayload =
  (runId: string, sessionId: string, pid: number, leaseMs: number) =>
  (at: number): LeaseBeat => ({
    runId,
    sessionId,
    pid,
    at,
    ms: clampLeaseMs(leaseMs),
  });

/**
 * R14-A：Idle 所有者写入的续约（`#touchLease` 的唯一语义变化点）。谓词是「所有者身份 + 未越过防篡改窗口下界
 * `now - MAX_LEASE_MS`」，而不是「租约尚未过期」：后者会在长步骤超出租约后把所有者自己也永久锁死。
 * 刻意不用 `<= now + MAX_LEASE_MS`：新租约恒早于该上界，谓词会恒真并静默复活过期租约（W101 F-01）。
 */
export const renewLeaseRow = (
  db: LeaseDb,
  runId: string,
  ownerSessionId: string,
  ownerPid: number,
  now: number,
): number => Number(db.prepare(RENEW_LEASE_SQL).run(now + MAX_LEASE_MS, now, runId, ownerSessionId, ownerPid, now - MAX_LEASE_MS).changes);


/** R14：本模块只需要 `prepare/run` 的最小子集（`node:sqlite` 的 `DatabaseSync` 直接满足）。 */
interface LeaseDb {
  prepare: (sql: string) => { run: (...args: (string | number)[]) => { changes: number | bigint } };
}

/** R14：进程内仍持有各 Run 的会话集合（跨 store 共享）。 */
const liveOwners = new Map<string, Set<string>>();

/** 登记一个仍持有该 Run 的会话（`#markOwner`）。 */
export const addLiveOwner = (runId: string, sessionId: string): void =>
  void liveOwners.set(runId, (liveOwners.get(runId) ?? new Set<string>()).add(sessionId));

/** 撤销会话对该 Run 的本地持有（`#clearOwner`）。 */
export const removeLiveOwner = (runId: string, sessionId: string): void =>
  void (liveOwners.get(runId)?.delete(sessionId), (liveOwners.get(runId)?.size ?? 0) === 0 && liveOwners.delete(runId));

/** 该 Run 是否仍被进程内某个会话持有。 */
export const isLiveOwner = (runId: string, sessionId: string): boolean => liveOwners.get(runId)?.has(sessionId) ?? false;
