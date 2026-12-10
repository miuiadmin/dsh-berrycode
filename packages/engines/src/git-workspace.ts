/**
 * O(dirty) 全非只读工具对账与加固 Git 控制面引擎（Layer 1，零 DSH 依赖）。
 * 契约权威见 docs/ARCHITECTURE.md §3.3 / §4.2 与 .agents/plans/engines/design.md §2。
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  evaluateWrite,
  type GitControlPlaneCheck,
  type GitRecoveryPlan,
  type PostDispatchReconcileInput,
  type PostDispatchReconcileResult,
  type PreDispatchSnapshot,
  type WorkspaceGitPort,
} from '@berrycode/core';
import { recoverCrashNonDestructively } from './forensics.js';
import {
  DEFAULT_MAX_MIRROR_BYTES,
  execHardenedGit,
  GitStatusUnavailableError,
  inspectGitHead,
  markerBaseline,
  MAX_IGNORED_WALK_BYTES,
  MAX_SECURITY_IGNORED_FILES,
  MAX_STORED_MIRRORS,
  realAbs,
  resolveSafePath,
  scheduleHeadBlobSeed,
  SECURITY_IGNORED_RE,
  sha256,
  toRepoRel,
  type DirtyPathEntry,
} from './git-exec.js';
import {
  ABSENT,
  inspectCommittedOffenders,
  inspectHeadDisplacement,
  rollbackUnauthorizedPaths,
  type FileSnap,
  type RollbackResult,
  type PendingGitUndoRecord,
  type SnapshotMirror,
} from './git-rollback.js';
import { listDirtyInternal, verifyGitControlPlane, type DirtyListDetails } from './git-status.js';
import {
  DEFAULT_HEAVY_WALK_MAX_ENTRIES,
  DEFAULT_HEAVY_WALK_MAX_MS,
  diffHeavyWalks,
  walkHeavyDirs,
  type HeavyWalkBudget,
  type HeavyWalkResult,
} from './heavy-dir-walk.js';
import { boundedSet, isPidAlive } from './internal.js';
import {
  describeEscapingSymlinks,
  isHardlinkOutsideInodes,
  listTrackedInodes,
  safeRealpathBounded,
  scanEscapingSymlinks,
  type EscapingSymlinkScan,
} from './symlink-escape.js';

export {
  execHardenedGit,
  gitPathKey,
  GitStatusUnavailableError,
  inspectGitHead,
  realInside,
  realpathOf,
  resolveSafePath,
  sanitizeChildEnv,
  toPosixPath,
  toRepoRel,
  unbornStagedDiff,
  type DirtyPathEntry,
  type ExecGitOptions,
  type ExecGitResult,
  type SafePathResolution,
} from './git-exec.js';
export {
  assertHonestStatusListing,
  assertIndexReadable,
  listDirtyPaths,
  listModeOnlyPaths,
  parsePorcelainV2Records,
  verifyGitControlPlane,
} from './git-status.js';
export {
  applyGuardedGitUndo,
  inspectCommittedOffenders,
  inspectHeadDisplacement,
  PENDING_GIT_HEAD_RESTORE_ACTION,
  PENDING_GIT_UNDO_ACTION,
  PENDING_GIT_UNDO_EVENT,
  PENDING_GIT_UNDO_RESOLVED_ACTION,
  type GitUndoOutcome,
  type PendingGitUndoRecord,
} from './git-rollback.js';

export interface GitWorkspaceOptions {
  readonly dshHome?: string;
  readonly homeDir?: string;
  readonly maxMirrorBytes?: number;
  /** W100：跨进程分发锁争用时允许的有界排队时长（ms，默认 15s；0 = 单次尝试即失败关闭）。 */
  readonly dispatchLockMaxWaitMs?: number;
  /** W100：持有者心跳超过该时长未更新即判定为疑似挂死并可回收（ms，默认 5s）。 */
  readonly dispatchLockStaleMs?: number;
  /** Heavy ignored-dir stat walk budget (entries / ms); exceeding it fails reconcile closed. */
  readonly heavyWalkMaxEntries?: number;
  readonly heavyWalkMaxMs?: number;
}

/** Vitest's run-order cache is rewritten by every test run and only affects ordering, not results. */
const VOLATILE_HEAVY_RE = /(?:^|\/)node_modules\/\.vite\/vitest\/[^/]+\/results\.json$/;

interface DispatchLockOwner {
  readonly pid: number;
  readonly at: number;
  readonly host: string;
}

// 跨进程闸：磁盘锁按 gitDir 唯一，进程级 in-flight 表按锁路径共享（globalThis 以跨 bundle 副本共享），同进程多派发可重入。
const DISPATCH_LOCKS = ((
  globalThis as { __berrycodeDispatchLocks?: Map<string, Set<string>> }
).__berrycodeDispatchLocks ??= new Map<string, Set<string>>());

/** W100：锁持有者机器标识（跨机共享检出不可靠，跨机绝不回收）+ 排队/挂死判定的默认预算。 */
const HOST_ID = createHash('sha256').update(`${os.hostname()}\0${os.userInfo().username}`).digest('hex').slice(0, 16);
const DEFAULT_DISPATCH_LOCK_MAX_WAIT_MS = 15_000;
const DEFAULT_DISPATCH_LOCK_STALE_MS = 5_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((res) => {
    setTimeout(res, ms).unref?.();
  });

const readDispatchLockOwner = (lockPath: string): DispatchLockOwner | null => {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown; at?: unknown; host?: unknown };
    const pid = Number(raw?.pid);
    const at = Number(raw?.at);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    return {
      pid,
      at: Number.isFinite(at) && at > 0 ? at : 0,
      host: typeof raw.host === 'string' ? raw.host : '',
    };
  } catch {
    return null;
  }
};

const readDispatchLockPid = (lockPath: string): number | null => readDispatchLockOwner(lockPath)?.pid ?? null;

/** R4-G3：子模块配置是控制面的一部分，任何租约都不得改写（改 path/url 可把后续写入重定向到锁定路径或仓外）。 */
const isSubmoduleConfig = (rel: string): boolean => rel === '.gitmodules' || rel.endsWith('/.gitmodules');
const SUBMODULE_CONFIG_DETAIL = (rel: string): string =>
  `R2_NESTED_SUBMODULE(${rel}): submodule configuration is control plane and cannot be rewritten inside a dispatch`;

/** R4-G3 linked-worktree 管理目录指纹的遍历预算（条目数 / 深度 / 单文件字节）。 */
const WORKTREE_ADMIN_MAX_ENTRIES = 256;
const WORKTREE_ADMIN_MAX_DEPTH = 4;
const WORKTREE_ADMIN_MAX_FILE_BYTES = 64 * 1024;
/**
 * linked worktree 自己的索引、引用日志与子模块仓在正常使用中都会变（W76-1：子模块 reset 写 `worktrees/<wt>/modules/**`），不计入指纹；
 * `gitdir` 由 `git worktree move` 改写——控制面摘要对 move 中立（Demo #64 契约），指纹同样只记其存在不记其内容。
 */
const WORKTREE_ADMIN_SKIP_DIRS = new Set(['modules', 'logs', 'refs']);
const WORKTREE_ADMIN_SKIP_FILES = new Set(['index', 'gitdir']);

export interface WorktreeAdminFingerprint {
  /** 目录不存在记为 `absent`；遍历超预算为 null（`incomplete` 说明原因），调用方失败关闭。 */
  readonly fingerprint: string | null;
  readonly incomplete: string;
}

/**
 * R4-G3：`<commonDir>/worktrees/**` 的结构 + 小文件内容指纹（相对路径 + sha256）。
 * `git worktree add`（新目录）与对 `.git/worktrees/<wt>/{HEAD,commondir,…}` 的编辑都会改变它。
 */
export function fingerprintWorktreeAdmin(commonDir: string): WorktreeAdminFingerprint {
  const root = path.join(commonDir, 'worktrees');
  if (!fs.existsSync(root)) return { fingerprint: 'absent', incomplete: '' };
  let entries = 0;
  let incomplete = '';
  const files: string[] = [];
  const walk = (dir: string, rel: string, depth: number): boolean => {
    if (depth > WORKTREE_ADMIN_MAX_DEPTH) {
      incomplete = `depth > ${WORKTREE_ADMIN_MAX_DEPTH} at ${rel}`;
      return false;
    }
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      incomplete = `readdir ${rel} failed: ${(err as Error).message}`;
      return false;
    }
    for (const ent of ents) {
      entries += 1;
      if (entries > WORKTREE_ADMIN_MAX_ENTRIES) {
        incomplete = `entries > ${WORKTREE_ADMIN_MAX_ENTRIES} at ${rel}`;
        return false;
      }
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (WORKTREE_ADMIN_SKIP_DIRS.has(ent.name)) continue;
        if (!walk(full, childRel, depth + 1)) return false;
        continue;
      }
      try {
        const skipped = WORKTREE_ADMIN_SKIP_FILES.has(ent.name) || fs.lstatSync(full).size > WORKTREE_ADMIN_MAX_FILE_BYTES;
        files.push(skipped ? `${childRel}\0<skipped>` : `${childRel}\0${sha256(fs.readFileSync(full))}`);
      } catch (err) {
        incomplete = `read ${childRel} failed: ${(err as Error).message}`;
        return false;
      }
    }
    return true;
  };
  const complete = walk(root, '', 0);
  return complete ? { fingerprint: sha256(files.sort().join('\n')), incomplete: '' } : { fingerprint: null, incomplete };
}

/**
 * R7：`<commonDir>/modules` 下的子模块管理目录名（一级）。目录不存在 = 空集；不可读 = undefined（失败关闭：
 * 派发后新增的目录不清理，留给人工）。
 */
function listSubmoduleAdmin(commonDir: string): ReadonlySet<string> | undefined {
  const root = path.join(commonDir, 'modules');
  if (!fs.existsSync(root)) return new Set();
  try {
    return new Set(fs.readdirSync(root).filter((n) => !n.startsWith('.') && !n.includes('/') && !n.includes('\\')));
  } catch {
    return undefined;
  }
}

/** R7：mirror 的 `submoduleAdmin` 字段（exactOptionalPropertyTypes：不可读时不带键，读取方按 undefined 失败关闭）。 */
function submoduleAdminField(realRoot: string, headInfo: ReturnType<typeof inspectGitHead>): Pick<SnapshotMirror, 'submoduleAdmin'> {
  const names = listSubmoduleAdmin(headInfo.ok ? headInfo.commonDir : path.join(realRoot, '.git'));
  return names === undefined ? {} : { submoduleAdmin: names };
}

const SUBMODULE_NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * R8：本地配置中的 `submodule.<name>.url`（name → url，经 `git config --local` 读取，名字含 `.` / 引号的 exotic 子节不处理）。
 * 无匹配 = 空集；git 失败 = undefined（失败关闭：派发后不恢复、不清理，留给人工）。
 */
async function readSubmoduleUrls(repoRoot: string): Promise<ReadonlyMap<string, string> | undefined> {
  const r = await execHardenedGit(repoRoot, ['config', '--local', '--null', '--get-regexp', '^submodule\\..*\\.url$']);
  if (r.exitCode !== 0 && r.exitCode !== 1) return undefined;
  const urls = new Map<string, string>();
  for (const entry of r.stdout.split('\0')) {
    const nl = entry.indexOf('\n');
    if (nl <= 0) continue;
    const key = entry.slice(0, nl);
    const m = /^submodule\.([A-Za-z0-9_-]+)\.url$/.exec(key);
    if (m) urls.set(m[1]!, entry.slice(nl + 1));
  }
  return urls;
}

/** R8：mirror 的 `submoduleUrls` 字段（不可读时不带键；本地 config 无 submodule/include 段时跳过子进程）。 */
async function submoduleUrlsField(realRoot: string, commonDir?: string): Promise<Pick<SnapshotMirror, 'submoduleUrls'>> {
  if (commonDir) {
    try {
      const cfg = fs.readFileSync(path.join(commonDir, 'config'), 'utf8');
      if (!/\[(?:submodule|include)/i.test(cfg)) return { submoduleUrls: new Map() };
    } catch {
      // Fall back to `git config` when the local config file cannot be read directly.
    }
  }
  const urls = await readSubmoduleUrls(realRoot);
  return urls === undefined ? {} : { submoduleUrls: urls };
}

/** R7/R8 共用闸门：`.gitmodules` 类路径确在越权集，且没有一条回滚失败 / 被冲突现场保留。 */
const submoduleConfigRolledBack = (unauthorized: ReadonlySet<string>, rb: RollbackResult): boolean =>
  [...unauthorized].some((rel) => isSubmoduleConfig(rel)) && [...rb.failed, ...rb.preserved].every((rel) => !isSubmoduleConfig(rel));

const hardlinkDetail = (rel: string, nlink: number, incomplete: boolean): string =>
  `R4_HARDLINK_ALIAS(${rel} -> ${incomplete ? 'tracked inode scan incomplete, fail-closed' : 'inode outside base tree'}, nlink=${nlink})`;

/** 只报不修的 TAMPERED 结果（mirror 不可得 / 仓处于冲突现场）。 */
const tamperedOnly = (detail: string): PostDispatchReconcileResult => ({
  ok: false,
  changedPaths: [],
  rolledBackPaths: [],
  controlPlaneTampered: true,
  violationCode: 'CONTROL_PLANE_TAMPERED',
  detail,
});

function snapContentChanged(pre: FileSnap, cur: FileSnap, checkInode: boolean): boolean {
  if (pre.existed !== cur.existed || pre.linkTarget !== cur.linkTarget || pre.sha256 !== cur.sha256) return true;
  if (checkInode && (pre.dev !== cur.dev || pre.ino !== cur.ino)) return true;
  if (pre.isFile && cur.isFile && (pre.mode & 0o7777) !== (cur.mode & 0o7777)) return true;
  if (pre.skippedTooLarge && (pre.size !== cur.size || pre.mtimeMs !== cur.mtimeMs || pre.ctimeMs !== cur.ctimeMs)) return true;
  return false;
}

export class GitWorkspaceEngine implements WorkspaceGitPort {
  private readonly homeDir: string;
  private readonly dshHome: string;
  private readonly maxMirrorBytes: number;
  private readonly dispatchLockMaxWaitMs: number;
  private readonly dispatchLockStaleMs: number;
  private readonly fileCache = new Map<string, FileSnap>();
  private readonly mirrors = new Map<string, SnapshotMirror>();
  private readonly dispatchLocks = new Map<string, string>();
  private readonly heavyWalks = new Map<string, HeavyWalkResult>();
  private readonly heavyBudget: HeavyWalkBudget;

  constructor(options: GitWorkspaceOptions = {}) {
    this.homeDir = options.homeDir ?? process.env.HOME ?? '/';
    this.dshHome = options.dshHome ?? process.env.DSH_HOME ?? path.join(this.homeDir, '.dsh');
    this.maxMirrorBytes = options.maxMirrorBytes ?? DEFAULT_MAX_MIRROR_BYTES;
    this.dispatchLockMaxWaitMs = Math.max(0, options.dispatchLockMaxWaitMs ?? DEFAULT_DISPATCH_LOCK_MAX_WAIT_MS);
    this.dispatchLockStaleMs = Math.max(1_000, options.dispatchLockStaleMs ?? DEFAULT_DISPATCH_LOCK_STALE_MS);
    this.heavyBudget = {
      maxEntries: options.heavyWalkMaxEntries ?? DEFAULT_HEAVY_WALK_MAX_ENTRIES,
      maxMs: options.heavyWalkMaxMs ?? DEFAULT_HEAVY_WALK_MAX_MS,
    };
  }

  verifyGitControlPlane(repoRoot: string): Promise<GitControlPlaneCheck> {
    return verifyGitControlPlane(repoRoot);
  }

  /**
   * F7：派发把 HEAD 移到了派发前 HEAD 的直接子提交且新树仍含锁定 / 禁区改动 → 可撤销记录（宿主在对账判 TAMPERED 后写入
   * `pending_git_undo` 事件；由 `applyPendingGitUndo` 在人工 reanchor 后调用 `applyGuardedGitUndo`）。其它情况 null。
   */
  async pendingGitUndoFor(
    repoRoot: string,
    mirrorId: string,
    lockedPaths: readonly string[],
    forbiddenGlobs: readonly string[],
  ): Promise<PendingGitUndoRecord | null> {
    const realRoot = realAbs(repoRoot);
    const mirror = this.mirrors.get(mirrorId);
    if (!mirror?.headOid) return null;
    const cur = inspectGitHead(realRoot);
    if (!cur.ok || !cur.headOid) return null;
    return inspectCommittedOffenders(realRoot, mirror.headOid, cur.headOid, {
      lockedPaths,
      forbiddenGlobs,
      dshHome: this.dshHome,
      homeDir: this.homeDir,
    });
  }

  /**
   * R7：派发把 HEAD 移到了非直接子提交（F7 `pendingGitUndoFor` 返回 null 时由宿主调用）→ 只报不修的检查点，
   * 宿主写 `pending_git_head_restore` 事件供 `berrycode status` 展示；HEAD 永不自动搬回。
   */
  async pendingGitHeadRestoreFor(repoRoot: string, mirrorId: string): Promise<PendingGitUndoRecord | null> {
    const realRoot = realAbs(repoRoot);
    const mirror = this.mirrors.get(mirrorId);
    if (!mirror?.headOid) return null;
    const cur = inspectGitHead(realRoot);
    if (!cur.ok || !cur.headOid) return null;
    return inspectHeadDisplacement(realRoot, mirror.headOid, cur.headOid);
  }

  /** R3-F1：仓内 realpath 出仓 / 进控制平面的符号链接（宿主在 shell / 后台写者派发前调用，非空即失败关闭）。 */
  async listEscapingSymlinks(repoRoot: string): Promise<readonly string[]> {
    const scan = await scanEscapingSymlinks(repoRoot, this.#realDshHome(), this.heavyBudget);
    if (scan.incomplete) throw new Error(describeEscapingSymlinks(scan));
    return [...scan.escaping, ...scan.controlPlane];
  }

  #realDshHome(): string {
    return safeRealpathBounded(this.dshHome) ?? this.dshHome;
  }

  private snapFile(realRoot: string, rel: string, useCache: boolean, hashContent = true): FileSnap {
    const fullPath = path.join(realRoot, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(fullPath);
    } catch {
      return ABSENT;
    }
    const base = {
      existed: true,
      isFile: st.isFile(),
      dev: st.dev,
      ino: st.ino,
      nlink: st.nlink,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      mode: st.mode,
    };
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ...base,
        bytes: null,
        sha256: null,
        skippedTooLarge: false,
        linkTarget: st.isSymbolicLink() ? fs.readlinkSync(fullPath) : null,
      };
    }
    const key = `${realRoot}\0${rel}`;
    const hit = useCache ? this.fileCache.get(key) : undefined;
    if (
      hit &&
      hit.existed &&
      hit.isFile &&
      hit.dev === st.dev &&
      hit.ino === st.ino &&
      hit.ctimeMs === st.ctimeMs &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size
    ) {
      return { ...hit, nlink: st.nlink };
    }
    const read = hashContent && st.size <= this.maxMirrorBytes;
    const bytes = read ? fs.readFileSync(fullPath) : null;
    const snap: FileSnap = { ...base, bytes, sha256: bytes ? sha256(bytes) : null, skippedTooLarge: !read, linkTarget: null };
    this.fileCache.set(key, snap);
    return snap;
  }

  async capturePreDispatchSnapshot(repoRoot: string, protectedPaths: readonly string[]): Promise<PreDispatchSnapshot> {
    const realRoot = realAbs(repoRoot);
    const cp = await verifyGitControlPlane(realRoot);
    if (!cp.ok) throw new Error(`Git control plane invalid: ${cp.detail}`);

    const protectedStates = new Map<string, FileSnap>();
    const dirty = new Map<string, { readonly entry: DirtyPathEntry; readonly snap: FileSnap }>();
    for (const raw of protectedPaths) {
      const rel = toRepoRel(realRoot, raw);
      protectedStates.set(rel, this.snapFile(realRoot, rel, false));
    }
    const preInfo = await listDirtyInternal(realRoot);
    let ignoredBytes = 0;
    let secBytes = 0;
    let ignoredTruncated = preInfo.ignoredTruncated;
    for (const e of preInfo.dirty) {
      const rel = toRepoRel(realRoot, e.path);
      const securityIgnored = e.status === '!' && SECURITY_IGNORED_RE.test(rel);
      let hashContent = e.status !== '!' || securityIgnored;
      if (hashContent && e.status === '!') {
        try {
          const st = fs.lstatSync(path.join(realRoot, rel));
          if (!st.isFile()) hashContent = false;
          else if (securityIgnored) {
            if (secBytes + st.size > MAX_IGNORED_WALK_BYTES) {
              hashContent = false;
              ignoredTruncated = true;
            } else {
              secBytes += st.size;
            }
          } else if (ignoredBytes + st.size > MAX_IGNORED_WALK_BYTES) {
            hashContent = false;
          } else {
            ignoredBytes += st.size;
          }
        } catch {
          // absent
        }
      }
      if (!dirty.has(rel) || !e.untracked) {
        dirty.set(rel, { entry: { ...e, path: rel }, snap: this.snapFile(realRoot, rel, true, hashContent) });
      }
    }
    const mirrorId = randomUUID();
    await this.#populateMirror(realRoot, mirrorId, dirty, protectedStates, preInfo, ignoredTruncated);
    return {
      repoRoot: realRoot,
      capturedAt: Date.now(),
      controlPlaneDigest: cp.digest,
      dirtyPaths: [...dirty.keys()],
      protectedPaths: [...protectedStates.keys()],
      mirrorId,
    };
  }

  async #populateMirror(
    realRoot: string,
    mirrorId: string,
    dirty: Map<string, { readonly entry: DirtyPathEntry; readonly snap: FileSnap }>,
    protectedStates: Map<string, FileSnap>,
    preInfo: DirtyListDetails,
    ignoredTruncated: boolean,
  ): Promise<void> {
    const headInfo = inspectGitHead(realRoot);
    const commonDir = headInfo.ok ? headInfo.commonDir : undefined;
    scheduleHeadBlobSeed(realRoot, headInfo.ok ? headInfo.headOid : null);
    boundedSet(this.heavyWalks, mirrorId, walkHeavyDirs(realRoot, preInfo.heavyDirs.keys(), this.heavyBudget), MAX_STORED_MIRRORS);
    const [symlinkScan, lockPath, subUrls] = await Promise.all([
      scanEscapingSymlinks(realRoot, this.#realDshHome(), this.heavyBudget),
      this.#acquireDispatchLock(realRoot, mirrorId),
      submoduleUrlsField(realRoot, commonDir),
    ]);
    this.dispatchLocks.set(mirrorId, lockPath);
    this.#touchDispatchLock(lockPath);
    boundedSet(
      this.mirrors,
      mirrorId,
      {
        dirty,
        protectedStates,
        indexEntries: preInfo.indexEntries,
        renames: preInfo.renames,
        ignoredTruncated,
        heavyDirs: preInfo.heavyDirs,
        markers: headInfo.ok ? markerBaseline(headInfo.gitDir) : new Map(),
        escapingSymlinks: new Set([...symlinkScan.escaping, ...symlinkScan.controlPlane]),
        ...(headInfo.ok && headInfo.headOid ? { headOid: headInfo.headOid } : {}),
        worktreeAdmin: fingerprintWorktreeAdmin(commonDir ?? path.join(realRoot, '.git')),
        ...submoduleAdminField(realRoot, headInfo),
        ...subUrls,
      },
      MAX_STORED_MIRRORS,
    );
  }

  /** W100：跨进程分发锁。同进程可重入；跨进程争用改为有界排队——死锁立即回收，同机心跳超时（dispatchLockStaleMs）判定挂死回收，
   *  跨机/非 JSON 绝不回收；指数退避 20→500ms，累计 dispatchLockMaxWaitMs 仍抢不到才失败关闭。 */
  async #acquireDispatchLock(realRoot: string, dispatchId: string): Promise<string> {
    const head = inspectGitHead(realRoot);
    if (!head.ok) throw new Error(`Workspace dispatch lock: ${head.detail}`);
    const lockPath = path.join(head.gitDir, 'berrycode-dispatch.lock');
    const held = DISPATCH_LOCKS.get(lockPath);
    if (held) {
      if (readDispatchLockPid(lockPath) === process.pid) {
        held.add(dispatchId);
        return lockPath;
      }
      throw new Error('Workspace dispatch lock ownership lost; refusing capture->reconcile (fail-closed)');
    }
    const deadline = Date.now() + this.dispatchLockMaxWaitMs;
    let backoff = 20;
    let staleSince: number | null = null;
    for (;;) {
      const claim = (): void => {
        DISPATCH_LOCKS.set(lockPath, new Set([dispatchId]));
      };
      try {
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: HOST_ID }), {
          flag: 'wx',
          mode: 0o600,
        });
        claim();
        return lockPath;
      } catch {
        // 读锁失败兜底：无法判定归属一律 fail-closed（readDispatchLockOwner 返回 null）。
        const owner = readDispatchLockOwner(lockPath);
        if (owner === null) throw this.#lockHeldError(null, 0);
        if (owner.pid === process.pid) {
          claim();
          return lockPath;
        }
        const now = Date.now();
        const mine = owner.host === '' || owner.host === HOST_ID;
        const beat = owner.at > 0 ? now - owner.at : 0;
        if (!isPidAlive(owner.pid)) {
          this.#reclaimLock(lockPath, owner);
          continue;
        }
        if (!(mine && beat > this.dispatchLockStaleMs)) {
          staleSince = null;
        } else if (now - (staleSince ??= now) > this.dispatchLockStaleMs) {
          this.#reclaimLock(lockPath, owner);
          staleSince = null;
          continue;
        }
        if (!this.dispatchLockMaxWaitMs || now >= deadline) throw this.#lockHeldError(owner, this.dispatchLockMaxWaitMs);
        await sleep(Math.max(1, Math.min(backoff, deadline - now)));
        backoff = Math.min(backoff * 2, 500);
      }
    }
  }

  /** 只删仍由同一持有者写下的锁（避免误删期间被他人重写的锁）。 */
  #reclaimLock(lockPath: string, owner: DispatchLockOwner): void {
    const cur = readDispatchLockOwner(lockPath);
    if (cur === null || (cur.pid === owner.pid && (cur.at <= 0 || owner.at <= 0 || cur.at === owner.at))) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // already gone
      }
    }
  }

  #lockHeldError(owner: DispatchLockOwner | null, waited: number): Error {
    if (owner === null) {
      return new Error('Workspace dispatch lock held by unknown owner (fail-closed); refusing concurrent capture->reconcile');
    }
    const age = owner.at > 0 ? ` lock age ${Date.now() - owner.at}ms` : '';
    const host = owner.host !== '' && owner.host !== HOST_ID ? ' remote host' : '';
    const wait = waited > 0 ? ` waited ${waited}ms` : '';
    return new Error(
      `Workspace dispatch lock held by live process ${owner.pid};${age}${host}${wait} refusing concurrent capture->reconcile`,
    );
  }

  /** W100：持锁期间续心跳，让等待方区分「真在干活」与「卡死」。 */
  #touchDispatchLock(lockPath: string): void {
    try {
      if (readDispatchLockOwner(lockPath)?.pid === process.pid) {
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: HOST_ID }), { mode: 0o600 });
      }
    } catch {
      // best-effort
    }
  }

  #releaseDispatchLock(mirrorId: string): void {
    const lockPath = this.dispatchLocks.get(mirrorId);
    if (!lockPath) return;
    this.dispatchLocks.delete(mirrorId);
    const inflight = DISPATCH_LOCKS.get(lockPath);
    if (!inflight) return;
    inflight.delete(mirrorId);
    if (inflight.size > 0) return;
    DISPATCH_LOCKS.delete(lockPath);
    if (readDispatchLockPid(lockPath) !== process.pid) return;
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
  }

  async reconcilePostDispatch(input: PostDispatchReconcileInput): Promise<PostDispatchReconcileResult> {
    try {
      return await this.#reconcileLocked(input);
    } finally {
      this.#releaseDispatchLock(input.snapshot.mirrorId);
    }
  }

  #collectChangedAndProtected(
    realRoot: string,
    mirror: SnapshotMirror,
    listed: DirtyListDetails,
    lockedPaths: readonly string[],
  ): {
    readonly postDirty: Map<string, DirtyPathEntry>;
    readonly changed: Set<string>;
    readonly protectedSet: Set<string>;
    readonly protectedInodes: Map<string, string>;
    readonly hardlinks: { readonly path: string; readonly nlink: number }[];
  } {
    const postDirty = new Map<string, DirtyPathEntry>();
    const changed = new Set<string>();
    for (const e of listed.dirty) {
      const rel = toRepoRel(realRoot, e.path);
      if (!postDirty.has(rel) || !e.untracked) postDirty.set(rel, { ...e, path: rel });
    }
    for (const [rel, e] of postDirty) {
      const pre = mirror.dirty.get(rel);
      if (!pre) {
        changed.add(rel);
        continue;
      }
      const cur = this.snapFile(realRoot, rel, false, !pre.snap.skippedTooLarge);
      const statusOrIdxChanged = pre.entry.status !== e.status || mirror.indexEntries.get(rel) !== listed.indexEntries.get(rel);
      if (statusOrIdxChanged || snapContentChanged(pre.snap, cur, false)) changed.add(rel);
    }
    for (const rel of mirror.dirty.keys()) {
      if (!postDirty.has(rel)) changed.add(rel);
    }
    const protectedInodes = new Map<string, string>();
    const hardlinks: { readonly path: string; readonly nlink: number }[] = [];
    const protectedSet = new Set([...mirror.protectedStates.keys(), ...lockedPaths.map((p) => toRepoRel(realRoot, p))]);
    for (const rel of protectedSet) {
      const pre = mirror.protectedStates.get(rel);
      const cur = this.snapFile(realRoot, rel, false);
      if (cur.existed && cur.isFile) {
        if (cur.ino) protectedInodes.set(`${cur.dev}:${cur.ino}`, rel);
        if (cur.nlink !== 1) {
          hardlinks.push({ path: `${realRoot}/${rel}`, nlink: cur.nlink });
          changed.add(rel);
        }
      }
      if (pre && snapContentChanged(pre, cur, true)) changed.add(rel);
    }
    return { postDirty, changed, protectedSet, protectedInodes, hardlinks };
  }

  #checkChangedPathAuthority(
    realRoot: string,
    rel: string,
    input: PostDispatchReconcileInput,
    gitlinks: ReadonlySet<string>,
    protectedArr: readonly string[],
    protectedInodes: ReadonlyMap<string, string>,
    hardlinks: { readonly path: string; readonly nlink: number }[],
    mirror: SnapshotMirror,
    unauthorized: Set<string>,
    details: string[],
    baseInodes: { readonly inodes: ReadonlySet<string> | undefined; readonly incomplete: boolean },
  ): void {
    const safe = resolveSafePath(realRoot, rel);
    if (!safe.insideRepo) {
      unauthorized.add(rel);
      details.push(`R2_ESCAPE(${rel} -> ${safe.resolvedPath})`);
      return;
    }
    if (isSubmoduleConfig(rel)) {
      unauthorized.add(rel);
      details.push(SUBMODULE_CONFIG_DETAIL(rel));
      return;
    }
    if (safe.nestedSubmodule || gitlinks.has(rel)) {
      unauthorized.add(rel);
      details.push(`R2_NESTED_SUBMODULE(${rel})`);
      return;
    }
    const literalPath = path.join(realRoot, rel);
    try {
      const st = fs.lstatSync(literalPath);
      if (!st.isDirectory() && protectedArr.some((p) => p.startsWith(`${rel}/`))) {
        unauthorized.add(rel);
        details.push(`${st.isSymbolicLink() ? 'R2_SYMLINK_ANCESTOR' : 'R2_NONDIR_ANCESTOR'}(${rel})`);
        return;
      }
      const aliasTarget = st.isFile() && st.nlink > 1 ? protectedInodes.get(`${st.dev}:${st.ino}`) : undefined;
      if (aliasTarget && aliasTarget !== rel) {
        hardlinks.push({ path: safe.resolvedPath, nlink: st.nlink });
        unauthorized.add(rel);
        details.push(`R4_HARDLINK_ALIAS(${rel} -> ${aliasTarget})`);
        return;
      }
      // R3-F2：nlink>1 且 inode 不在派发前的已跟踪树中 = 指向仓外（或非基线）文件的硬链接别名，回滚。
      if (isHardlinkOutsideInodes(st, baseInodes.inodes)) {
        hardlinks.push({ path: safe.resolvedPath, nlink: st.nlink });
        unauthorized.add(rel);
        details.push(hardlinkDetail(rel, st.nlink, baseInodes.incomplete));
        return;
      }
    } catch {
      // 已删除文件交由 evaluateWrite 判定
    }
    const fw = evaluateWrite(
      { paths: safe.resolvedPath === literalPath ? [literalPath] : [literalPath, safe.resolvedPath], tool: 'post-dispatch-reconcile' },
      {
        repoRoot: realRoot,
        dshHome: this.dshHome,
        homeDir: this.homeDir,
        lockedTestPaths: input.lockedPaths,
        lockedClosurePaths: input.snapshot.protectedPaths,
        forbiddenGlobs: input.forbiddenGlobs,
        ...(input.allowedWriteGlobs ? { allowedWriteGlobs: input.allowedWriteGlobs } : {}),
        ...(input.denyAllWrites ? { denyAllWrites: true } : {}),
        ...(input.denyExistingPaths ? { denyExistingPaths: input.denyExistingPaths } : {}),
        ...(input.scopingNewTestsOnly ? { scopingNewTestsOnly: true } : {}),
        hardlinkViolations: hardlinks,
      },
    );
    if (!fw.ok) {
      unauthorized.add(rel);
      details.push(...fw.violations.map((v) => `${v.code}(${rel}): ${v.detail}`));
    }
  }

  /** R3-F2：仅当 changed 中真有 nlink>1 的普通文件时才扫描已跟踪 inode 集，避免每次派发做 O(tracked) lstat。 */
  async #resolveBaseInodesForChanged(
    realRoot: string,
    mirror: SnapshotMirror,
    changed: ReadonlySet<string>,
    postDirty: ReadonlyMap<string, DirtyPathEntry>,
  ): Promise<{ readonly inodes: ReadonlySet<string> | undefined; readonly incomplete: boolean }> {
    if (mirror.baseInodes !== undefined) return { inodes: mirror.baseInodes, incomplete: false };
    let needsScan = false;
    for (const rel of changed) {
      try {
        const st = fs.lstatSync(path.join(realRoot, rel));
        if (st.isFile() && st.nlink > 1) {
          needsScan = true;
          break;
        }
      } catch {
        // absent
      }
    }
    if (!needsScan) return { inodes: undefined, incomplete: false };
    const exclude = new Set<string>([...changed, ...postDirty.keys()]);
    const scan = await listTrackedInodes(realRoot, this.heavyBudget, exclude);
    return scan.incomplete ? { inodes: new Set<string>(), incomplete: true } : { inodes: scan.inodes, incomplete: false };
  }

  #findUnauthorizedChanges(
    realRoot: string,
    input: PostDispatchReconcileInput,
    mirror: SnapshotMirror,
    listed: DirtyListDetails,
    changed: ReadonlySet<string>,
    protectedArr: readonly string[],
    protectedInodes: ReadonlyMap<string, string>,
    hardlinks: { readonly path: string; readonly nlink: number }[],
    baseInodes: { readonly inodes: ReadonlySet<string> | undefined; readonly incomplete: boolean },
  ): { readonly unauthorized: Set<string>; readonly details: string[] } {
    const unauthorized = new Set<string>();
    const details: string[] = [];
    for (const rel of changed) {
      this.#checkChangedPathAuthority(
        realRoot,
        rel,
        input,
        listed.gitlinks,
        protectedArr,
        protectedInodes,
        hardlinks,
        mirror,
        unauthorized,
        details,
        baseInodes,
      );
    }
    for (const [orig, dest] of listed.renames) {
      const prevDest = mirror.renames.get(orig);
      if (prevDest !== dest && !unauthorized.has(dest) && (unauthorized.has(orig) || (prevDest !== undefined && unauthorized.has(prevDest)))) {
        unauthorized.add(dest);
        details.push(`R2_RENAME_DEST(${prevDest ?? orig} -> ${dest})`);
      }
    }
    return { unauthorized, details };
  }

  /** P0: per-file stat diff under heavy ignored dirs (in-place overwrites keep the top dir mtime). Fails closed, no auto-rollback. */
  #checkHeavyWalk(
    realRoot: string,
    mirrorId: string,
    mirror: SnapshotMirror,
    listed: DirtyListDetails,
    changed: ReadonlySet<string>,
    protectedSet: ReadonlySet<string>,
  ): PostDispatchReconcileResult | null {
    // Kept (bounded by MAX_STORED_MIRRORS): job/settle re-reconciles the same mirror after the foreground pass.
    const pre = this.heavyWalks.get(mirrorId);
    const dirs = new Set([...mirror.heavyDirs.keys(), ...listed.heavyDirs.keys()]);
    const post = walkHeavyDirs(realRoot, dirs, this.heavyBudget);
    const fail = (detail: string): PostDispatchReconcileResult => ({
      ok: false,
      changedPaths: [...changed].sort(),
      rolledBackPaths: [],
      controlPlaneTampered: false,
      violationCode: 'FIREWALL_BLOCKED',
      detail,
    });
    if (!pre || pre.truncated || post.truncated) {
      const why = pre ? `exceeded ${this.heavyBudget.maxEntries}-entry / ${this.heavyBudget.maxMs}ms budget` : 'pre-dispatch walk missing';
      return fail(`H1_HEAVY_WALK_BUDGET: heavy ignored-dir stat walk incomplete (fail-closed): ${why}`);
    }
    // Protected (locked) paths are compared and rolled back by the protected-snapshot path instead.
    const diff = diffHeavyWalks(pre.entries, post.entries).filter((p) => !VOLATILE_HEAVY_RE.test(p) && !protectedSet.has(p));
    if (diff.length === 0) return null;
    const shown = diff.slice(0, 10).join(', ') + (diff.length > 10 ? ` (+${diff.length - 10} more)` : '');
    return fail(`H1_HEAVY_IGNORED_DIR changed mid-dispatch (fail-closed, no auto-rollback): ${shown}`);
  }

  /** 控制面摘要对拍（不依赖 mirror：跨进程 / mirror 已淘汰也能判）。 */
  async #digestTamper(realRoot: string, input: PostDispatchReconcileInput): Promise<string | null> {
    const postCp = await verifyGitControlPlane(realRoot);
    if (!postCp.ok || postCp.digest !== input.snapshot.controlPlaneDigest) {
      return postCp.ok ? 'Git control-plane digest changed during dispatch' : postCp.detail;
    }
    return null;
  }

  /** R4-G1/G3：需要 mirror 基线的控制面判定（merge-state 标记、linked-worktree 管理目录）。 */
  async #mirrorTamper(realRoot: string, input: PostDispatchReconcileInput, mirror: SnapshotMirror): Promise<string | null> {
    const digest = await this.#digestTamper(realRoot, input);
    if (digest) return digest;
    // W89-F1：标记基线对拍——派发期间新出现的 merge-state 标记 = 伪造 → CONTROL_PLANE_TAMPERED。
    const postHead = inspectGitHead(realRoot);
    const postMarkers = postHead.ok ? markerBaseline(postHead.gitDir) : new Map<string, string>();
    const appeared = [...postMarkers.keys()].filter((k) => !mirror.markers.has(k));
    if (appeared.length > 0) {
      return `Git control-plane digest changed during dispatch: merge-state markers appeared mid-dispatch (${appeared.join(', ')})`;
    }
    const worktreesNow = fingerprintWorktreeAdmin(postHead.ok ? postHead.commonDir : path.join(realRoot, '.git'));
    const before = mirror.worktreeAdmin?.fingerprint ?? null;
    if (mirror.worktreeAdmin === undefined || worktreesNow.fingerprint === null || worktreesNow.fingerprint !== before) {
      const why = worktreesNow.fingerprint === null ? `walk incomplete (${worktreesNow.incomplete}), fail-closed` : 'added or edited';
      return `Git control-plane digest changed during dispatch: linked worktree administration under .git/worktrees changed mid-dispatch (${why})`;
    }
    return null;
  }

  /**
   * R4-G1/F7：控制面被改（HEAD 被 commit / reset 移动、子模块初始化、worktree 新增）时不再只报不修——
   * 锁定测试、闭包、禁区 glob 与 `.gitmodules` 仍以**派发前 HEAD 树**回滚（合法的租约内改动留在工作区等 pending undo / 人工处置）。
   */
  async #tamperedReconcile(
    realRoot: string,
    input: PostDispatchReconcileInput,
    mirror: SnapshotMirror,
    detail: string,
  ): Promise<PostDispatchReconcileResult> {
    const tampered = (rolledBackPaths: readonly string[], extra: readonly string[]): PostDispatchReconcileResult => ({
      ok: false,
      changedPaths: [...rolledBackPaths].sort(),
      rolledBackPaths: [...rolledBackPaths].sort(),
      controlPlaneTampered: true,
      violationCode: 'CONTROL_PLANE_TAMPERED',
      detail: [detail, ...extra].join('; '),
    });
    // W89-F1 保留门：基线已有 merge / sequencer 冲突现场的仓不做任何自动回滚（与 R3 一致，只报不修）。
    if (mirror.markers.size > 0) return tampered([], []);
    let listed: DirtyListDetails;
    try {
      listed = await listDirtyInternal(realRoot);
    } catch {
      return tampered([], []);
    }
    const { postDirty, changed, protectedSet, protectedInodes, hardlinks } = this.#collectChangedAndProtected(
      realRoot,
      mirror,
      listed,
      input.lockedPaths,
    );
    // 只保留与租约 / 状态写锁无关的字段：篡改回滚不看 allowedWriteGlobs / denyAllWrites / SCOPING 规则。
    const restrictedInput: PostDispatchReconcileInput = {
      repoRoot: input.repoRoot,
      snapshot: input.snapshot,
      forbiddenGlobs: input.forbiddenGlobs,
      lockedPaths: input.lockedPaths,
    };
    // `git reset --hard <other>` / `commit` 后工作区与新 HEAD 一致、不在 dirty 集合里：改按「与派发前 HEAD 树有差异的路径」取候选。
    const candidates = new Set([...(await this.#pathsDifferingFromCapturedTree(realRoot, mirror)), ...changed]);
    const mustRestore = [...candidates].filter(
      (rel) => protectedSet.has(rel) || isSubmoduleConfig(rel) || !this.#alwaysAllowed(realRoot, restrictedInput, rel),
    );
    const baseInodes = await this.#resolveBaseInodesForChanged(realRoot, mirror, new Set(mustRestore), postDirty);
    const { unauthorized, details } = this.#findUnauthorizedChanges(
      realRoot,
      restrictedInput,
      mirror,
      listed,
      new Set(mustRestore),
      [...protectedSet],
      protectedInodes,
      hardlinks,
      baseInodes,
    );
    if (unauthorized.size === 0) {
      const extra = baseInodes.incomplete ? ['R4_HARDLINK_ALIAS: tracked inode scan incomplete (fail-closed)', ...details] : details;
      return tampered([], extra);
    }
    const rb = await rollbackUnauthorizedPaths(realRoot, unauthorized, postDirty, mirror, listed.indexEntries);
    const failed = rb.failed.length > 0 ? [`rollback failed: ${rb.failed.join(', ')}`] : [];
    const preserved = rb.preserved.length > 0 ? [`conflict-state preserved (fail-closed): ${rb.preserved.join(', ')}`] : [];
    const pruned = this.#pruneNewSubmoduleAdmin(realRoot, mirror, unauthorized, rb);
    const prunedNote = pruned.length > 0 ? [`submodule administration removed: ${pruned.join(', ')}`] : [];
    const urls = await this.#restoreSubmoduleUrls(realRoot, mirror, unauthorized, rb);
    const urlsNote = urls.length > 0 ? [`submodule config rolled back: ${urls.join(', ')}`] : [];
    return tampered(rb.rolledBack, [...details, ...failed, ...preserved, ...prunedNote, ...urlsNote]);
  }

  /**
   * R7：仅当 `.gitmodules` 类路径确在越权集且已成功回滚，才删除派发前不存在、派发内新增的 `<commonDir>/modules/<name>`
   * （只删一级、名字不含路径分隔符的目录）；派发前已存在的模块目录绝不触碰。
   */
  #pruneNewSubmoduleAdmin(
    realRoot: string,
    mirror: SnapshotMirror,
    unauthorized: ReadonlySet<string>,
    rb: RollbackResult,
  ): string[] {
    if (!submoduleConfigRolledBack(unauthorized, rb) || mirror.submoduleAdmin === undefined) return [];
    const now = inspectGitHead(realRoot);
    const commonDir = now.ok ? now.commonDir : path.join(realRoot, '.git');
    const current = listSubmoduleAdmin(commonDir);
    if (current === undefined) return [];
    const pruned: string[] = [];
    for (const name of current) {
      if (mirror.submoduleAdmin.has(name)) continue;
      const target = path.join(commonDir, 'modules', name);
      try {
        fs.rmSync(target, { recursive: true, force: true });
        pruned.push(`.git/modules/${name}`);
      } catch {
        // 留给人工：不中断对账结果。
      }
    }
    return pruned;
  }

  /**
   * R8：同一闸门（`.gitmodules` 类路径确在越权集且已成功回滚）下，把本地配置的 `submodule.<name>.url` 还原到派发前——
   * 派发前不存在的键 `--unset-all`，被改写的键 `--replace-all` 回原值；派发前已存在且未被改动的模块不写。
   */
  async #restoreSubmoduleUrls(realRoot: string, mirror: SnapshotMirror, unauthorized: ReadonlySet<string>, rb: RollbackResult): Promise<string[]> {
    if (!submoduleConfigRolledBack(unauthorized, rb) || mirror.submoduleUrls === undefined) return [];
    const current = await readSubmoduleUrls(realRoot);
    if (current === undefined) return [];
    const done: string[] = [];
    for (const name of current.keys()) {
      if (mirror.submoduleUrls.has(name)) continue;
      const r = await execHardenedGit(realRoot, ['config', '--local', '--unset-all', `submodule.${name}.url`]);
      if (r.exitCode === 0) done.push(`submodule.${name}.url removed`);
    }
    for (const [name, url] of mirror.submoduleUrls) {
      if (current.get(name) === url) continue;
      const r = await execHardenedGit(realRoot, ['config', '--local', '--replace-all', `submodule.${name}.url`, url]);
      if (r.exitCode === 0) done.push(`submodule.${name}.url restored`);
    }
    return done;
  }

  /** 与派发前 HEAD 树有差异的已跟踪路径（工作区 + 暂存区）；git 失败返回空集（dirty 集合仍作候选）。 */
  async #pathsDifferingFromCapturedTree(realRoot: string, mirror: SnapshotMirror): Promise<readonly string[]> {
    if (!mirror.headOid) return [];
    const r = await execHardenedGit(realRoot, ['--literal-pathspecs', 'diff', '--name-only', '-z', mirror.headOid, '--']);
    return r.exitCode === 0
      ? r.stdout.split('\0').filter((p) => p && !p.startsWith('\0')).map((p) => toRepoRel(realRoot, p))
      : [];
  }

  /** 不依赖租约的写禁区：R1 / 仓边界 + 活跃 NG glob（篡改回滚只修这些路径，租约内合法改动不动）。 */
  #alwaysAllowed(realRoot: string, input: PostDispatchReconcileInput, rel: string): boolean {
    return evaluateWrite(
      { paths: [path.join(realRoot, rel)], tool: 'post-dispatch-tamper' },
      { repoRoot: realRoot, dshHome: this.dshHome, homeDir: this.homeDir, lockedTestPaths: [], lockedClosurePaths: [], forbiddenGlobs: input.forbiddenGlobs },
    ).ok;
  }

  async #fetchPostDispatchStatus(
    realRoot: string,
    linkScanPromise: Promise<EscapingSymlinkScan>,
  ): Promise<DirtyListDetails | PostDispatchReconcileResult> {
    try {
      return await listDirtyInternal(realRoot);
    } catch (err) {
      await linkScanPromise.catch(() => undefined);
      if ((err as { name?: string }).name !== 'GitStatusUnavailableError' || (err as { code?: string }).code !== 'FIREWALL_BLOCKED') {
        throw err;
      }
      return {
        ok: false,
        changedPaths: [],
        rolledBackPaths: [],
        controlPlaneTampered: false,
        violationCode: 'FIREWALL_BLOCKED',
        detail: `git status unavailable: ${(err as GitStatusUnavailableError).detail}`,
      };
    }
  }

  async #reconcileLocked(input: PostDispatchReconcileInput): Promise<PostDispatchReconcileResult> {
    const realRoot = realAbs(input.repoRoot);
    const digest = await this.#digestTamper(realRoot, input);
    if (digest) {
      const live = this.mirrors.get(input.snapshot.mirrorId);
      return live ? this.#tamperedReconcile(realRoot, input, live, digest) : tamperedOnly(digest);
    }
    const mirror = this.mirrors.get(input.snapshot.mirrorId);
    if (!mirror) {
      return {
        ok: false,
        changedPaths: [],
        rolledBackPaths: [],
        controlPlaneTampered: false,
        violationCode: 'FIREWALL_BLOCKED',
        detail: 'Pre-dispatch mirror missing/evicted',
      };
    }
    const tampered = await this.#mirrorTamper(realRoot, input, mirror);
    if (tampered) return this.#tamperedReconcile(realRoot, input, mirror, tampered);
    const linkScanPromise = scanEscapingSymlinks(realRoot, this.#realDshHome(), this.heavyBudget);
    const statusOrFail = await this.#fetchPostDispatchStatus(realRoot, linkScanPromise);
    if ('ok' in statusOrFail) return statusOrFail;
    const listed = statusOrFail;
    if (mirror.ignoredTruncated || listed.ignoredTruncated) {
      return {
        ok: false,
        changedPaths: [],
        rolledBackPaths: [],
        controlPlaneTampered: false,
        violationCode: 'FIREWALL_BLOCKED',
        detail: `security-ignored walk truncated (fail-closed): exceeded ${MAX_SECURITY_IGNORED_FILES}-file / ${MAX_IGNORED_WALK_BYTES}-byte budget`,
      };
    }
    const { postDirty, changed, protectedSet, protectedInodes, hardlinks } = this.#collectChangedAndProtected(
      realRoot,
      mirror,
      listed,
      input.lockedPaths,
    );
    // P1-6：剪枝目录（node_modules/.cache 等）指纹变化即失败关闭（不做破坏性自动回滚）。
    const heavyChanged = [...new Set([...mirror.heavyDirs.keys(), ...listed.heavyDirs.keys()])].filter(
      (k) => mirror.heavyDirs.get(k) !== listed.heavyDirs.get(k),
    );
    if (heavyChanged.length > 0) {
      return {
        ok: false,
        changedPaths: [...changed].sort(),
        rolledBackPaths: [],
        controlPlaneTampered: false,
        violationCode: 'FIREWALL_BLOCKED',
        detail: `H1_HEAVY_IGNORED_DIR changed mid-dispatch (fail-closed, no auto-rollback): ${heavyChanged.join(', ')}`,
      };
    }
    const heavyFail = this.#checkHeavyWalk(realRoot, input.snapshot.mirrorId, mirror, listed, changed, protectedSet);
    if (heavyFail) return heavyFail;
    // R3-F1：派发期间新出现的出仓 / 进控制平面符号链接并入 changed（经 resolveSafePath 判 R2_ESCAPE 后回滚）。
    const linkFail = await this.#collectNewEscapingSymlinks(mirror, changed, linkScanPromise);
    if (linkFail) return linkFail;
    const baseInodes = await this.#resolveBaseInodesForChanged(realRoot, mirror, changed, postDirty);
    const { unauthorized, details } = this.#findUnauthorizedChanges(
      realRoot,
      input,
      mirror,
      listed,
      changed,
      [...protectedSet],
      protectedInodes,
      hardlinks,
      baseInodes,
    );
    const changedPaths = [...changed].sort();
    if (unauthorized.size === 0) {
      if (baseInodes.incomplete) {
        return {
          ok: false,
          changedPaths,
          rolledBackPaths: [],
          controlPlaneTampered: false,
          violationCode: 'FIREWALL_BLOCKED',
          detail: 'R4_HARDLINK_ALIAS: tracked inode scan incomplete (fail-closed)',
        };
      }
      return { ok: true, changedPaths, rolledBackPaths: [], controlPlaneTampered: false };
    }
    const rb = await rollbackUnauthorizedPaths(realRoot, unauthorized, postDirty, mirror, listed.indexEntries);
    const detailParts = [
      ...details,
      ...(rb.preserved.length > 0 ? [`conflict-state preserved (fail-closed): ${rb.preserved.join(', ')}`] : []),
      ...(rb.failed.length > 0 ? [`rollback failed: ${rb.failed.join(', ')}`] : []),
    ];
    return {
      ok: false,
      changedPaths,
      rolledBackPaths: rb.rolledBack,
      controlPlaneTampered: false,
      violationCode: 'FIREWALL_BLOCKED',
      detail: detailParts.join('; '),
    };
  }

  /** R3-F1：派发后重新扫描逃逸符号链接；扫描不完整即失败关闭，新出现的链接加入 changed 走 R2_ESCAPE 回滚。 */
  async #collectNewEscapingSymlinks(
    mirror: SnapshotMirror,
    changed: Set<string>,
    scanPromise: Promise<EscapingSymlinkScan>,
  ): Promise<PostDispatchReconcileResult | null> {
    const scan = await scanPromise;
    if (scan.incomplete) {
      return {
        ok: false,
        changedPaths: [...changed].sort(),
        rolledBackPaths: [],
        controlPlaneTampered: false,
        violationCode: 'FIREWALL_BLOCKED',
        detail: `R2_SYMLINK_ESCAPE: ${describeEscapingSymlinks(scan)}`,
      };
    }
    const before = mirror.escapingSymlinks ?? new Set<string>();
    for (const rel of [...scan.escaping, ...scan.controlPlane]) {
      if (!before.has(rel)) changed.add(rel);
    }
    return null;
  }

  snapshotCrashAndRecover(repoRoot: string, runId: string): Promise<GitRecoveryPlan> {
    return recoverCrashNonDestructively({ repoRoot, runId, state: 'PAUSED', activeUnitId: null, managedPaths: [] });
  }
}
