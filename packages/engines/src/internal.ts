/** @berrycode/engines 包内私有共享原语：仅供仓内模块互相引用，不经 index.ts 再导出，避免扩张公共 API。 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';


/** 属主 PID 存活探测（EPERM 视为存活；非整数/越界 PID 视为已死）。 */
export const isPidAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * R5 进程身份：pid 对应进程的启动时刻（epoch ms）。Linux 读 `/proc/<pid>/stat` 第 22 字段（clock ticks，按 100 Hz）+ `/proc/stat btime`；
 * 其他平台 `LC_ALL=C ps -o lstart= -p <pid>`（C locale 固定格式，本地时区）。进程不存在 / 不可得 / 超时 → null（调用方回退到 pid-only）。
 * 仅用于「pid 号被复用」判定：owner 进程的启动时刻不可能晚于它记录所有权的时刻。
 */
export const processStartEpoch = (pid: number): number | null => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const startTicks = Number(fields[19]); // state=field 3 → index 0; starttime=field 22 → index 19
      const btime = /\bbtime (\d+)/.exec(readFileSync('/proc/stat', 'utf8'));
      if (!Number.isFinite(startTicks) || !btime) return null;
      return Number(btime[1]) * 1_000 + startTicks * 10;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    }).trim();
    const m = /^\w{3} +([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(out);
    if (!m) return null;
    const month = MONTHS.indexOf(m[1]!);
    if (month < 0) return null;
    const asUtc = Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
    // `ps` prints local time: UTC = local + getTimezoneOffset() (minutes UTC − local) at that instant.
    return asUtc + new Date(asUtc).getTimezoneOffset() * 60_000;
  } catch {
    return null;
  }
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 有界缓存写入：容量达上限先淘汰最旧键，再落新值并返回它（统一各处「插入 + 淘汰」样板）。 */
export const boundedSet = <K, V>(cache: Map<K, V>, key: K, value: V, max: number): V => {
  if (cache.size >= max) {
    cache.delete(cache.keys().next().value as K);
  }
  cache.set(key, value);
  return value;
};

/** Git 全量对象 ID（SHA-1 40 位 / SHA-256 64 位）唯一判定源。 */
export const OID_RE = /^[0-9a-f]{40,64}$/i;
