/**
 * 未授权写入原子回滚引擎（Layer 1，零 DSH 依赖）。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateWrite, normalizePosixPath } from '@berrycode/core';
import {
  execHardenedGit,
  gitPathKey,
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
import type { WorktreeAdminFingerprint } from './git-workspace.js';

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
  /** R4-G1/F7：派发前解析出的 HEAD oid；派发内 HEAD 被 commit / reset 移动后，回滚仍以该树为准。 */
  readonly headOid?: string;
  /** R4-G3：`<commonDir>/worktrees` 管理目录指纹（fingerprint null = 遍历超预算，失败关闭）；派发内变化 = 控制面篡改。 */
  readonly worktreeAdmin?: WorktreeAdminFingerprint;
  /** R7：派发前 `<commonDir>/modules` 下的子模块管理目录名；undefined = 不可读（失败关闭：派发后新增目录不清理，留给人工）。 */
  readonly submoduleAdmin?: ReadonlySet<string>;
  /** R8：派发前本地配置 `submodule.<name>.url`（name → url）；undefined = 不可读（失败关闭：派发内改写不恢复、新增不清理，留给人工）。 */
  readonly submoduleUrls?: ReadonlyMap<string, string>;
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
  /** 回滚依据的树：派发前 HEAD（派发内 HEAD 可能已被移动）。 */
  readonly treeRef: string;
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

/** `git check-attr --source=<tree>` 自 git 2.40 起提供；更老的 git（Debian bookworm 2.39 / Ubuntu 22.04 2.34）以 129 `unknown option` 拒绝。 */
const CHECK_ATTR_SOURCE_UNSUPPORTED_RE = /unknown option|unrecognized option|usage: git check-attr/i;

/**
 * W96-L1：HEAD 树属性视图的可移植等价物——用临时索引 `read-tree HEAD` 后 `check-attr --cached`。
 * 不碰真实工作区与索引（GIT_INDEX_FILE 指向仓外临时文件，用后即删），语义与 `--source=HEAD` 一致：
 * 属性只取自该树内的 .gitattributes。
 */
async function headAttrsViewViaTempIndex(
  realRoot: string,
  attrPaths: readonly string[],
  input: string,
): Promise<Map<string, Map<string, string>> | null> {
  const tmpIndex = path.join(os.tmpdir(), `.berry-attr-${process.pid}-${randomUUID().slice(0, 8)}`);
  const opts = { indexFile: tmpIndex, maxBuffer: 64 * 1024 * 1024 };
  try {
    const rt = await execHardenedGit(realRoot, ['read-tree', 'HEAD'], opts);
    if (rt.exitCode !== 0) return null;
    const r = await execHardenedGit(realRoot, ['check-attr', '-z', '--cached', '--stdin', ...ATTR_NAMES], { ...opts, input });
    return r.exitCode === 0 ? parseCheckAttrOutput(r.stdout, attrPaths) : null;
  } finally {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(`${tmpIndex}.lock`, { force: true });
  }
}

/** HEAD 视图固定按字面 `HEAD` 查询：门比较的是工作区与当前 HEAD 的 .gitattributes 是否一致（契约由 evals 钉死）。 */
function createAttrsTrustedChecker(realRoot: string, attrPaths: readonly string[]): (rel: string) => Promise<boolean> {
  let views: { readonly wt: Map<string, Map<string, string>>; readonly head: Map<string, Map<string, string>> } | null | undefined;
  return async (rel: string): Promise<boolean> => {
    if (views === undefined) {
      const input = attrPaths.length > 0 ? `${attrPaths.join('\0')}\0` : null;
      const query = async (args: readonly string[]): Promise<ExecGitResult> =>
        input === null ? Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }) : execHardenedGit(realRoot, args, { input, maxBuffer: 64 * 1024 * 1024 });
      const parse = (r: ExecGitResult): Map<string, Map<string, string>> | null => (r.exitCode === 0 ? parseCheckAttrOutput(r.stdout, attrPaths) : null);
      const wtArgs = ['check-attr', '-z', '--stdin', ...ATTR_NAMES];
      const [wtR, headR] = await Promise.all([query(wtArgs), query([...wtArgs, '--source=HEAD'])]);
      const wt = parse(wtR);
      const sourceUnsupported = headR.exitCode !== 0 && CHECK_ATTR_SOURCE_UNSUPPORTED_RE.test(headR.stderr);
      // 老 git 不认 --source（129 + usage 文案）：退到临时索引等价视图；其它非零退出（含空 stderr）保持失败关闭。
      const head =
        parse(headR) ?? (sourceUnsupported && input !== null ? await headAttrsViewViaTempIndex(realRoot, attrPaths, input) : null);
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
    return (await ctx.execRetry(['--literal-pathspecs', 'reset', ctx.treeRef, '--', rel])).exitCode === 0;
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
    return (await ctx.execRetry(['--literal-pathspecs', 'checkout', ctx.treeRef, '--', rel])).exitCode === 0;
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
  return (await ctx.execRetry(['--literal-pathspecs', 'checkout', ctx.treeRef, '--', rel])).exitCode === 0;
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
  const ls = (await execHardenedGit(ctx.realRoot, ['--literal-pathspecs', 'ls-tree', '-z', ctx.treeRef, '--', rel])).stdout;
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
  if (preIdx === undefined && !ctx.mirror.dirty.has(rel) && ls === '') {
    if (clearNonDirAncestors(ctx.realRoot, rel, false)) return false;
    const rmArgs = ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--ignore-unmatch', '--', rel];
    if ((await ctx.execRetry(rmArgs)).exitCode !== 0) ok = false;
    fs.rmSync(fullPath, { recursive: true, force: true });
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
    treeRef: mirror.headOid ?? 'HEAD',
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

/* ------------------------------------------------------------------ F7：派发内 commit 的守卫式撤销 ------------------------------------------- */

export interface PendingGitUndoRecord {
  /** 派发前解析出的 HEAD（mirror.headOid）。 */
  readonly capturedHead: string;
  /** 派发内产生的 commit（当前 HEAD）。 */
  readonly head: string;
  /** 新 HEAD 树里仍含越权改动（锁定 / 禁区）的仓内相对路径。 */
  readonly offenders: readonly string[];
  readonly reason: string;
}

export type GitUndoOutcome =
  | { readonly ok: true; readonly undoneHead: string; readonly restoredIndex: readonly string[] }
  | { readonly ok: false; readonly reason: string };

const GIT_OID_RE = /^[0-9a-f]{40,64}$/;
/** 记录落在既有 `checkpoint` 事件族（events.kind 有 CHECK 约束，新增 kind 需 sqlite-store 迁移）；payload.action 区分。 */
export const PENDING_GIT_UNDO_EVENT = 'checkpoint';
export const PENDING_GIT_UNDO_ACTION = 'pending_git_undo';
export const PENDING_GIT_UNDO_RESOLVED_ACTION = 'pending_git_undo_resolved';
/** R7：派发内 HEAD 被移到非直接子提交（`reset --hard <other>` / rebase / detach）——只记录，HEAD 永不自动搬回。 */
export const PENDING_GIT_HEAD_RESTORE_ACTION = 'pending_git_head_restore';

async function gitLines(realRoot: string, args: readonly string[]): Promise<readonly string[] | null> {
  const r = await execHardenedGit(realRoot, args);
  return r.exitCode === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : null;
}

/** 两个提交树之间有差异的仓内相对路径（统一成 gitPathKey 比较键；`--literal-pathspecs` 不让路径被当成通配）。 */
async function committedDiffPaths(realRoot: string, from: string, to: string): Promise<readonly string[] | null> {
  const r = await execHardenedGit(realRoot, ['--literal-pathspecs', 'diff', '--name-only', '-z', from, to, '--']);
  return r.exitCode === 0 ? r.stdout.split('\0').filter(Boolean).map((p) => gitPathKey(p)) : null;
}

/** 不依赖租约 / 状态的越权判定：R1、越界、活跃 NG 禁区、锁定测试与闭包。两侧路径都过 gitPathKey 再比较。 */
function committedOffenders(
  realRoot: string,
  paths: readonly string[],
  policy: Readonly<{ readonly lockedPaths: readonly string[]; readonly forbiddenGlobs: readonly string[]; readonly dshHome: string; readonly homeDir: string }>,
): readonly string[] {
  const fw = evaluateWrite(
    { paths: paths.map((p) => path.join(realRoot, p)), tool: 'pending-git-undo' },
    {
      repoRoot: realRoot,
      dshHome: policy.dshHome,
      homeDir: policy.homeDir,
      lockedTestPaths: policy.lockedPaths,
      lockedClosurePaths: [],
      forbiddenGlobs: policy.forbiddenGlobs,
    },
  );
  const bad = new Set(fw.violations.map((v) => gitPathKey(path.relative(realRoot, v.path))));
  return paths.filter((p) => bad.has(gitPathKey(p)));
}

/**
 * F7：派发把 HEAD 移到了 capturedHead 的**直接子提交**，且新树仍含锁定 / 禁区改动 → 生成可撤销记录。
 * HEAD 未动、不是直接子提交（rebase / reset --hard 到更远的提交）、或提交树干净（只含租约内改动）→ null。
 */
export async function inspectCommittedOffenders(
  realRoot: string,
  capturedHead: string | undefined,
  head: string | undefined,
  policy: Readonly<{ readonly lockedPaths: readonly string[]; readonly forbiddenGlobs: readonly string[]; readonly dshHome: string; readonly homeDir: string }>,
): Promise<PendingGitUndoRecord | null> {
  if (!capturedHead || !head || !GIT_OID_RE.test(capturedHead) || !GIT_OID_RE.test(head) || capturedHead === head) return null;
  const parent = await gitLines(realRoot, ['rev-parse', '--verify', `${head}^`]);
  if (!parent || parent[0] !== capturedHead) return null;
  const changed = await committedDiffPaths(realRoot, capturedHead, head);
  if (!changed) return null;
  const offenders = committedOffenders(realRoot, changed, policy);
  if (offenders.length === 0) return null;
  return {
    capturedHead,
    head,
    offenders,
    reason: `commit ${head.slice(0, 12)} made inside a dispatch carries locked/forbidden changes: ${offenders.join(', ')}`,
  };
}

/**
 * R7：派发把 HEAD 移到了 capturedHead 之外的**非直接子提交**（或不可判定为直接子提交）→ 只报不修的检查点。
 * HEAD 未动 → null；直接子提交由 F7 `inspectCommittedOffenders` 处理（可撤销记录优先，不重复记）。
 */
export function inspectHeadDisplacement(realRoot: string, capturedHead: string | undefined, head: string | undefined): PendingGitUndoRecord | null {
  if (!capturedHead || !head || !GIT_OID_RE.test(capturedHead) || !GIT_OID_RE.test(head) || capturedHead === head) return null;
  return {
    capturedHead,
    head,
    offenders: [],
    reason: `HEAD moved inside a dispatch from ${capturedHead.slice(0, 12)} to ${head.slice(0, 12)} ` +
      '(reset --hard to a non-child commit, rebase or detach); files were restored from the captured tree, HEAD is left for a human to decide',
  };
}

/**
 * F7 守卫式撤销（只由 `handleResume` 在 `berrycode rollback --reanchor` 清除 TAMPERED 之后调用）：
 * 当前 HEAD 必须仍是记录里的那个 commit、仍是 capturedHead 的直接子提交、树里仍含记录的越权改动；
 * 满足则 `git reset --soft <capturedHead>`（工作区不动）再把越权路径的暂存项对齐到 capturedHead。永不 `--hard`。
 */
export async function applyGuardedGitUndo(realRoot: string, rec: PendingGitUndoRecord): Promise<GitUndoOutcome> {
  const cur = await gitLines(realRoot, ['rev-parse', 'HEAD']);
  if (!cur || cur[0] !== rec.head) {
    return {
      ok: false,
      reason: `refused: HEAD is ${cur?.[0]?.slice(0, 12) ?? 'unknown'}, not the recorded offending commit ${rec.head.slice(0, 12)}`,
    };
  }
  const parent = await gitLines(realRoot, ['rev-parse', '--verify', `${rec.head}^`]);
  if (!parent || parent[0] !== rec.capturedHead) {
    return {
      ok: false,
      reason: `refused: ${rec.head.slice(0, 12)} is no longer a direct child of the captured HEAD ${rec.capturedHead.slice(0, 12)}`,
    };
  }
  // 树里仍含记录的越权改动：每个 offender 仍须是 capturedHead → head 之间的差异路径。
  // `changed` 已是 gitPathKey 键，offender 一侧也过同一键再比较（`./x`、`x/`、`a\b` 这类拼写不能被当成「改动已消失」）。
  const changed = await committedDiffPaths(realRoot, rec.capturedHead, rec.head);
  if (!changed || !rec.offenders.every((p) => changed.includes(gitPathKey(p)))) {
    return { ok: false, reason: `refused: the commit no longer contains the recorded offending changes (${rec.offenders.join(', ')})` };
  }
  const soft = await execHardenedGit(realRoot, ['reset', '--soft', rec.capturedHead, '--']);
  if (soft.exitCode !== 0) return { ok: false, reason: `refused: git reset --soft failed: ${soft.stderr.trim()}` };
  // 只动暂存区：越权路径回到 capturedHead 的条目；工作区文件已由对账按派发前树复原，合法的租约内改动仍留在暂存区 / 工作区。
  const idx = await execHardenedGit(realRoot, ['--literal-pathspecs', 'reset', '-q', rec.capturedHead, '--', ...rec.offenders]);
  if (idx.exitCode !== 0) return { ok: false, reason: `HEAD undone to ${rec.capturedHead} but index realignment failed: ${idx.stderr.trim()}` };
  const now = await gitLines(realRoot, ['rev-parse', 'HEAD']);
  if (!now || now[0] !== rec.capturedHead) return { ok: false, reason: `refused: HEAD did not land on ${rec.capturedHead}: ${now?.[0] ?? 'unknown'}` };
  return { ok: true, undoneHead: rec.capturedHead, restoredIndex: rec.offenders };
}
