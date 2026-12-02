/**
 * 未授权写入原子回滚引擎（Layer 1，零 DSH 依赖）。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizePosixPath } from '@berrycode/core';
import {
  execHardenedGit,
  HARDENED_PREFIX,
  HEAD_BLOB_MIRRORS,
  inspectGitHead,
  MARKER_DIRS,
  sanitizeChildEnv,
  UNMERGED_STATUS_RE,
  type DirtyPathEntry,
  type ExecGitResult,
} from './git-exec.js';
import { inspectSubmodulePtr, loadSubmoduleMeta } from './git-status.js';

export interface FileSnap {
  readonly existed: boolean;
  readonly isFile: boolean;
  readonly dev: number;
  readonly ino: number;
  readonly nlink: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly mode: number;
  readonly bytes: Buffer | null;
  readonly sha256: string | null;
  readonly skippedTooLarge: boolean;
  readonly linkTarget: string | null;
}

export interface SnapshotMirror {
  readonly dirty: ReadonlyMap<string, { readonly entry: DirtyPathEntry; readonly snap: FileSnap }>;
  readonly protectedStates: ReadonlyMap<string, FileSnap>;
  readonly indexEntries: ReadonlyMap<string, string>;
  readonly renames: ReadonlyMap<string, string>;
  readonly ignoredTruncated: boolean;
  readonly markers: ReadonlyMap<string, string>;
  /** P1-6：被 HEAVY_IGNORED_DIRS 剪枝的目录仅存 (dev,ino,mtime,ctime) 指纹——增删/改名会 bump 目录 mtime，无需下钻。 */
  readonly heavyDirs: ReadonlyMap<string, string>;
  /** R3-F1：派发前已存在且 realpath 出仓 / 进控制平面的符号链接（仓内相对路径）。 */
  readonly escapingSymlinks?: ReadonlySet<string>;
  /** R3-F2：派发前已跟踪文件的 `dev:ino` 集合；nlink>1 且不在其中 = 仓外硬链接别名。 */
  readonly baseInodes?: ReadonlySet<string>;
}

export interface RollbackResult {
  readonly rolledBack: readonly string[];
  readonly failed: readonly string[];
  readonly preserved: readonly string[];
}

export const ABSENT: FileSnap = {
  existed: false,
  isFile: false,
  dev: 0,
  ino: 0,
  nlink: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  size: 0,
  mode: 0,
  bytes: null,
  sha256: null,
  skippedTooLarge: false,
  linkTarget: null,
};

const ATTR_NAMES = ['filter', 'working-tree-encoding', 'text', 'eol', 'ident', 'crlf'] as const;

interface RollbackContext {
  readonly realRoot: string;
  readonly postDirty: ReadonlyMap<string, DirtyPathEntry>;
  readonly mirror: SnapshotMirror;
  readonly postIdx: ReadonlyMap<string, string>;
  readonly headMirror: ReadonlyMap<string, { readonly oid: string; readonly blob: Buffer | null }> | undefined;
  readonly idxLock: () => boolean;
  readonly execRetry: (args: readonly string[]) => Promise<ExecGitResult>;
  readonly attrsTrusted: (rel: string) => Promise<boolean>;
}

function readGitBlob(realRoot: string, oid: string): Promise<Buffer | null> {
  return new Promise((res) => {
    execFile(
      'git',
      [...HARDENED_PREFIX, 'cat-file', 'blob', oid],
      {
        cwd: realRoot,
        env: { ...sanitizeChildEnv(), GIT_ATTR_NOSYSTEM: '1' },
        timeout: 15_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'buffer',
      },
      (err, out) => res(err ? null : out),
    );
  });
}

function atomicWriteFile(fp: string, bytes: Buffer, mode: number): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  try {
    if (fs.lstatSync(fp).isDirectory()) fs.rmSync(fp, { recursive: true, force: true });
  } catch {
    // absent
  }
  const tmp = path.join(path.dirname(fp), `.berry-rb-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    fs.writeFileSync(tmp, bytes, { mode });
    fs.renameSync(tmp, fp);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function clearNonDirAncestors(realRoot: string, rel: string, unlink: boolean): boolean {
  let cur = realRoot;
  for (const seg of rel.split('/').slice(0, -1)) {
    cur = path.join(cur, seg);
    try {
      if (!fs.lstatSync(cur).isDirectory()) {
        if (!unlink) return true;
        fs.unlinkSync(cur);
      }
    } catch {
      break;
    }
  }
  return false;
}

function isInvalidRelPath(rel: string): boolean {
  return !rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel);
}

function pickRestoreSnap(rel: string, mirror: SnapshotMirror): FileSnap | null {
  const preDirty = mirror.dirty.get(rel)?.snap;
  if (preDirty?.existed && (preDirty.bytes !== null || preDirty.linkTarget !== null)) return preDirty;
  const preProt = mirror.protectedStates.get(rel);
  if (preProt?.existed && (preProt.bytes !== null || preProt.linkTarget !== null) && !mirror.dirty.has(rel)) {
    return preProt;
  }
  return null;
}

function parseCheckAttrOutput(s: string, attrPaths: readonly string[]): Map<string, Map<string, string>> | null {
  const t = s.split('\0');
  const m = new Map<string, Map<string, string>>();
  let i = 0;
  for (const p of attrPaths) {
    const a = new Map<string, string>();
    for (const n of ATTR_NAMES) {
      if (i + 2 >= t.length || t[i] !== p || t[i + 1] !== n) return null;
      a.set(n, t[i + 2] as string);
      i += 3;
    }
    m.set(p, a);
  }
  return m;
}

function createAttrsTrustedChecker(realRoot: string, attrPaths: readonly string[]): (rel: string) => Promise<boolean> {
  let views: { readonly wt: Map<string, Map<string, string>>; readonly head: Map<string, Map<string, string>> } | null | undefined;
  return async (rel: string): Promise<boolean> => {
    if (views === undefined) {
      const input = attrPaths.length > 0 ? `${attrPaths.join('\0')}\0` : null;
      const query = async (src?: string): Promise<Map<string, Map<string, string>> | null> => {
        if (input === null) return new Map();
        const args = ['check-attr', '-z', '--stdin', ...(src ? [`--source=${src}`] : []), ...ATTR_NAMES];
        const r = await execHardenedGit(realRoot, args, { input, maxBuffer: 64 * 1024 * 1024 });
        return r.exitCode === 0 ? parseCheckAttrOutput(r.stdout, attrPaths) : null;
      };
      const [wt, head] = await Promise.all([query(), query('HEAD')]);
      views = wt !== null && head !== null ? { wt, head } : null;
    }
    const a = views?.wt.get(rel);
    const b = views?.head.get(rel);
    return a !== undefined && b !== undefined && a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
  };
}

async function restoreIndexEntry(
  ctx: RollbackContext,
  rel: string,
  preIdx: string | undefined,
  curIdx: string | undefined,
  staged: boolean,
): Promise<boolean> {
  if (preIdx === curIdx && (!staged || preIdx !== undefined)) return true;
  if (preIdx === undefined) {
    return (await ctx.execRetry(['--literal-pathspecs', 'reset', 'HEAD', '--', rel])).exitCode === 0;
  }
  const [mI, hI] = preIdx.split(',');
  const args =
    mI === '000000'
      ? ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--ignore-unmatch', '--', rel]
      : ['update-index', '--add', '--cacheinfo', mI!, hI!, rel];
  return (await ctx.execRetry(args)).exitCode === 0;
}

async function rollbackGitlinkEntry(realRoot: string, rel: string, fullPath: string, glOid: string): Promise<boolean> {
  clearNonDirAncestors(realRoot, rel, true);
  const { modRoot, byPath } = await loadSubmoduleMeta(realRoot);
  const { modDir, inMods, okPtr } = inspectSubmodulePtr(realRoot, rel, modRoot, byPath);
  if (inMods && !okPtr) {
    fs.rmSync(fullPath, { recursive: true, force: true });
    fs.mkdirSync(fullPath, { recursive: true });
    fs.writeFileSync(path.join(fullPath, '.git'), `gitdir: ${normalizePosixPath(path.relative(fullPath, modDir))}\n`);
  }
  if (!modDir) {
    fs.rmSync(fullPath, { recursive: true, force: true });
    fs.mkdirSync(fullPath, { recursive: true });
    return true;
  }
  const r = await execHardenedGit(fullPath, ['--git-dir', modDir, '--work-tree', fullPath, 'reset', '--hard', glOid]);
  if (r.exitCode !== 0) return false;
  await execHardenedGit(fullPath, ['--git-dir', modDir, '--work-tree', fullPath, 'clean', '-fdx']);
  return true;
}

async function rollbackHeadBlobEntry(
  ctx: RollbackContext,
  rel: string,
  fullPath: string,
  modeStr: string,
  oid: string,
): Promise<boolean> {
  // W88 / W90：非符号链接走 checkout 或 index.lock 下的免索引 blob 原子复原。
  clearNonDirAncestors(ctx.realRoot, rel, true);
  if (modeStr === '120000') {
    const blob = await readGitBlob(ctx.realRoot, oid);
    if (blob !== null) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.symlinkSync(blob.toString('utf8'), fullPath);
      return true;
    }
    fs.rmSync(fullPath, { recursive: true, force: true });
    return (await ctx.execRetry(['--literal-pathspecs', 'checkout', 'HEAD', '--', rel])).exitCode === 0;
  }
  const locked = ctx.idxLock();
  const hit = locked ? ctx.headMirror?.get(rel) : undefined;
  const blob = locked ? ((hit && hit.oid === oid ? hit.blob : null) ?? (await readGitBlob(ctx.realRoot, oid))) : null;
  if (blob !== null) {
    clearNonDirAncestors(ctx.realRoot, rel, true);
    atomicWriteFile(fullPath, blob, modeStr === '100755' ? 0o755 : 0o644);
    return true;
  }
  if (!(await ctx.attrsTrusted(rel))) return false;
  fs.rmSync(fullPath, { recursive: true, force: true });
  return (await ctx.execRetry(['--literal-pathspecs', 'checkout', 'HEAD', '--', rel])).exitCode === 0;
}

async function rollbackFallbackCheckout(ctx: RollbackContext, rel: string, fullPath: string): Promise<boolean> {
  const preDirty = ctx.mirror.dirty.get(rel)?.snap;
  const preProt = ctx.mirror.protectedStates.get(rel);
  if (preDirty?.existed || preProt?.existed) clearNonDirAncestors(ctx.realRoot, rel, true);
  if (!clearNonDirAncestors(ctx.realRoot, rel, false)) {
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isSymbolicLink() || st.isDirectory() || (st.isFile() && st.nlink > 1)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
  const checkoutOk =
    (await ctx.attrsTrusted(rel)) && (await ctx.execRetry(['--literal-pathspecs', 'checkout', '--', rel])).exitCode === 0;
  if (checkoutOk) return true;
  if (!preDirty?.existed && !preProt?.existed && !clearNonDirAncestors(ctx.realRoot, rel, false)) {
    fs.rmSync(fullPath, { recursive: true, force: true });
    return true;
  }
  return false;
}

async function rollbackFromGitHead(ctx: RollbackContext, rel: string, fullPath: string, staged: boolean): Promise<boolean> {
  const preIdx = ctx.mirror.indexEntries.get(rel);
  const curIdx = ctx.postIdx.get(rel);
  let ok = true;
  if (!(ctx.idxLock() && !staged && preIdx === curIdx)) {
    if (!(await restoreIndexEntry(ctx, rel, preIdx, curIdx, staged))) ok = false;
  }
  const ls = (await execHardenedGit(ctx.realRoot, ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', rel])).stdout;
  const gl = /^160000 commit ([0-9a-f]{40,64})\t/i.exec(ls)?.[1];
  const bm = !gl && !ctx.mirror.dirty.has(rel) ? /^(100644|100755|120000)\s+blob\s+([0-9a-f]{40,64})\t/i.exec(ls) : null;
  if (gl) {
    if (!(await rollbackGitlinkEntry(ctx.realRoot, rel, fullPath, gl))) ok = false;
    return ok;
  }
  if (bm) {
    if (!(await rollbackHeadBlobEntry(ctx, rel, fullPath, bm[1]!, bm[2]!))) ok = false;
    return ok;
  }
  if (!(await rollbackFallbackCheckout(ctx, rel, fullPath))) ok = false;
  return ok;
}

async function rollbackSinglePath(ctx: RollbackContext, rel: string): Promise<boolean> {
  const fullPath = path.join(ctx.realRoot, rel);
  const post = ctx.postDirty.get(rel);
  const preDirty = ctx.mirror.dirty.get(rel)?.snap;
  const staged = Boolean(post && !post.untracked && post.status[0] !== '.');
  const restoreSnap = pickRestoreSnap(rel, ctx.mirror);

  if (post?.untracked && !ctx.mirror.dirty.has(rel) && !ctx.postIdx.has(rel)) {
    if (clearNonDirAncestors(ctx.realRoot, rel, false)) return false;
    fs.rmSync(fullPath, { recursive: true, force: true });
    return true;
  }
  if (restoreSnap) {
    let ok = true;
    if (!(await restoreIndexEntry(ctx, rel, ctx.mirror.indexEntries.get(rel), ctx.postIdx.get(rel), staged))) ok = false;
    clearNonDirAncestors(ctx.realRoot, rel, true);
    if (restoreSnap.linkTarget !== null) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.symlinkSync(restoreSnap.linkTarget, fullPath);
    } else {
      atomicWriteFile(fullPath, restoreSnap.bytes as Buffer, restoreSnap.mode);
    }
    return ok;
  }
  if (preDirty?.skippedTooLarge) {
    // P1-5：> maxMirrorBytes 的预派发工作树字节未镜像；失败关闭：保留现场并交由 human 处理。
    return false;
  }
  return rollbackFromGitHead(ctx, rel, fullPath, staged);
}

export async function rollbackUnauthorizedPaths(
  realRoot: string,
  unauthorized: ReadonlySet<string>,
  postDirty: ReadonlyMap<string, DirtyPathEntry>,
  mirror: SnapshotMirror,
  postIdx: ReadonlyMap<string, string>,
): Promise<RollbackResult> {
  const rolledBack: string[] = [];
  const failed: string[] = [];
  const preserved: string[] = [];
  // W87-01 / W89-F1 / W92-P1-1：仅基线已在场的 merge/sequencer 状态才能触发 UU 保留门。
  const mergeState = mirror.markers.size > 0;
  const sequencerBaseline = MARKER_DIRS.some((k) => mirror.markers.has(k));
  const shouldPreserveConflict = (rel: string): boolean => {
    if (!mergeState) return false;
    const preSt = mirror.dirty.get(rel)?.entry.status ?? '';
    const postSt = postDirty.get(rel)?.status ?? '';
    return UNMERGED_STATUS_RE.test(preSt) || (sequencerBaseline && UNMERGED_STATUS_RE.test(postSt));
  };

  let idxLocked: boolean | null = null;
  const computeIdxLock = (): boolean => {
    try {
      const h = inspectGitHead(realRoot);
      if (h.ok && fs.existsSync(path.join(h.gitDir, 'index.lock'))) return true;
    } catch {
      // fall through
    }
    try {
      return fs.existsSync(path.join(realRoot, '.git', 'index.lock'));
    } catch {
      return false;
    }
  };
  let retryBudget = 8;
  const execRetry = async (args: readonly string[]): Promise<ExecGitResult> => {
    let r = await execHardenedGit(realRoot, args);
    for (let i = 1; i <= 5 && retryBudget > 0 && r.exitCode !== 0 && /index\.lock/i.test(r.stderr); i += 1) {
      retryBudget -= 1;
      await new Promise((res) => setTimeout(res, i * 30));
      r = await execHardenedGit(realRoot, args);
    }
    return r;
  };

  const isPureNewUntracked = (rel: string): boolean =>
    postDirty.get(rel)?.untracked === true && !mirror.dirty.has(rel) && !postIdx.has(rel);
  const ordered = [...unauthorized].sort(
    (a, b) => (isPureNewUntracked(a) ? 0 : 1) - (isPureNewUntracked(b) ? 0 : 1) || (a < b ? -1 : a > b ? 1 : 0),
  );
  // W94-A4/W95-perf：只对可能走 checkout 的路径批量执行 check-attr -z --stdin。
  const attrPaths = ordered.filter(
    (rel) =>
      !isInvalidRelPath(rel) &&
      !shouldPreserveConflict(rel) &&
      !isPureNewUntracked(rel) &&
      pickRestoreSnap(rel, mirror) === null &&
      !mirror.dirty.get(rel)?.snap.skippedTooLarge,
  );
  const ctx: RollbackContext = {
    realRoot,
    postDirty,
    mirror,
    postIdx,
    headMirror: HEAD_BLOB_MIRRORS.get(realRoot)?.entries,
    idxLock: () => (idxLocked ??= computeIdxLock()),
    execRetry,
    attrsTrusted: createAttrsTrustedChecker(realRoot, attrPaths),
  };

  for (const rel of ordered) {
    if (isInvalidRelPath(rel)) continue;
    if (shouldPreserveConflict(rel)) {
      preserved.push(rel);
      continue;
    }
    let ok = true;
    try {
      ok = await rollbackSinglePath(ctx, rel);
    } catch {
      ok = false;
    }
    (ok ? rolledBack : failed).push(rel);
  }
  return { rolledBack: rolledBack.sort(), failed: failed.sort(), preserved: preserved.sort() };
}
