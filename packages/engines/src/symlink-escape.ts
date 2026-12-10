/**
 * R3 红队 F1：枚举工作树内的符号链接（git mode 120000 已跟踪 + 未跟踪），判定其 realpath 是否逃出仓库
 * 或进入控制平面（$DSH_HOME/berrycode）。预存逃逸链接存在时 shell/后台写者失败关闭；对账时新出现即失败关闭。
 * 遍历有界（沿用 heavy-walk 预算），不跟随链接。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HeavyWalkBudget } from './heavy-dir-walk.js';
import { execHardenedGit, gitPathKey } from './git-exec.js';

export interface EscapingSymlinkScan {
  /** 仓内相对路径（posix），realpath 逃出仓库。 */
  readonly escaping: readonly string[];
  /** 仓内相对路径（posix），realpath 进入控制平面。 */
  readonly controlPlane: readonly string[];
  /** 超预算 / git 失败：无法证明不存在逃逸链接，调用方按失败关闭处理。 */
  readonly incomplete: boolean;
  readonly detail: string;
}

export const ESCAPING_SYMLINK_SCAN = {
  /** 单次扫描最多 lstat 的未跟踪条目数（与 heavy-walk 条目预算取小）。 */
  maxUntrackedEntries: 20_000,
  /** 每条链接 realpath 跳转上限（与 resolveSafePath 的 40 跳一致）。 */
  maxRealpathHops: 40,
} as const;

const SYMLINK_MODE_PREFIX = '120000 ';

const toPosix = (p: string): string => p.replace(/\\/g, '/');

/** realpath 并逐跳计数；超跳、断链或不可读返回 null（无法证明安全 → 调用方失败关闭）。 */
export function safeRealpathBounded(abs: string): string | null {
  let cur = path.resolve(abs);
  for (let hops = 0; hops <= ESCAPING_SYMLINK_SCAN.maxRealpathHops; hops += 1) {
    let link: string | null = null;
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) link = fs.readlinkSync(cur);
    } catch {
      return null;
    }
    if (link === null) return toPosix(fs.realpathSync.native(cur));
    cur = path.resolve(path.dirname(cur), link);
  }
  return null;
}

const underOrEqual = (p: string, root: string): boolean => p === root || p.startsWith(`${root}/`);

export interface SymlinkEscapeRoots {
  readonly realRoot: string;
  readonly realDshHome: string;
}

/**
 * 判定一条仓内符号链接的归宿：`escape`（realpath 出仓）、`control_plane`（进入 $DSH_HOME/berrycode）、
 * `ok`，或 `unknown`（realpath 不可判定）。
 */
export function classifySymlinkEscape(absLink: string, roots: SymlinkEscapeRoots): 'escape' | 'control_plane' | 'ok' | 'unknown' {
  const real = safeRealpathBounded(absLink);
  if (real === null) return 'unknown';
  if (underOrEqual(real, `${roots.realDshHome}/berrycode`)) return 'control_plane';
  if (!underOrEqual(real, roots.realRoot)) return 'escape';
  return 'ok';
}

interface CandidateLink {
  readonly rel: string;
  readonly abs: string;
}

async function collectSymlinkCandidates(
  realRoot: string,
  budget: HeavyWalkBudget,
  incomplete: (detail: string) => void,
): Promise<CandidateLink[]> {
  const out: CandidateLink[] = [];
  const deadline = Date.now() + budget.maxMs;
  const [tracked, untracked] = await Promise.all([
    execHardenedGit(realRoot, ['--literal-pathspecs', 'ls-files', '-s', '-z'], { timeoutMs: 5000 }),
    execHardenedGit(realRoot, ['--literal-pathspecs', 'ls-files', '-o', '--exclude-standard', '-z'], { timeoutMs: 5000 }),
  ]);
  if (tracked.exitCode !== 0) incomplete(`git ls-files -s failed (exit ${tracked.exitCode})`);
  for (const rec of tracked.stdout.split('\0')) {
    if (!rec.startsWith(SYMLINK_MODE_PREFIX)) continue;
    const tab = rec.indexOf('\t');
    if (tab > 0) {
      const rel = rec.slice(tab + 1);
      out.push({ rel: gitPathKey(rel), abs: path.join(realRoot, rel) });
    }
    if (out.length > budget.maxEntries) {
      incomplete(`tracked symlink listing exceeded ${budget.maxEntries} entries`);
      break;
    }
  }
  if (untracked.exitCode !== 0) incomplete(`git ls-files -o failed (exit ${untracked.exitCode})`);
  let seen = 0;
  for (const rel of untracked.stdout.split('\0')) {
    if (!rel) continue;
    seen += 1;
    if (seen > Math.min(budget.maxEntries, ESCAPING_SYMLINK_SCAN.maxUntrackedEntries)) {
      incomplete(`untracked listing exceeded ${ESCAPING_SYMLINK_SCAN.maxUntrackedEntries} entries`);
      break;
    }
    if (Date.now() > deadline) {
      incomplete('symlink scan exceeded time budget');
      break;
    }
    const abs = path.join(realRoot, rel);
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) out.push({ rel: gitPathKey(rel), abs });
    } catch {
      // 并发删除：忽略
    }
  }
  return out;
}

/** 枚举仓内逃逸 / 进控制平面的符号链接；任何不可判定项都令 incomplete=true（调用方失败关闭）。 */
export async function scanEscapingSymlinks(
  repoRoot: string,
  realDshHome: string,
  budget: HeavyWalkBudget,
): Promise<EscapingSymlinkScan> {
  const realRoot = safeRealpathBounded(repoRoot);
  if (realRoot === null) return { escaping: [], controlPlane: [], incomplete: true, detail: 'repo root realpath unavailable' };
  const roots: SymlinkEscapeRoots = { realRoot, realDshHome };
  let detail = '';
  const incomplete = (d: string): void => {
    detail = detail || d;
  };
  const candidates = await collectSymlinkCandidates(realRoot, budget, incomplete);
  const escaping: string[] = [];
  const controlPlane: string[] = [];
  for (const c of candidates) {
    const kind = classifySymlinkEscape(c.abs, roots);
    if (kind === 'escape') escaping.push(c.rel);
    else if (kind === 'control_plane') controlPlane.push(c.rel);
    else if (kind === 'unknown') incomplete(`symlink ${c.rel}: realpath undecidable (dangling or too many hops)`);
  }
  const uniq = (xs: readonly string[]): string[] => [...new Set(xs)].sort();
  return { escaping: uniq(escaping), controlPlane: uniq(controlPlane), incomplete: Boolean(detail), detail };
}

export function describeEscapingSymlinks(scan: EscapingSymlinkScan): string {
  if (scan.incomplete) return `symlink escape scan incomplete (fail-closed): ${scan.detail}`;
  const parts = [
    ...scan.escaping.slice(0, 5).map((p) => `${p} -> outside repo`),
    ...scan.controlPlane.slice(0, 5).map((p) => `${p} -> control plane`),
  ];
  return parts.join('; ');
}

export interface TrackedInodeScan {
  readonly inodes: ReadonlySet<string>;
  readonly incomplete: boolean;
}

/** R3-F2：已跟踪（索引内）文件的 `dev:ino` 集合；git 失败或超预算即 incomplete（调用方失败关闭）。 */
export async function listTrackedInodes(
  repoRoot: string,
  budget: HeavyWalkBudget,
  exclude?: ReadonlySet<string>,
): Promise<TrackedInodeScan> {
  const realRoot = safeRealpathBounded(repoRoot);
  if (realRoot === null) return { inodes: new Set(), incomplete: true };
  const res = await execHardenedGit(realRoot, ['--literal-pathspecs', 'ls-files', '-z'], { timeoutMs: 5000 });
  if (res.exitCode !== 0) return { inodes: new Set(), incomplete: true };
  const inodes = new Set<string>();
  let count = 0;
  const deadline = Date.now() + budget.maxMs;
  for (const rel of res.stdout.split('\0')) {
    if (!rel) continue;
    count += 1;
    if (count > budget.maxEntries || Date.now() > deadline) return { inodes, incomplete: true };
    if (exclude?.has(gitPathKey(rel))) continue;
    try {
      const st = fs.lstatSync(path.join(realRoot, rel));
      if (st.isFile() && st.ino) inodes.add(`${st.dev}:${st.ino}`);
    } catch {
      // 已删除但仍在索引：无 inode，不加入
    }
  }
  return { inodes, incomplete: false };
}

export const isHardlinkOutsideInodes = (st: fs.Stats, baseInodes: ReadonlySet<string> | undefined): boolean =>
  st.isFile() && st.nlink > 1 && !(baseInodes && st.ino && baseInodes.has(`${st.dev}:${st.ino}`));
