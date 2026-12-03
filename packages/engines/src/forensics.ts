/** 无损崩溃恢复、环形日志与凭据脱敏取证引擎（Layer 1，零 DSH 依赖）。契约权威见 docs/ARCHITECTURE.md §4.5 与 .agents/plans/engines/design.md §2。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  RECALL_PREWARM_MAX_BYTES,
  normalizePosixPath,
  truncateUtf8,
  type GitRecoveryPlan,
  type RecoveryBriefing,
  type RunState,
} from '@berrycode/core';
import { execHardenedGit, listDirtyPaths, toRepoRel } from './git-workspace.js';
import { sanitizeUntrustedText } from './context-prewarmer.js';
import { isPidAlive as probePidAlive, OID_RE } from './internal.js';

/** V2-R11: alias of the single-source cap in @berrycode/core (kept for existing importers). */
export const RECOVERY_BRIEFING_MAX_BYTES = RECALL_PREWARM_MAX_BYTES;
export const RING_LOG_HEAD_BYTES = 16 * 1024;
export const RING_LOG_TAIL_BYTES = 64 * 1024;
export const LOG_DIR_MAX_BYTES = 50 * 1024 * 1024;

export interface CrashRecoveryOptions {
  readonly repoRoot: string;
  readonly runId: string;
  readonly state: RunState;
  readonly activeUnitId: string | null;
  readonly managedPaths: readonly string[];
  readonly preRunWipPaths?: readonly string[];
  readonly pendingIntegrationTreeSha?: string | null;
  readonly logPath?: string;
  readonly lastEventsSummary?: readonly string[];
  readonly isPidAlive?: (pid: number) => boolean;
}

const RING_MARKER = Buffer.from('\n...[RING_TRUNCATED]...\n', 'utf8');
const STALE_LOCK_AGE_MS = 60_000;

const REDACT_RULES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]'],
  [/\b([A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`}]+)/gi, '$1[REDACTED]'],
];

/** 强制脱敏 PEM 私钥、API Key/Token、Bearer 凭据与 KEY/TOKEN/SECRET/PASSWORD 赋值。 */
export const redactSensitiveText = (text: string): string =>
  REDACT_RULES.reduce((s, [re, r]) => s.replace(re, r), text);

/** 环形落盘日志（超 16KB+64KB 保留首 16KB + 截断标记 + 尾 64KB），并按 mtime 淘汰超额 `.log`。 */
export function writeRingLog(logPath: string, content: string, logDirMaxBytes = LOG_DIR_MAX_BYTES): void {
  const absPath = path.resolve(logPath);
  const dir = path.dirname(absPath);
  const raw = Buffer.from(content, 'utf8');
  const out =
    raw.length > RING_LOG_HEAD_BYTES + RING_LOG_TAIL_BYTES
      ? Buffer.concat([raw.subarray(0, RING_LOG_HEAD_BYTES), RING_MARKER, raw.subarray(raw.length - RING_LOG_TAIL_BYTES)])
      : raw;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(absPath, out);

  const logs: { full: string; mtimeMs: number; size: number }[] = [];
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.log')) continue;
    try {
      const full = path.join(dir, e.name);
      const st = fs.statSync(full);
      total += st.size;
      logs.push({ full, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // ignore
    }
  }
  if (total <= logDirMaxBytes) return;
  logs.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.full < b.full ? -1 : 1));
  for (const item of logs) {
    if (total <= logDirMaxBytes) break;
    if (item.full === absPath) continue;
    try {
      fs.unlinkSync(item.full);
      total -= item.size;
    } catch {
      // ignore
    }
  }
}

/** 仅 seek 读取日志末尾 4KB（带 4KB 前视脱敏窗口防跨界泄漏）并经凭据脱敏返回，避免全量载入大日志。 */
export function readTailRedacted(logPath: string, tailBytes = 4096): string {
  if (tailBytes <= 0) return '';
  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, 'r');
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return '';
    const start = Math.max(0, size - tailBytes);
    const readStart = start > 0 ? Math.max(0, start - 4096) : 0;
    const buf = Buffer.allocUnsafe(size - readStart);
    let off = 0;
    for (let n = 0; off < buf.length && (n = fs.readSync(fd, buf, off, buf.length - off, readStart + off)) > 0; off += n) {
      // read loop
    }
    let skip = 0;
    if (readStart > 0) {
      while (skip < off && (buf[skip]! & 0xc0) === 0x80) skip += 1;
    }
    let text = buf.subarray(skip, off).toString('utf8');
    if (readStart > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    text = redactSensitiveText(text).replace(/^[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]');
    const out = Buffer.from(text, 'utf8');
    if (out.length <= tailBytes) return text;
    let cut = out.length - tailBytes;
    while (cut < out.length && (out[cut]! & 0xc0) === 0x80) cut += 1;
    const trimmed = out.subarray(cut).toString('utf8');
    const nl = out[cut - 1] === 0x0a ? -1 : trimmed.indexOf('\n');
    return nl >= 0 && nl < trimmed.length - 1 ? trimmed.slice(nl + 1) : trimmed;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const resolveGitDir = (repoRoot: string): string | null => {
  try {
    const dotGit = path.join(repoRoot, '.git');
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) return dotGit;
    const m = st.isFile() ? /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8')) : null;
    const t = m?.[1] ? path.resolve(repoRoot, m[1].trim()) : null;
    return t && fs.existsSync(t) ? t : null;
  } catch {
    return null;
  }
};

const hasSymlinkAncestor = (realRoot: string, rel: string): boolean => {
  const parts = rel.split('/');
  let cur = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    try {
      cur = path.join(cur, parts[i]!);
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
};

const parseLsTree = (out: string): [string, string][] =>
  out
    .split('\0')
    .filter(Boolean)
    .map((r) => {
      const t = r.indexOf('\t');
      return [t > 0 ? (r.slice(0, t).split(' ')[1] ?? '') : '', t > 0 ? r.slice(t + 1) : ''];
    });

/** 清理 `.git/*.lock`（及 `.git/refs/**.lock`）的三分契约：带 pid 且属主已死 → 立即清；无主（0 字节 / 无 pid）→ 仅 mtime 年龄 ≥ `STALE_LOCK_AGE_MS` 才清（绝不探 PID 0）；活 PID 与未过龄无主 → 保留。 */
export function clearStaleGitLocks(repoRoot: string, isPidAlive?: (pid: number) => boolean): readonly string[] {
  const realRoot = fs.existsSync(repoRoot) ? fs.realpathSync(path.resolve(repoRoot)) : path.resolve(repoRoot);
  const gitDir = resolveGitDir(realRoot);
  if (!gitDir) return [];
  const checkPid = isPidAlive ?? probePidAlive;
  const locks: string[] = [];
  const cleared: string[] = [];

  const scan = (dir: string, rec: boolean): void => {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isFile() && e.name.endsWith('.lock')) locks.push(f);
        else if (rec && e.isDirectory()) scan(f, true);
      }
    } catch {
      // ignore
    }
  };
  scan(gitDir, false);
  scan(path.join(gitDir, 'refs'), true);

  for (const full of locks) {
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile()) continue;
      const m =
        st.size > 0 && st.size <= 256
          ? /^\s*(?:\{\s*"pid"\s*:\s*(\d+)\s*\}|(?:pid\s*[:=]\s*)?(\d+))\s*$/i.exec(fs.readFileSync(full, 'utf8'))
          : null;
      const pid = Number(m?.[1] ?? m?.[2]);
      const ownerless = !(pid > 0);
      // 三分契约：① 带 pid 且属主已死 → 立即清；② 无主 → 仅 mtime 年龄 ≥ STALE_LOCK_AGE_MS 才清，且绝不探测 PID 0；③ 活 PID / 未过龄无主 → 保留。
      // Wave 97 起崩溃快照走 GIT_INDEX_FILE 临时索引、不写真实 index，按年龄清理与活 git 竞态的结构性风险已收窄；活跃进程的锁恒新于 60s。
      const stale = ownerless ? Date.now() - st.mtimeMs >= STALE_LOCK_AGE_MS : !checkPid(pid);
      if (stale) {
        fs.rmSync(full, { force: true });
        cleared.push(normalizePosixPath(path.relative(realRoot, full)));
      }
    } catch {
      // ignore
    }
  }
  return cleared.sort();
}

function fitRecoveryBriefing(input: RecoveryBriefing): RecoveryBriefing {
  const bytesOf = (b: RecoveryBriefing): number => Buffer.byteLength(JSON.stringify(b), 'utf8');
  let { runId, activeUnitId, crashRef } = input;
  // R5：恢复简报进模型上下文——路径 / 事件摘要 / 日志尾里的宿主标记（仓内文件名可携带）先中和。
  const safe = (v: string): string => sanitizeUntrustedText(v);
  const restoredPaths = input.restoredPaths.map(safe);
  const preservedWipPaths = input.preservedWipPaths.map(safe);
  const lastEventsSummary = input.lastEventsSummary.map(safe);
  const tail = safe(input.redactedLogTail);
  const make = (redactedLogTail: string): RecoveryBriefing => ({
    ...input,
    runId,
    activeUnitId,
    crashRef,
    restoredPaths,
    preservedWipPaths,
    lastEventsSummary,
    redactedLogTail: safe(redactedLogTail),
  });
  const sanitized = make(tail);
  if (bytesOf(sanitized) <= RECOVERY_BRIEFING_MAX_BYTES) return sanitized;
  const trim = (val: string, set: (v: string) => void): void => {
    let lo = 0;
    let hi = Buffer.byteLength(val, 'utf8');
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      set(truncateUtf8(val, mid));
      if (bytesOf(make('')) <= RECOVERY_BRIEFING_MAX_BYTES) lo = mid;
      else hi = mid - 1;
    }
    set(truncateUtf8(val, lo));
  };
  while (bytesOf(make('')) > RECOVERY_BRIEFING_MAX_BYTES) {
    if (lastEventsSummary.length > 0) lastEventsSummary.shift();
    else if (preservedWipPaths.length > 0) preservedWipPaths.pop();
    else if (restoredPaths.length > 0) restoredPaths.pop();
    else break;
  }
  if (bytesOf(make('')) > RECOVERY_BRIEFING_MAX_BYTES && activeUnitId) {
    trim(activeUnitId, (v) => {
      activeUnitId = v;
    });
  }
  if (bytesOf(make('')) > RECOVERY_BRIEFING_MAX_BYTES && crashRef) {
    trim(crashRef, (v) => {
      crashRef = v;
    });
  }
  if (bytesOf(make('')) > RECOVERY_BRIEFING_MAX_BYTES && runId) {
    trim(runId, (v) => {
      runId = v;
    });
  }
  const sliceTail = (n: number): string => {
    const s = tail.length - n;
    const adjust = s > 0 && tail.charCodeAt(s) >= 0xdc00 && tail.charCodeAt(s) <= 0xdfff;
    return tail.slice(adjust ? s + 1 : s);
  };
  let lo = 0;
  let hi = tail.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bytesOf(make(sliceTail(mid))) <= RECOVERY_BRIEFING_MAX_BYTES) lo = mid;
    else hi = mid - 1;
  }
  return make(sliceTail(lo));
}

async function resolveRestoreTarget(realRoot: string, pendingIntegrationTreeSha?: string | null): Promise<string> {
  const pendingSha = pendingIntegrationTreeSha?.trim().toLowerCase() ?? null;
  if (!pendingSha || !OID_RE.test(pendingSha)) return 'HEAD';
  const logRes = await execHardenedGit(realRoot, ['log', '--all', '-n', '64', '--format=%H %T']);
  if (logRes.exitCode !== 0) return 'HEAD';
  const hit = logRes.stdout
    .split('\n')
    .map((l) => l.trim().split(' '))
    .find(([c, t]) => c && OID_RE.test(c) && t?.toLowerCase() === pendingSha);
  return hit?.[0] ?? 'HEAD';
}

async function captureCrashSnapshotRef(
  realRoot: string,
  gitDir: string,
  runId: string,
  headSha: string | null,
  stagePaths: readonly string[],
): Promise<{ readonly crashRef: string | null; readonly snapshotError: boolean }> {
  try {
    const indexPath = path.join(gitDir, 'index');
    const tmpIndex = path.join(gitDir, `.berry-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      if (fs.existsSync(indexPath)) fs.copyFileSync(indexPath, tmpIndex);
      const opts = { indexFile: tmpIndex };
      const addRes =
        stagePaths.length > 0
          ? await execHardenedGit(realRoot, ['--literal-pathspecs', 'add', '-A', '--sparse', '--', ...stagePaths], opts)
          : { exitCode: 0 };
      const treeSha = addRes.exitCode === 0 ? (await execHardenedGit(realRoot, ['write-tree'], opts)).stdout.trim() : '';
      if (!OID_RE.test(treeSha)) return { crashRef: null, snapshotError: false };
      const commitArgs = [
        '-c',
        'user.name=berrycode',
        '-c',
        'user.email=berrycode@local',
        'commit-tree',
        treeSha,
        ...(headSha ? ['-p', headSha] : []),
        '-m',
        `berrycode crash snapshot (${runId})`,
      ];
      const commitSha = (await execHardenedGit(realRoot, commitArgs, opts)).stdout.trim();
      // W99：同一毫秒内的并发 crash 快照必须落到不同 ref（Wave 97 的真实修复），且命名契约保持
      // `<runId>/<毫秒时间戳>`——纯数字时间戳是历史契约与用户可解析的锚点，碰撞退避挪到 `<毫秒>-<pid>`（后缀为持锁进程 PID）。
      const refBase = `refs/berrycode/crash/${runId.replace(/[^A-Za-z0-9._-]/g, '_')}/${Date.now()}`;
      for (const refName of [refBase, `${refBase}-${process.pid}`]) {
        if (!OID_RE.test(commitSha)) break;
        const upd = await execHardenedGit(realRoot, ['update-ref', refName, commitSha, '0'.repeat(commitSha.length)], opts);
        if (upd.exitCode === 0) return { crashRef: refName, snapshotError: false };
      }
      return { crashRef: null, snapshotError: false };
    } finally {
      // 临时索引的旁路锁（GIT_INDEX_FILE=<tmp> 会写 <tmp>.lock）必须一并清除，否则每轮崩溃快照都在 .git 里
      // 留下一个无主 *.lock，被后续 clearStaleGitLocks 按年龄回收成假的 clearedLocks 计数。
      fs.rmSync(tmpIndex, { force: true });
      fs.rmSync(`${tmpIndex}.lock`, { force: true });
    }
  } catch {
    return { crashRef: null, snapshotError: true };
  }
}

function removeTrackedBlobs(realRoot: string, targets: readonly [string, string][]): void {
  for (const [tp, p] of targets) {
    if (tp !== 'blob' || hasSymlinkAncestor(realRoot, p)) continue;
    try {
      const f = path.join(realRoot, p);
      if (!fs.lstatSync(f).isDirectory()) fs.rmSync(f, { force: true });
    } catch {
      // ignore
    }
  }
}

async function restoreManagedEntry(
  realRoot: string,
  rel: string,
  restoreTarget: string,
  headSha: string | null,
  isWip: (p: string) => boolean,
  preRunWipSet: ReadonlySet<string>,
  restored: string[],
  deleted: string[],
): Promise<void> {
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel) || isWip(rel)) return;
  const full = path.join(realRoot, rel);
  if (restoreTarget !== 'HEAD' || headSha !== null) {
    const ls = await execHardenedGit(realRoot, ['--literal-pathspecs', 'ls-tree', '-r', '--full-tree', '-z', restoreTarget, '--', rel]);
    const tracked = ls.exitCode === 0 ? parseLsTree(ls.stdout).filter(([, p]) => p === rel || p.startsWith(`${rel}/`)) : [];
    if (tracked.length > 0) {
      const targets = tracked.filter(([, p]) => !isWip(p));
      removeTrackedBlobs(realRoot, targets);
      const paths = targets.map(([, p]) => p);
      if (paths.length > 0) {
        const co = await execHardenedGit(realRoot, ['--literal-pathspecs', 'checkout', restoreTarget, '--', ...paths]);
        if (co.exitCode === 0) restored.push(...paths);
      }
      return;
    }
  }
  if (headSha) await execHardenedGit(realRoot, ['--literal-pathspecs', 'reset', 'HEAD', '--', rel]);
  if (hasSymlinkAncestor(realRoot, rel) || [...preRunWipSet].some((w) => w.startsWith(`${rel}/`))) return;
  try {
    fs.lstatSync(full);
    fs.rmSync(full, { recursive: true, force: true });
    deleted.push(rel);
  } catch {
    // ignore
  }
}

/** 无损崩溃恢复：清陈旧锁 -> 零损快照脏树 -> 校验待合入树哈希 -> 仅还原受管路径并保留 WIP -> 生成 ≤1536B 脱敏简报。 */
export async function recoverCrashNonDestructively(options: CrashRecoveryOptions): Promise<GitRecoveryPlan> {
  const realRoot = fs.realpathSync(path.resolve(options.repoRoot));
  const clearedLocks = clearStaleGitLocks(realRoot, options.isPidAlive);
  const gitDir = resolveGitDir(realRoot);
  const headRes = await execHardenedGit(realRoot, ['rev-parse', '--verify', 'HEAD']);
  const headSha = headRes.exitCode === 0 && OID_RE.test(headRes.stdout.trim()) ? headRes.stdout.trim() : null;
  const restoreTarget = await resolveRestoreTarget(realRoot, options.pendingIntegrationTreeSha);

  const dirtyEntries = await listDirtyPaths(realRoot);
  const activeDirty = dirtyEntries.filter((d) => d.status !== '!');
  const dirtyPaths = [...new Set(dirtyEntries.map((d) => toRepoRel(realRoot, d.path)).filter(Boolean))].sort();
  const stagePaths = [
    ...new Set(
      activeDirty
        .filter((d) => d.status !== 'R_ORIG' && d.status !== 'D.')
        .map((d) => toRepoRel(realRoot, d.path))
        .filter((p) => Boolean(p) && !hasSymlinkAncestor(realRoot, p)),
    ),
  ].sort();

  const snapRes =
    activeDirty.length > 0 && gitDir
      ? await captureCrashSnapshotRef(realRoot, gitDir, options.runId, headSha, stagePaths)
      : { crashRef: null, snapshotError: false };
  const { crashRef, snapshotError } = snapRes;

  // W97-F09：`preRunWipPaths` 缺省时，入场即脏的路径要区分来源——落在 managedPaths 内的脏是崩溃单元自己的半成品
  // （必须恢复/回滚），其余才是人类 WIP（绝不删改）。故缺省 WIP = 脏路径 − managedPaths。
  const managedRel = new Set(options.managedPaths.map((p) => toRepoRel(realRoot, p)).filter(Boolean));
  const defaultWip = dirtyPaths.filter((p) => !managedRel.has(p) && ![...managedRel].some((m) => p.startsWith(`${m}/`)));
  const preRunWipSet = new Set((options.preRunWipPaths ?? defaultWip).map((p) => toRepoRel(realRoot, p)).filter(Boolean));
  const restored: string[] = [];
  const deleted: string[] = [];
  const isWip = (p: string): boolean => preRunWipSet.has(p) || [...preRunWipSet].some((w) => p.startsWith(`${w}/`));
  const lockHeld = Boolean(gitDir && fs.existsSync(path.join(gitDir, 'index.lock')));
  const snapshotOk = (activeDirty.length === 0 || !gitDir || crashRef !== null) && !lockHeld;

  if (snapshotOk) {
    for (const rel of new Set(options.managedPaths.map((p) => toRepoRel(realRoot, p)))) {
      await restoreManagedEntry(realRoot, rel, restoreTarget, headSha, isWip, preRunWipSet, restored, deleted);
    }
  }

  const restoredPaths = [...new Set(restored)].sort();
  const restoredSet = new Set(restoredPaths);
  const deletedSet = new Set(deleted);
  const preservedWipPaths = [
    ...new Set([...preRunWipSet, ...dirtyPaths.filter((p) => !restoredSet.has(p) && !deletedSet.has(p))]),
  ].sort();
  const degraded = lockHeld || snapshotError || (activeDirty.length > 0 && Boolean(gitDir) && crashRef === null);
  const briefing = fitRecoveryBriefing({
    runId: options.runId,
    state: options.state,
    activeUnitId: options.activeUnitId,
    crashRef,
    restoredPaths,
    preservedWipPaths,
    lastEventsSummary: (options.lastEventsSummary ?? []).map(redactSensitiveText),
    redactedLogTail: options.logPath ? readTailRedacted(options.logPath) : '',
  });
  return {
    runId: options.runId,
    crashRef,
    clearedLocks,
    restoredPaths,
    preservedWipPaths,
    briefing,
    ...(degraded ? { degraded: true } : {}),
    ...(deleted.length > 0 ? { deletedPaths: deleted.sort() } : {}),
  };
}
