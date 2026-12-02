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
