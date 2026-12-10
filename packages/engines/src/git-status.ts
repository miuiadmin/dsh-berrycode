/**
 * Git 控制面完整性校验与 O(dirty) 脏树/子模块状态枚举（Layer 1，零 DSH 依赖）。
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizePosixPath, type GitControlPlaneCheck } from '@berrycode/core';
import {
  type ExecGitResult,
  execHardenedGit,
  GitStatusUnavailableError,
  HEAVY_IGNORED_DIRS,
  IGNORED_CACHE_RE,
  inspectGitHead,
  MAX_IGNORED_WALK_FILES,
  MAX_SECURITY_IGNORED_FILES,
  parseSparseCone,
  realAbs,
  resolveSafePath,
  scanIndexClean,
  SECURITY_IGNORED_RE,
  sha256,
  type DirtyPathEntry,
} from './git-exec.js';
import { boundedSet } from './internal.js';

export interface DirtyListDetails {
  readonly dirty: readonly DirtyPathEntry[];
  readonly gitlinks: ReadonlySet<string>;
  readonly indexEntries: ReadonlyMap<string, string>;
  readonly renames: ReadonlyMap<string, string>;
  readonly ignoredTruncated: boolean;
  readonly heavyDirs: ReadonlyMap<string, string>;
}

/**
 * 控制面摘要只对安全相关的 Git 配置键取哈希：并发 `git fetch` / `branch --set-upstream-to` / `worktree` 产生的
 * `[branch]` / `[user]` 等噪声不应把只读派发判成 CONTROL_PLANE_TAMPERED；而 hooksPath/fsmonitor/filter/include/
 * credential/remote url 等可改变执行链或凭据流向的键仍然纳入摘要。
 */
const SECURITY_CONFIG_KEY_RE =
  /^(?:core\.(?:hookspath|fsmonitor|excludesfile|attributesfile|worktree|sshcommand|gitproxy|askpass|splitindex|repositoryformatversion|bare|autocrlf|eol|safecrlf|symlinks|filemode|ignorecase|sparsecheckout|sparsecheckoutcone)|extensions\.(?:worktreeconfig|preciousobjects|objectformat|refstorage|compatobjectformat)|filter\..*|credential\..*|include(?:if)?\..*|url\..*|http\..*|safe\.directory|protocol\..*|submodule\..*\.(?:url|update|path)|remote\..*\.(?:url|pushurl|proxy|promisor|partialclonefilter)|alias\..*|diff\..*\.command|diff\.external|pager\..*|sequence\.editor|gpg\..*|commit\.gpgsign|tag\.gpgsign)$/i;

/** W87-04：config 安全视图 / 对象库缓存健康判定按 (path,mtime,size) 签名记忆化——未变更控制面不再每次派发重复 spawn git（稳态 <3ms）。 */
const CONFIG_VIEW_CACHE = new Map<
  string,
  { readonly sig: string; readonly cfg: string; readonly wt: string | null; readonly targets: readonly string[] }
>();
/** P0-2：用户/系统级 git config（filter.* 驱动 rollback 的 checkout/reset）同样纳入摘要；按文件签名缓存，稳态零 spawn。 */
const GLOBAL_CONFIG_CACHE = new Map<string, { readonly sig: string; readonly view: string; readonly targets: readonly string[] }>();
const CACHE_HEALTH_CACHE = new Map<string, { readonly sig: string; readonly ok: boolean }>();
const HEAD_GITLINKS_CACHE = new Map<string, ReadonlyMap<string, string>>();
const SUBMOD_PATH_CACHE = new Map<string, ReadonlyMap<string, string>>();

function canonicalSecurityConfig(raw: Buffer): string {
  const out: string[] = [];
  let section = '';
  for (const rawLine of raw.toString('utf8').split(/\r?\n/)) {
    const line = rawLine.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const sm = /^\[([^\]\s]+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (sm) {
      section = sm[2] !== undefined ? `${sm[1]!.toLowerCase()}.${sm[2]!.toLowerCase()}` : sm[1]!.toLowerCase();
      continue;
    }
    const kv = /^([A-Za-z0-9][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = `${section}.${kv[1]!.toLowerCase()}`;
    if (SECURITY_CONFIG_KEY_RE.test(key)) out.push(`${key}=${kv[2]!.trim()}`);
  }
  return out.sort().join('\n');
}

/** W86-03：以 git 自身解析器（--local --list --null --includes）为准取安全配置视图，忠实涵盖 include/续行/转义/无值布尔；git 调用失败时回退原始字节解析（失败关闭）。 */
function securityConfigFromGit(stdout: string): string {
  const out: string[] = [];
  for (const rec of stdout.split('\0')) {
    if (!rec) continue;
    const nl = rec.indexOf('\n');
    const key = (nl < 0 ? rec : rec.slice(0, nl)).toLowerCase();
    if (SECURITY_CONFIG_KEY_RE.test(key)) out.push(`${key}=${nl < 0 ? 'true' : rec.slice(nl + 1)}`);
  }
  return out.sort().join('\n');
}

const fileSig = (fp: string): string => {
  try {
    const st = fs.lstatSync(fp);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return 'absent';
  }
};

const sigOf = (paths: readonly string[]): string => paths.map((p) => `${p}=${fileSig(p)}`).join('|');

const includeTargetsOf = (view: string, base: string): string[] => {
  const out: string[] = [];
  for (const line of view.split('\n')) {
    const m = /^include(?:if\..+)?\.path=(.+)$/.exec(line);
    if (!m) continue;
    const v = m[1]!;
    out.push(v.startsWith('~/') ? path.join(process.env.HOME ?? '/', v.slice(2)) : path.resolve(base, v));
  }
  return out;
};

function hashOptionalFile(h: ReturnType<typeof createHash>, tag: string, fp: string): void {
  h.update(`${tag}\0`);
  try {
    const st = fs.lstatSync(fp);
    if (st.isSymbolicLink()) h.update(`L:${fs.readlinkSync(fp)}\0`);
    else if (st.isFile()) h.update(`F:${sha256(fs.readFileSync(fp))}\0`);
    else h.update('D\0');
  } catch {
    h.update('<absent>\0');
  }
}

async function loadLocalConfigView(
  repoRoot: string,
  gitDir: string,
  commonDir: string,
  configRaw: Buffer,
): Promise<{ readonly cfg: string; readonly wt: string | null; readonly targets: readonly string[] }> {
  // W87-03/04：git 解析器安全视图（300ms 紧预算，超时失败关闭回退原始字节解析）按 config/config.worktree/include 目标签名缓存；worktreeConfig=true 时另取 --worktree --includes 视图使 worktree include 目标可见。
  const cfgPath = path.join(commonDir, 'config');
  const wtPath = path.join(gitDir, 'config.worktree');
  const ck = realAbs(gitDir);
  const cached = CONFIG_VIEW_CACHE.get(ck);
  if (cached && cached.sig === sigOf([cfgPath, wtPath, ...cached.targets])) return cached;

  const cfgList = await execHardenedGit(repoRoot, ['config', '--local', '--list', '--null', '--includes'], { timeoutMs: 300 });
  const cfg = cfgList.exitCode === 0 ? securityConfigFromGit(cfgList.stdout) : canonicalSecurityConfig(configRaw);
  let wt: string | null = null;
  if (/(?:^|\n)extensions\.worktreeconfig=(?:true|yes|on|1)(?:\n|$)/i.test(cfg)) {
    const wtList = await execHardenedGit(repoRoot, ['config', '--worktree', '--list', '--null', '--includes'], { timeoutMs: 300 });
    let wtRaw = Buffer.alloc(0);
    try {
      wtRaw = fs.readFileSync(wtPath);
    } catch {
      // absent
    }
    wt = wtList.exitCode === 0 ? securityConfigFromGit(wtList.stdout) : canonicalSecurityConfig(wtRaw);
  }
  const targets = [...includeTargetsOf(cfg, commonDir), ...(wt === null ? [] : includeTargetsOf(wt, gitDir))];
  const sig = sigOf([cfgPath, wtPath, ...targets]);
  const view = { sig, cfg, wt, targets };
  if (sigOf([cfgPath, wtPath, ...targets]) === sig) boundedSet(CONFIG_VIEW_CACHE, ck, view, 64);
  return view;
}

async function loadGlobalConfigView(repoRoot: string): Promise<string> {
  // P0-2 / W94-A1/A3/A6：`--global` 在 ~/.gitconfig 存在时静默漏掉 XDG config，系统路径也随安装前缀变化。
  const gHome = process.env.HOME ?? '/';
  const varPaths = async (v: string): Promise<string[]> => {
    const r = await execHardenedGit(repoRoot, ['var', v], { timeoutMs: 300 });
    return r.exitCode === 0 ? r.stdout.split('\n').map((x) => x.trim()).filter(Boolean) : [];
  };
  const resolvedCfg = [...(await varPaths('GIT_CONFIG_GLOBAL')), ...(await varPaths('GIT_CONFIG_SYSTEM'))];
  const gPaths = [
    ...new Set([...resolvedCfg, path.join(gHome, '.gitconfig'), path.join(gHome, '.config', 'git', 'config'), '/etc/gitconfig']),
  ];
  const gk = `global:${resolvedCfg.join('|') || gHome}`;
  const cached = GLOBAL_CONFIG_CACHE.get(gk);
  if (cached && cached.sig === sigOf([...gPaths, ...cached.targets])) return cached.view;

  const all = await execHardenedGit(repoRoot, ['config', '--list', '--show-scope', '--show-origin', '--null', '--includes'], {
    timeoutMs: 300,
  });
  const views: string[] = [];
  const targets: string[] = [];
  if (all.exitCode === 0) {
    const recs = all.stdout.split('\0');
    const byOrigin = new Map<string, string[]>();
    // `--list --show-scope` 才是完整全局栈（含 XDG）；按原生 origin 分组以保持 include 相对路径解析与 git 一致。
    for (let i = 0; i + 2 < recs.length; i += 3) {
      const scope = recs[i];
      if (scope !== 'global' && scope !== 'system') continue;
      const fp = recs[i + 1]!.replace(/^file:/, '');
      const list = byOrigin.get(fp) ?? [];
      list.push(recs[i + 2]!);
      byOrigin.set(fp, list);
    }
    for (const [fp, list] of byOrigin) {
      const sec = securityConfigFromGit(list.join('\0'));
      if (sec) {
        views.push(`${fp}\n${sec}`);
        targets.push(...includeTargetsOf(sec, path.dirname(fp)));
      }
    }
  } else {
    for (const fp of gPaths) {
      let raw: Buffer;
      try {
        raw = fs.readFileSync(fp);
      } catch {
        continue;
      }
      const sec = canonicalSecurityConfig(raw);
      if (sec) {
        views.push(`${fp}\n${sec}`);
        targets.push(...includeTargetsOf(sec, path.dirname(fp)));
      }
    }
  }
  const gview = { sig: sigOf([...gPaths, ...targets]), view: views.join('\n--file--\n'), targets };
  boundedSet(GLOBAL_CONFIG_CACHE, gk, gview, 64);
  return gview.view;
}

function hashIncludeTargets(h: ReturnType<typeof createHash>, targets: readonly string[]): boolean {
  // W88-02 / W89-F2：include 目标原始字节递归入摘要，按 W87-02 有界行走纪律约束。
  const inc = { nodes: 0, bytes: 0, trunc: false };
  const incSeen = new Set<string>();
  const hashInc = (fp: string, depth: number): void => {
    if (inc.trunc) return;
    const rp = realAbs(fp);
    if (incSeen.has(rp)) return;
    if (inc.nodes >= 512 || inc.bytes >= 8 * 1024 * 1024) {
      inc.trunc = true;
      return;
    }
    incSeen.add(rp);
    inc.nodes += 1;
    h.update('INCLUDE_RAW\0');
    let raw: Buffer | null = null;
    try {
      const st = fs.lstatSync(fp);
      if (st.isSymbolicLink()) h.update(`L:${fs.readlinkSync(fp)}\0`);
      if (st.isFile() || (st.isSymbolicLink() && fs.statSync(fp).isFile())) {
        raw = fs.readFileSync(fp);
        inc.bytes += raw.length;
        h.update(`F:${sha256(raw)}\0`);
        if (inc.bytes > 8 * 1024 * 1024) {
          inc.trunc = true;
          return;
        }
      } else {
        h.update(st.isDirectory() ? 'D\0' : 'S\0');
      }
    } catch {
      h.update('<absent>\0');
    }
    if (!raw || depth >= 8) return;
    let fan = 0;
    for (const line of canonicalSecurityConfig(raw).split('\n')) {
      const m = /^include(?:if\..+)?\.path=(.+)$/.exec(line);
      if (!m) continue;
      if (++fan > 32) {
        inc.trunc = true;
        return;
      }
      const v = m[1]!;
      const nextPath = v.startsWith('~/') ? path.join(process.env.HOME ?? '/', v.slice(2)) : path.resolve(path.dirname(fp), v);
      hashInc(nextPath, depth + 1);
    }
  };
  for (const t of targets) hashInc(t, 0);
  return !inc.trunc;
}

function hashSubmoduleControlPlanes(h: ReturnType<typeof createHash>, commonDir: string): void {
  // P0-1：rollback 会在 `<commonDir>/modules/<name>` 内执行 reset --hard/clean；安全键视图 + include 目标 + info/attributes 入摘要。
  const subRoot = path.join(commonDir, 'modules');
  if (!fs.existsSync(subRoot)) return;
  let subVisited = 0;
  const skip = new Set(['objects', 'refs', 'logs', 'hooks', 'info', 'worktrees', 'branches']);
  const walkSub = (dir: string, tag: string, depth: number): void => {
    if (subVisited >= 256 || depth > 8) {
      h.update('SUBMOD_TRUNC\0');
      return;
    }
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    subVisited += 1;
    if (ents.some((e) => e.isFile() && e.name === 'HEAD')) {
      try {
        const sv = canonicalSecurityConfig(fs.readFileSync(path.join(dir, 'config')));
        h.update(`SUBMOD_CFG:${tag}\0`).update(sv).update('\0');
        for (const t of includeTargetsOf(sv, dir).slice(0, 32)) hashOptionalFile(h, `SUBMOD_INC:${tag}:${t}`, t);
      } catch {
        h.update(`SUBMOD_CFG:${tag}\0<absent>\0`);
      }
      hashOptionalFile(h, `SUBMOD_ATTR:${tag}`, path.join(dir, 'info', 'attributes'));
    }
    for (const e of ents) {
      if (e.isDirectory() && !e.isSymbolicLink() && !skip.has(e.name)) {
        walkSub(path.join(dir, e.name), tag ? `${tag}/${e.name}` : e.name, depth + 1);
      }
    }
  };
  walkSub(subRoot, '', 0);
}

async function checkObjectCacheHealth(repoRoot: string, commonDir: string): Promise<boolean> {
  // W86-01/02 & W87-04：对象库缓存健康判定按 (path,mtime,size) 签名记忆化（2s 紧预算，超时失败关闭 BAD）。
  const cgFile = path.join(commonDir, 'objects', 'info', 'commit-graph');
  const cgDir = path.join(commonDir, 'objects', 'info', 'commit-graphs');
  const mxFile = path.join(commonDir, 'objects', 'pack', 'multi-pack-index');
  const mxDir = path.join(commonDir, 'objects', 'pack', 'multi-pack-index.d');
  const cgOn = fs.existsSync(cgFile) || fs.existsSync(cgDir);
  const mxOn = fs.existsSync(mxFile) || fs.existsSync(mxDir);
  const cachePaths = [cgFile, mxFile];
  for (const d of [cgDir, mxDir]) {
    try {
      for (const e of fs.readdirSync(d)) cachePaths.push(path.join(d, e));
    } catch {
      // absent
    }
  }
  const hk = realAbs(commonDir);
  const hsig = sigOf(cachePaths.sort());
  const cached = CACHE_HEALTH_CACHE.get(hk);
  if (cached && cached.sig === hsig) return cached.ok;
  const cgOk = !cgOn || (await execHardenedGit(repoRoot, ['commit-graph', 'verify'], { timeoutMs: 2_000 })).exitCode === 0;
  const mxOk = !mxOn || (await execHardenedGit(repoRoot, ['multi-pack-index', 'verify'], { timeoutMs: 2_000 })).exitCode === 0;
  const ok = cgOk && mxOk;
  boundedSet(CACHE_HEALTH_CACHE, hk, { sig: hsig, ok }, 64);
  return ok;
}

function hashHooksDirectory(h: ReturnType<typeof createHash>, commonDir: string): void {
  const walkHooks = (dir: string, pre: string): void => {
    const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      const hp = path.join(dir, e.name);
      const rel = pre ? `${pre}/${e.name}` : e.name;
      hashOptionalFile(h, `HOOK:${rel}`, hp);
      if (e.isDirectory()) walkHooks(hp, rel);
    }
  };
  const hooksDir = path.join(commonDir, 'hooks');
  hashOptionalFile(h, 'HOOKS', hooksDir);
  try {
    if (fs.lstatSync(hooksDir).isDirectory()) walkHooks(hooksDir, '');
  } catch {
    // ignore
  }
}

/** 计算 Git 控制面 SHA-256 摘要（.git/HEAD 链/安全相关 config（git 解析器视图，含 worktree-config include 目标）/config.worktree/info/exclude/hooks/alternates + 对象库缓存健康判定）。 */
export async function verifyGitControlPlane(repoRoot: string): Promise<GitControlPlaneCheck> {
  const h = createHash('sha256');
  const info = inspectGitHead(repoRoot, h);
  if (!info.ok) return info;
  const { gitDir, commonDir, cf, configRaw } = info;

  const view = await loadLocalConfigView(repoRoot, gitDir, commonDir, configRaw);
  h.update('CONFIG\0').update(view.cfg).update('\0');
  if (view.wt !== null) h.update('WT_CONFIG\0').update(view.wt).update('\0');

  const globalView = await loadGlobalConfigView(repoRoot);
  h.update('GLOBAL_CONFIG\0').update(globalView).update('\0');

  if (!hashIncludeTargets(h, view.targets)) {
    return { ok: false, detail: 'include walk truncated (fail-closed): exceeded 512-node / 8MB-byte / 32-fanout budget' };
  }
  hashSubmoduleControlPlanes(h, commonDir);

  const staticFiles: readonly (readonly [string, string])[] = [
    ['WORKTREE_CONFIG', path.join(gitDir, 'config.worktree')],
    ['COMMONDIR', cf],
    ['EXCLUDE', path.join(commonDir, 'info', 'exclude')],
    ['ATTRS', path.join(commonDir, 'info', 'attributes')],
    ['SPARSE_CHECKOUT', path.join(gitDir, 'info', 'sparse-checkout')],
    ...(gitDir !== commonDir ? ([['COMMON_SPARSE_CHECKOUT', path.join(commonDir, 'info', 'sparse-checkout')]] as const) : []),
    ['ALTERNATES', path.join(commonDir, 'objects', 'info', 'alternates')],
  ];
  for (const [k, fp] of staticFiles) hashOptionalFile(h, k, fp);

  const cacheOk = await checkObjectCacheHealth(repoRoot, commonDir);
  h.update('CACHE_HEALTH\0').update(cacheOk ? 'OK\0' : 'BAD\0');
  hashHooksDirectory(h, commonDir);

  const allowSkip = parseSparseCone(gitDir, configRaw);
  if (!scanIndexClean(path.join(gitDir, 'index'), allowSkip)) {
    const ls = await execHardenedGit(repoRoot, ['-c', 'core.sparseCheckout=false', 'ls-files', '-v', '-z']);
    if (ls.exitCode !== 0) return { ok: false, detail: `Failed to inspect git index flags: ${ls.stderr.trim()}` };
    const hidden = ls.stdout
      .split('\0')
      .filter((e) => e.length >= 3 && e[1] === ' ' && ((e[0]! >= 'a' && e[0]! <= 'z') || (e[0] === 'S' && !allowSkip?.(e.slice(2)))));
    if (hidden.length > 0) {
      return { ok: false, detail: `Hidden git index entries (skip-worktree/assume-unchanged): ${hidden.join(', ')}` };
    }
  }
  return { ok: true, digest: h.update('INDEX_FLAGS\0\0').digest('hex') };
}

export async function loadSubmoduleMeta(realRoot: string): Promise<{ readonly modRoot: string; readonly byPath: ReadonlyMap<string, string> }> {
  const info = inspectGitHead(realRoot);
  const modRoot = info.ok
    ? `${realAbs(info.gitDir)}/modules`
    : await execHardenedGit(realRoot, ['rev-parse', '--git-dir']).then((gd) =>
        gd.exitCode === 0 && gd.stdout.trim() ? `${realAbs(path.resolve(realRoot, gd.stdout.trim()))}/modules` : '',
      );
  const key = info.ok && info.headOid ? `${realAbs(info.commonDir)}\0${info.headOid}` : null;
  const hit = key ? SUBMOD_PATH_CACHE.get(key) : undefined;
  if (hit) return { modRoot, byPath: hit };
  const gm = await execHardenedGit(realRoot, ['config', '--blob', 'HEAD:.gitmodules', '--null', '--get-regexp', '^submodule\\..*\\.path$']);
  const byPath = new Map<string, string>();
  if (gm.exitCode === 0) {
    for (const rec of gm.stdout.split('\0')) {
      const nl = rec.indexOf('\n');
      if (nl > 15) byPath.set(normalizePosixPath(rec.slice(nl + 1)), rec.slice(10, nl - 5));
    }
  }
  if (key) boundedSet(SUBMOD_PATH_CACHE, key, byPath, 64);
  return { modRoot, byPath };
}

export function inspectSubmodulePtr(
  realRoot: string,
  rel: string,
  modRoot: string,
  byPath: ReadonlyMap<string, string>,
): { readonly modDir: string; readonly inMods: boolean; readonly okPtr: boolean } {
  const fullPath = path.join(realRoot, rel);
  const dotGit = path.join(fullPath, '.git');
  const name = byPath.get(rel) ?? rel;
  const cand = modRoot ? realAbs(path.join(modRoot, name)) : '';
  const inMods = Boolean(cand && cand.startsWith(`${modRoot}/`) && fs.existsSync(path.join(cand, 'HEAD')));
  const embedded =
    !inMods &&
    (() => {
      try {
        return fs.lstatSync(fullPath).isDirectory() && fs.lstatSync(dotGit).isDirectory();
      } catch {
        return false;
      }
    })();
  const modDir = inMods ? cand : embedded ? dotGit : '';
  const okPtr = inMods
    ? (() => {
        try {
          if (!fs.lstatSync(fullPath).isDirectory() || !fs.lstatSync(dotGit).isFile()) return false;
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
          return Boolean(m?.[1] && realAbs(path.resolve(fullPath, m[1].trim())) === modDir);
        } catch {
          return false;
        }
      })()
    : embedded;
  return { modDir, inMods, okPtr };
}

async function resolveHeadGitlinks(realRoot: string): Promise<ReadonlyMap<string, string>> {
  const info = inspectGitHead(realRoot);
  const key = info.ok && info.headOid ? `${realAbs(info.commonDir)}\0${info.headOid}` : null;
  const cached = key ? HEAD_GITLINKS_CACHE.get(key) : undefined;
  if (cached) return cached;
  const lsHead = await execHardenedGit(realRoot, ['ls-tree', '-r', '-z', 'HEAD']);
  const gitlinks = new Map<string, string>();
  if (lsHead.exitCode === 0) {
    for (const rec of lsHead.stdout.split('\0')) {
      const m = /^160000 commit ([0-9a-f]{40,64})\t(.+)$/i.exec(rec);
      const sp = m ? normalizePosixPath(m[2]!) : '';
      if (m && sp && sp !== '.' && !sp.startsWith('..') && !path.isAbsolute(sp) && !sp.split('/').includes('..')) {
        gitlinks.set(sp, m[1]!);
      }
    }
    if (key) boundedSet(HEAD_GITLINKS_CACHE, key, gitlinks, 64);
  }
  return gitlinks;
}

const afterSpace = (s: string, n: number): string | null => {
  let p = -1;
  for (let k = 0; k < n; k += 1) {
    p = s.indexOf(' ', p + 1);
    if (p === -1) return null;
  }
  return s.slice(p + 1);
};

/** Snapshot a heavy/ignored directory's identity (`dev:ino:mtime:ctime`) so a later swap is detectable. */
function snapHeavy(repoRoot: string, heavyDirs: Map<string, string>, rel: string): void {
  const key = normalizePosixPath(rel.replace(/\/$/, ''));
  try {
    const st = fs.lstatSync(path.join(repoRoot, key));
    heavyDirs.set(key, `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`);
  } catch {
    // absent
  }
}

function walkIgnoredDir(
  repoRoot: string,
  relDir: string,
  ignoredWalk: { files: number; sec: number; truncated: boolean },
  heavyDirs: Map<string, string>,
  out: DirtyPathEntry[],
): void {
  if (ignoredWalk.truncated) return;
  try {
    const entries = fs
      .readdirSync(path.join(repoRoot, relDir), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (ignoredWalk.truncated) return;
      if (HEAVY_IGNORED_DIRS.has(e.name)) {
        if (e.name !== '.git') snapHeavy(repoRoot, heavyDirs, `${relDir}${e.name}`);
        continue;
      }
      const rel = `${relDir}${e.name}`;
      if (e.isDirectory()) {
        walkIgnoredDir(repoRoot, `${rel}/`, ignoredWalk, heavyDirs, out);
        continue;
      }
      if (SECURITY_IGNORED_RE.test(rel)) {
        if (ignoredWalk.sec >= MAX_SECURITY_IGNORED_FILES) {
          ignoredWalk.truncated = true;
          return;
        }
        ignoredWalk.sec += 1;
      } else {
        if (ignoredWalk.files >= MAX_IGNORED_WALK_FILES) {
          ignoredWalk.truncated = true;
          return;
        }
        ignoredWalk.files += 1;
      }
      out.push({ path: rel, untracked: true, status: '!' });
    }
  } catch {
    // ignore
  }
}

/**
 * One `diff --raw` record: `:<old mode> SP <new mode> SP <old sha> SP <new sha> SP <status> NUL <path>`.
 * Only a content `M` with blob modes on both sides is mode-only; `R`/`C` are left out even when their modes
 * differ (the engine never claimed rename detection here), and `D` (`new` mode 000000) or `T` (type change)
 * are excluded — they are structural changes with nothing for the note line to point at.
 */
function isModeOnlyRecord(fields: readonly string[], status: string): boolean {
  // A git mode that is neither a blob nor a gitlink: `000000` (absent side) and `160000` (submodule).
  const nonBlob = (mode: string | undefined): boolean => mode === undefined || /^(?:0+|160000)$/.test(mode);
  if (status !== 'M' || fields.length < 2) return false;
  // A permission flip needs a different mode on each side; absent (`000000`) and gitlink (`160000`) sides
  // are structural changes (deletion, type change, submodule), never a chmod.
  const modeFlip = fields[0] !== fields[1];
  return modeFlip && !nonBlob(fields[0]) && !nonBlob(fields[1]);
}

/** Tracked paths whose HEAD difference carries no content, even under git's own judgement. */
export async function listModeOnlyPaths(repoRoot: string): Promise<readonly string[]> {
  const res = await execHardenedGit(repoRoot, ['diff', '--raw', '-z', '--no-abbrev', 'HEAD', '--']);
  if (res.exitCode !== 0) return [];
  const paths: string[] = [];
  const tokens = res.stdout.split('\0');
  for (let i = 0; i < tokens.length; ) {
    const meta = tokens[i];
    if (!meta || !meta.startsWith(':')) {
      i += 1;
      continue;
    }
    const fields = meta.slice(1).split(' ');
    // Raw status carries a similarity score (R100/C75); only the letter matters here.
    const status = (fields[4] ?? '').replace(/\d+$/, '');
    // Renames and copies both carry the old and the new path.
    const entryPaths = status === 'R' || status === 'C' ? [tokens[i + 1], tokens[i + 2]] : [tokens[i + 1]];
    i += 1 + entryPaths.length;
    if (!isModeOnlyRecord(fields, status)) continue;
    for (const path of entryPaths) if (path) paths.push(path);
  }
  return paths.sort();
}

/**
 * True for "no path": `null` (record too short to carry one) or `''` (`afterSpace` returns `''`, not `null`, for a
 * record whose trailing path is empty — the shape git emits for an index-only `AD` record: `1 AD N... N... 100644
 * 100644 <h> <h> ` with nothing after the last space). Such a record can never be a dirty path (an empty path
 * would resolve to the repo root), so `parsePorcelainV2Records` and `listDirtyInternal` drop it. Real paths are
 * untouched — no genuine entry is lost.
 */
const isEmptyPathRecord = (p: string | null): p is null => p === null || p === '';

/** The record parser itself, shared with the regression suite: it must never let a pathless record into `out`. */
export function parsePorcelainV2Records(
  repoRoot: string,
  stdout: string,
  out: DirtyPathEntry[],
  indexEntries: Map<string, string>,
  renames: Map<string, string>,
  heavyDirs: Map<string, string>,
): boolean {
  const tokens = stdout.split('\0');
  const ignoredWalk = { files: 0, sec: 0, truncated: false };
  // `afterSpace` answers `''` for a record whose trailing path is missing and `null` for a short record; neither
  // names a path, so both are dropped by the `path === null || path === ''` checks below.
  const add = (p: string | null, untracked: boolean, status: string): p is string => {
    if (p === null || p === '') return false;
    out.push({ path: p, untracked, status });
    return true;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec) continue;
    if (rec.startsWith('? ')) {
      add(rec.slice(2), true, '?');
    } else if (rec.startsWith('! ')) {
      const p = rec.slice(2);
      if (p === '') continue;
      const heavy = p.split('/').some((s) => s && HEAVY_IGNORED_DIRS.has(s));
      if (heavy) {
        if (!p.startsWith('.git/')) snapHeavy(repoRoot, heavyDirs, p);
      } else if (!IGNORED_CACHE_RE.test(p)) {
        if (p.endsWith('/')) walkIgnoredDir(repoRoot, p, ignoredWalk, heavyDirs, out);
        else add(p, true, '!');
      }
    } else if (rec.startsWith('1 ')) {
      parseType1Record(rec, add, indexEntries);
    } else if (rec.startsWith('2 ')) {
      parseType2Record(rec, tokens[++i], add, indexEntries, renames);
    } else if (rec.startsWith('u ')) {
      add(afterSpace(rec, 10), false, rec.slice(2, 4));
    }
  }
  // Belt and braces: every push above already checks the path, and this filter makes the invariant hold for the
  // whole `out` array regardless of how a future record type is added — a pathless record is never a dirty path.
  const kept = out.filter((e) => e.path !== '');
  if (kept.length !== out.length) out.splice(0, out.length, ...kept);
  return ignoredWalk.truncated;
}

type RecordSink = (p: string | null, untracked: boolean, status: string) => boolean;
const INDEX_GONE_OID = '000000,0000000000000000000000000000000000000000';

/** `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` — one changed tracked path. */
function parseType1Record(rec: string, add: RecordSink, indexEntries: Map<string, string>): void {
  const p = afterSpace(rec, 8);
  if (!add(p, false, rec.slice(2, 4)) || p === null) return;
  const st = rec.slice(2, 4);
  if (st[0] === '.') return;
  const f = rec.split(' ');
  indexEntries.set(normalizePosixPath(p), `${f[4]},${f[7]}`);
}

/** `2 <XY> … <Xscore> <path>` NUL `<origPath>` — a rename/copy; the original path is the NEXT NUL token. */
function parseType2Record(
  rec: string,
  orig: string | undefined,
  add: RecordSink,
  indexEntries: Map<string, string>,
  renames: Map<string, string>,
): void {
  const dest = afterSpace(rec, 9);
  if (!add(dest, false, rec.slice(2, 4)) || dest === null) return;
  const st = rec.slice(2, 4);
  if (st[0] !== '.') {
    const f = rec.split(' ');
    indexEntries.set(normalizePosixPath(dest), `${f[4]},${f[7]}`);
  }
  if (!orig || orig === '' || orig === dest) return;
  add(orig, false, 'R_ORIG');
  if (st[0] !== 'R') return;
  const oNorm = normalizePosixPath(orig);
  indexEntries.set(oNorm, INDEX_GONE_OID);
  renames.set(oNorm, normalizePosixPath(dest));
}

async function isGitlinkDirty(
  realRoot: string,
  sp: string,
  oid: string,
  modRoot: string,
  byPath: ReadonlyMap<string, string>,
  fallback: boolean,
  allowSkip?: (rel: string) => boolean,
): Promise<boolean> {
  if (!resolveSafePath(realRoot, sp).insideRepo) return true;
  const fullPath = path.join(realRoot, sp);
  if (allowSkip?.(sp)) {
    try {
      fs.lstatSync(fullPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    }
  }
  const { modDir, inMods, okPtr } = inspectSubmodulePtr(realRoot, sp, modRoot, byPath);
  if (inMods && !okPtr) return true;
  if (!inMods && !okPtr) {
    try {
      const st = fs.lstatSync(fullPath);
      return !st.isDirectory() || fs.existsSync(path.join(fullPath, '.git')) || fs.readdirSync(fullPath).length > 0;
    } catch {
      return true;
    }
  }
  if (!fallback || !modDir) return false;
  const [st, hd] = await Promise.all([
    execHardenedGit(fullPath, ['--git-dir', modDir, '--work-tree', fullPath, '--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall']),
    execHardenedGit(fullPath, ['--git-dir', modDir, 'rev-parse', '--verify', 'HEAD']),
  ]);
  return st.exitCode !== 0 || st.stdout.length > 0 || hd.exitCode !== 0 || hd.stdout.trim().toLowerCase() !== oid.toLowerCase();
}

async function appendDirtyGitlinks(
  realRoot: string,
  gitlinks: ReadonlyMap<string, string>,
  fallback: boolean,
  out: DirtyPathEntry[],
): Promise<void> {
  if (gitlinks.size === 0) return;
  const seen = new Set(out.map((e) => normalizePosixPath(e.path)));
  const { modRoot, byPath } = await loadSubmoduleMeta(realRoot);
  const head = inspectGitHead(realRoot);
  const allowSkip = head.ok ? parseSparseCone(head.gitDir, head.configRaw) : undefined;
  for (const [sp, oid] of gitlinks) {
    if (seen.has(sp)) continue;
    if (await isGitlinkDirty(realRoot, sp, oid, modRoot, byPath, fallback, allowSkip)) {
      out.push({ path: sp, untracked: false, status: '.M' });
    }
  }
}

/** The index file's declared entry count (`null` when absent / not a DIRC index). */
function indexEntryCount(indexPath: string): number | null {
  try {
    const buf = fs.readFileSync(indexPath);
    if (buf.length < 12 || buf.readUInt32BE(0) !== 0x44495243) return null;
    const count = buf.readUInt32BE(8);
    return Number.isSafeInteger(count) ? count : null;
  } catch {
    return null;
  }
}

/** A `sharedindex.<40 hex>` base of `commonDir`: the zero-trailer shape (`sharedindex.0{40}`, what `index.skipHash=true`
 * + `--split-index` writes — the demo's `zeroTrailerBase`) and `real` = every other base (`null` when unreadable). */
function splitBases(commonDir: string): { readonly zeroTrailer: readonly string[]; readonly real: readonly string[] } | null {
  try {
    const all = fs.readdirSync(commonDir).filter((n) => /^sharedindex\.[0-9a-f]{40}$/.test(n));
    return { zeroTrailer: all.filter((n) => /^sharedindex\.0{40}$/.test(n)), real: all.filter((n) => !/^sharedindex\.0{40}$/.test(n)) };
  } catch {
    return null;
  }
}

/** NUL-separated `ls-tree -r -z --name-only HEAD` → the committed paths of `HEAD` (one spawn per call). */
async function listHeadPaths(repoRoot: string): Promise<string[] | null> {
  try {
    const head = await execHardenedGit(repoRoot, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', 'HEAD']);
    return head.exitCode === 0 ? splitNul(head.stdout).filter(Boolean) : null; // null: unborn / unreadable HEAD
  } catch {
    return null; // a rejected spawn never escapes as a different error shape
  }
}

/**
 * Fail-closed judgement for the split-index family (git 2.54 + `feature.manyFiles` + `--split-index`): the rewrite can
 * land an `index` that lost entries next to a **zero-trailer** shared base, and git then answers a **clean** tree (`status`
 * = 0 records) or fabricates `D.` / `AD` ("deleted from the index") records while `HEAD` still carries every committed
 * path. Such a listing is not a dirty tree — it is an unreadable index, reported as a governed `FIREWALL_BLOCKED`
 * (`index-unreadable`).
 *
 * Every leg must hold, so a normal split repository is never touched:
 *  a) a zero-trailer `sharedindex.0…0` base exists (git's own "index unreadable" marker: git refuses it and never writes
 *     its entries behind it); no split base at all is just an empty / unborn index and is left alone;
 *  b) the index is measured in entries: the index header plus the real-OID shared bases declares fewer entries than
 *     `HEAD` carries, **or** the listing reports `D.`/`AD` for paths `HEAD` still carries (the index cannot un-track what
 *     is committed, so every such record is a fabrication);
 *  c) the healthy layout — shared-base entries + index entries ≥ `HEAD` path count — is judged before the listing leg,
 *     so a readable split index with staged deletions (`git rm --cached`, `shared + index ≥ HEAD`) answers honestly.
 * `HEAD` unreadable / unborn → nothing to contradict, nothing is claimed here (other legs report it).
 */
async function assertSplitIndexReadable(repoRoot: string, entries: readonly DirtyPathEntry[]): Promise<void> {
  const info = inspectGitHead(repoRoot);
  if (!info.ok) return; // no control plane to compare against → nothing to prove here (other legs report it)
  const bases = splitBases(info.commonDir);
  if (bases === null || bases.zeroTrailer.length === 0) return; // leg (a): not the lossy split layout
  const headPaths = await listHeadPaths(repoRoot);
  if (headPaths === null || headPaths.length === 0) return; // unborn / unreadable HEAD → nothing to contradict
  const headSet = new Set(headPaths.map(phantomCompareKey));
  // A zero-OID base is never measured as entries: git refuses it, so its bytes cannot stand behind any index entry.
  const declared = bases.real.reduce((sum, n) => sum + (indexEntryCount(path.join(info.commonDir, n)) ?? 0), 0);
  const indexed = indexEntryCount(path.join(info.gitDir, 'index'));
  if ((indexed ?? 0) + declared >= headPaths.length) return; // leg (c): healthy split layout — honest listing
  const fabricated = entries.filter((e) => INDEX_GONE_STATUSES.has(e.status) && headSet.has(phantomCompareKey(e.path))).length;
  if (fabricated > 0) {
    // Leg (b), listing form: committed paths claimed gone while the index cannot account for them.
    throw new GitStatusUnavailableError(
      `index-unreadable: zero-trailer split base ${bases.zeroTrailer.join(',')} (lost-entry rewrite) yet the listing claims ` +
        `${fabricated} committed path(s) "deleted from the index" while HEAD carries ${headPaths.length} path(s); ` +
        'the listing is not a worktree fact',
    );
  }
  // Leg (b), count form: the declared entries (header + real bases) account for fewer paths than HEAD tracks, so the
  // layout does not resolve. Only the lost rewrite (or an index git cannot read at all) answers here.
  throw new GitStatusUnavailableError(
    `index-unreadable: index header declares ${indexed ?? '?'} entr(ies)${declared > 0 ? ` + ${declared} shared` : ''} ` +
      `next to zero-trailer split base ${bases.zeroTrailer.join(',')} while HEAD carries ${headPaths.length} path(s) ` +
      "(lost-entry rewrite; git's listing is not a worktree fact)",
  );
}

/** 零写 .git/objects 枚举当前脏路径（status --porcelain=v2 -z --ignored=matching）。 */
export async function listDirtyInternal(repoRoot: string): Promise<DirtyListDetails> {
  const realRoot = realAbs(repoRoot);
  const statusBase = [
    '-c',
    'core.commitGraph=false',
    '-c',
    'core.multiPackIndex=false',
    '--no-optional-locks',
    'status',
    '--porcelain=v2',
    '-z',
    '-uall',
    '--ignored=matching',
  ];
  let [res, gitlinks] = await Promise.all([
    execHardenedGit(repoRoot, [...statusBase, '--ignore-submodules=none']),
    resolveHeadGitlinks(realRoot),
  ]);
  const fallback = res.exitCode !== 0;
  if (fallback) res = await execHardenedGit(repoRoot, [...statusBase, '--ignore-submodules=dirty']);
  if (res.exitCode !== 0) {
    throw new GitStatusUnavailableError(`exit ${res.exitCode}: ${res.stderr.trim().replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  const out: DirtyPathEntry[] = [];
  const indexEntries = new Map<string, string>();
  const renames = new Map<string, string>();
  const heavyDirs = new Map<string, string>();
  const ignoredTruncated = parsePorcelainV2Records(repoRoot, res.stdout, out, indexEntries, renames, heavyDirs);
  await appendDirtyGitlinks(realRoot, gitlinks, fallback, out);
  await dropPhantomUntracked(repoRoot, out);
  // Same invariant after every producer ran (gitlinks come from HEAD paths, which are never empty; this keeps a
  // pathless entry from any source out of the caller's list).
  const kept = out.filter((e) => !isEmptyPathRecord(e.path));
  if (kept.length !== out.length) out.splice(0, out.length, ...kept);
  // Split-index leg: a listing that contradicts HEAD (zero-trailer rewrite lost entries) is an unavailable index.
  await assertSplitIndexReadable(realRoot, out);
  return { dirty: out, gitlinks: new Set(gitlinks.keys()), indexEntries, renames, ignoredTruncated, heavyDirs };
}

/**
 * NUL-separated `-z` listing → records. The separator is built with `String.fromCharCode(0)` instead of a `'\u0000'`
 * literal: Vite's import-analysis (Babel) transform rewrites that escape inside a string literal into a real NUL and the
 * resulting `split` silently stops splitting, which would make every listing parse as one non-matching key.
 */
const splitNul = (stdout: string): string[] => stdout.split(String.fromCharCode(0));

/** Index-vs-HEAD statuses that mean "the index no longer carries this committed path" (`D.` deleted, `AD` added-then-deleted). */
const INDEX_GONE_STATUSES: ReadonlySet<string> = new Set(['D.', 'AD']);

/**
 * Cross-check sources (`ls-files` / `ls-tree`) are advisory, never authoritative: `execHardenedGit` normally resolves to
 * an exit code, but a spawn/hardening failure can reject instead. Any rejection is folded into an "unavailable" answer
 * (`exitCode 128`, empty listing) so the original exception never escapes `listDirtyPaths` and cannot change the error
 * shape callers see (a status success must stay a success; a status failure stays `GitStatusUnavailableError`). Skipping
 * a source only shrinks the tracked union — see the discard policy of `dropPhantomUntracked`, which discards nothing when
 * the union is empty, so fail-closed behaviour is unchanged (a throwing source can never make MORE entries disappear).
 */
async function optionalTrackedSource(run: () => Promise<ExecGitResult>): Promise<ExecGitResult> {
  try {
    return await run();
  } catch {
    return { stdout: '', stderr: 'tracked-source-unavailable', exitCode: 128 };
  }
}

/**
 * R5 (seen on CI with git 2.56 + split-index + core.untrackedCache): `status --porcelain=v2 -uall` listed every tracked
 * path as `?`. A path present in the index or in `HEAD` is tracked by definition, so such entries are dropped. The
 * cross-check runs only when the status output contains untracked entries.
 *
 * Multi-source union (fail-closed): the tracked set is the union of `ls-files -z` (index) and
 * `ls-tree -r -z --name-only HEAD` (committed tree). A single source is not enough — when status reports every tracked
 * path as untracked *and* `ls-files` reads the same broken index (missing / empty / locked index), `ls-files` answers
 * nothing and every tracked path would survive as a phantom (the old code bailed out on an empty index listing). The
 * HEAD tree comes from the object database and is independent of the working index.
 *
 * Index-unreadable widening: when `ls-files` cannot answer at all (`status` in the observed shape runs on a private
 * empty index when the real one is missing, so its tracked / untracked split is meaningless), paths that `HEAD` proves
 * were tracked by the index are dropped as untracked **and** as `D` / `A` index-vs-HEAD records. Under a readable index
 * a `D` record means "deleted from the index", which is the caller's business — it is never touched.
 *
 * Failure containment: a cross-check source that rejects or exits non-zero is treated as unavailable (empty listing) —
 * it never escapes as a raw exception, so it can never turn a successful status into a different error shape.
 *
 * Discard policy is conservative:
 *  - both sources unavailable (union empty) → discard nothing (fail-closed, as before);
 *  - every reported untracked entry hit the union → the listing as a whole is phantom, drop them all (R5 shape);
 *  - otherwise → drop only the entries that are actually tracked, so genuine untracked files always survive.
 */
export async function dropPhantomUntracked(repoRoot: string, out: DirtyPathEntry[]): Promise<void> {
  const isUntracked = (e: DirtyPathEntry): boolean => e.untracked && e.status === '?';
  const untracked = out.filter(isUntracked);
  if (untracked.length === 0) return;
  // `--literal-pathspecs`: never let a pathspec-looking argument be glob/secondary-expanded; the listings must be exact.
  // Sequential on purpose: the R5 path is the common case, and both listings are cheap compared to one `git status`.
  const lsFiles = await optionalTrackedSource(() => execHardenedGit(repoRoot, ['--literal-pathspecs', 'ls-files', '-z']));
  const lsTree = await optionalTrackedSource(() => execHardenedGit(repoRoot, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', 'HEAD']));
  const tracked = new Set<string>();
  for (const res of [lsFiles, lsTree]) {
    // A source that failed contributes nothing; only a source that answered may enlarge the union.
    if (res.exitCode !== 0) continue;
    for (const entry of splitNul(res.stdout)) if (entry) tracked.add(phantomCompareKey(entry));
  }
  if (tracked.size === 0) return;
  const isTracked = (e: DirtyPathEntry): boolean => tracked.has(phantomCompareKey(e.path));
  const hit = new Set<DirtyPathEntry>(untracked.filter(isTracked));
  // Every reported untracked entry is tracked → the status listing as a whole is phantom; a partial hit only justifies
  // dropping the individually matching entries and keeps the rest untouched.
  if (hit.size === untracked.length) for (const e of untracked) hit.add(e);
  // Index unreadable → status ran on a private empty index, so its tracked / untracked split is meaningless: committed
  // paths it reports as "deleted from the index" are phantoms too. A readable index keeps every `D`/`A` record.
  // `git ls-files` exits 0 with an empty listing for a missing / empty index (it is not an error to git), so "answered
  // nothing" — not only a non-zero exit — is what makes the index untrustworthy here.
  if (lsFiles.exitCode !== 0 || !lsFiles.stdout) for (const e of out) if (INDEX_GONE_STATUSES.has(e.status) && isTracked(e)) hit.add(e);
  // Rebuild the caller's array from one `filter` (order and surviving-entry identity preserved): the predicate is the
  // single source of truth for what survives, instead of a position-based in-place splice loop.
  const kept = out.filter((e) => !hit.has(e));
  out.splice(0, out.length, ...kept);
}

/**
 * Comparison key for `dropPhantomUntracked`: git 2.56 (split-index + `core.untrackedCache`) may report `ls-files` paths
 * with a `./` prefix while `status` reports them bare. Raw string equality then matched nothing and every tracked file
 * was kept as a phantom untracked entry; both sides are normalized (and any residual leading `./` stripped) first.
 * Git's POSIX listings never carry a trailing `/`; dropping it keeps a directory-shaped spelling comparable.
 */
export function phantomCompareKey(path: string): string {
  let key = normalizePosixPath(path);
  while (key.startsWith('./')) key = key.slice(2);
  return key;
}

export async function listDirtyPaths(repoRoot: string): Promise<readonly DirtyPathEntry[]> {
  return (await listDirtyInternal(repoRoot)).dirty;
}
