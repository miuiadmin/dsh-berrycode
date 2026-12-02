/** @berrycode/engines 包内私有共享原语：仅供仓内模块互相引用，不经 index.ts 再导出，避免扩张公共 API。 */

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
