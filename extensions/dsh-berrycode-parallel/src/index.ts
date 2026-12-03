/**
 * 可选扩展示范：多槽并发工作树端口（WorkspaceSlotPort，独立计账，不占核心 7,200 LOC）。
 * 通过 Cordis `inject = ['berrycode']` 注册至 BerrycodeService，集成前强制执行 `verify(slotPath)`。
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, cpSync, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BerrycodeService, WorkspaceSlotPort } from '../../../packages/core/src/ports.js';

export const name = 'dsh-berrycode-parallel';
export const inject = ['berrycode'] as const;

export interface ParallelContext {
  readonly berrycode?: BerrycodeService;
  readonly get?: <T = unknown>(service: string) => T | undefined;
  readonly effect?: (fn: () => (() => void) | void) => (() => void) | void;
}
export interface ParallelSlotConfig { readonly repoRoot: string; readonly baseDir?: string; readonly maxSlots?: number; }
interface SlotRecord {
  readonly runId: string; readonly unitId: string; readonly slotRoot: string; readonly slotPath: string; readonly isWorktree: boolean;
}

const GIT_PREFIX = [
  '--literal-pathspecs', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=',
  '-c', 'commit.gpgsign=false',
] as const;
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ', 'NODE_ENV', 'CI', 'DSH_HOME']);
const DENIED_ENV_RE = /(?:_TOKEN|_KEY|_SECRET|_PASSWORD)$|^(?:AWS_|OPENAI_|ANTHROPIC_|DEEPSEEK_|DYLD_|GIT_EXTERNAL_DIFF$|GIT_CONFIG_PARAMETERS$|GIT_CONFIG_COUNT$|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|LD_PRELOAD$)/i;
const SAFE_SLOT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const FORBIDDEN_SEGMENTS = new Set(['.git', '.gitmodules', '.gitattributes', '.gitconfig']);

function isForbiddenSegment(seg: string): boolean {
  const lower = seg.toLowerCase();
  return lower === '' || lower === '..' || FORBIDDEN_SEGMENTS.has(lower) || lower === '.env' || lower.startsWith('.env.');
}

function assertSafeSlotId(label: string, value: string): void {
  if (typeof value !== 'string' || !SAFE_SLOT_ID_RE.test(value) || value.includes('..')) {
    throw new Error(`${name}: invalid ${label}`);
  }
}

function sanitizeGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !DENIED_ENV_RE.test(k) && (ALLOWED_ENV.has(k) || k.startsWith('LC_'))) clean[k] = v;
  }
  clean.GIT_CONFIG_GLOBAL = '/dev/null';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_LITERAL_PATHSPECS = '1';
  return clean;
}

function runGit(cwd: string, args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return new Promise((done) => {
    execFile('git', [...GIT_PREFIX, ...args], { cwd, env: sanitizeGitEnv(), shell: false, timeout: 30_000, encoding: 'utf8' }, (err, stdout) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      done({ exitCode: err ? (typeof code === 'number' ? code : 1) : 0, stdout: String(stdout ?? '') });
    });
  });
}

function parsePorcelainZ(raw: string): string[] {
  const paths: string[] = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (status.includes('R') || status.includes('C')) {
      const prev = tokens[++i];
      if (prev) paths.push(prev);
    }
  }
  return paths;
}

const isWithin = (rootReal: string, target: string): boolean => target === rootReal || target.startsWith(`${rootReal}${sep}`);

function resolveNoSymlinkPath(rootReal: string, rel: string): string | null {
  if (!rel || rel.includes('\0') || isAbsolute(rel)) return null;
  const candidate = resolve(rootReal, rel);
  const norm = relative(rootReal, candidate);
  if (!norm || norm.startsWith('..') || isAbsolute(norm)) return null;
  const parts = norm.split(sep);
  if (parts.some(isForbiddenSegment)) return null;
  let cur = rootReal;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      return null;
    }
  }
  let anc = candidate;
  while (!existsSync(anc)) {
    const parent = dirname(anc);
    if (parent === anc) return null;
    anc = parent;
  }
  try { return isWithin(rootReal, realpathSync(anc)) ? candidate : null; } catch { return null; }
}

function isSafeDestinationTarget(dst: string): boolean {
  try {
    const dstSt = lstatSync(dst);
    return !dstSt.isSymbolicLink() && dstSt.isFile() && dstSt.nlink === 1;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

interface TargetBackup {
  readonly dst: string;
  readonly existed: boolean;
  readonly content?: Buffer;
  readonly mode?: number;
}

function readSafeFileNoFollow(filePath: string): { readonly content: Buffer; readonly mode: number } {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new Error(`${name}: unsafe source file: ${filePath}`);
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1 || fst.dev !== st.dev || fst.ino !== st.ino) {
      throw new Error(`${name}: source file changed during read: ${filePath}`);
    }
    return { content: readFileSync(fd), mode: fst.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

function ensureDirsTracked(dir: string, createdDirs: string[]): void {
  const missing: string[] = [];
  let cur = dir;
  while (!existsSync(cur)) {
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    mkdirSync(missing[i]!);
    createdDirs.push(missing[i]!);
  }
}

function writeFully(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

function writeSafeFileNoFollow(dst: string, content: Buffer, mode: number, createdDirs: string[]): void {
  ensureDirsTracked(dirname(dst), createdDirs);
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let existingSt: ReturnType<typeof lstatSync> | null = null;
  try {
    existingSt = lstatSync(dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existingSt !== null) {
    if (existingSt.isSymbolicLink() || !existingSt.isFile() || existingSt.nlink !== 1) {
      throw new Error(`${name}: unsafe destination target: ${dst}`);
    }
    const fd = openSync(dst, constants.O_WRONLY | noFollow);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.nlink !== 1 || fst.dev !== existingSt.dev || fst.ino !== existingSt.ino) {
        throw new Error(`${name}: destination target changed before write: ${dst}`);
      }
      ftruncateSync(fd, 0);
      writeFully(fd, content);
    } finally {
      closeSync(fd);
    }
    return;
  }
  const fd = openSync(dst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, mode || 0o644);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1) {
      throw new Error(`${name}: unsafe newly created target: ${dst}`);
    }
    writeFully(fd, content);
  } finally {
    closeSync(fd);
  }
}

function backupTarget(dst: string): TargetBackup {
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { dst, existed: false };
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new Error(`${name}: unsafe existing destination: ${dst}`);
  }
  const { content, mode } = readSafeFileNoFollow(dst);
  return { dst, existed: true, content, mode };
}

function rollbackTargets(backups: readonly TargetBackup[], createdDirs: readonly string[]): void {
  for (let i = backups.length - 1; i >= 0; i -= 1) {
    const b = backups[i]!;
    try {
      if (b.existed && b.content !== undefined) {
        writeSafeFileNoFollow(b.dst, b.content, b.mode ?? 0o644, []);
      } else {
        rmSync(b.dst, { force: true });
      }
    } catch {
      /* best-effort rollback */
    }
  }
  for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
    try { rmdirSync(createdDirs[i]!); } catch { /* best-effort rollback */ }
  }
}

function syncPlainDir(srcDir: string, dstDir: string): string | null {
  const srcReal = realpathSync(srcDir);
  const dstReal = realpathSync(dstDir);
  const files: { readonly rel: string; readonly src: string; readonly dst: string }[] = [];
  const walk = (dir: string): boolean => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const lower = e.name.toLowerCase();
      if (lower === '.git' || isForbiddenSegment(e.name)) return false;
      if (lower === 'node_modules') continue;
      if (e.isSymbolicLink()) return false;
      const src = join(dir, e.name);
      if (e.isDirectory()) { if (!walk(src)) return false; }
      else if (e.isFile()) {
        const rel = relative(srcReal, src);
        const safeSrc = resolveNoSymlinkPath(srcReal, rel);
        const safeDst = resolveNoSymlinkPath(dstReal, rel);
        if (!safeSrc || !safeDst) return false;
        let srcSt: ReturnType<typeof lstatSync>;
        try { srcSt = lstatSync(safeSrc); } catch { return false; }
        if (srcSt.isSymbolicLink() || !srcSt.isFile() || srcSt.nlink !== 1) return false;
        if (!isSafeDestinationTarget(safeDst)) return false;
        files.push({ rel, src: safeSrc, dst: safeDst });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(srcReal)) return null;
  const staged: { readonly rel: string; readonly dst: string; readonly content: Buffer; readonly mode: number }[] = [];
  const backups: TargetBackup[] = [];
  try {
    for (const f of files) {
      const { content, mode } = readSafeFileNoFollow(f.src);
      backups.push(backupTarget(f.dst));
      staged.push({ rel: f.rel, dst: f.dst, content, mode });
    }
  } catch {
    return null;
  }
  const createdDirs: string[] = [];
  const hash = createHash('sha256');
  try {
    for (const s of staged) {
      writeSafeFileNoFollow(s.dst, s.content, s.mode, createdDirs);
      hash.update(s.rel).update('\0').update(s.content);
    }
  } catch {
    rollbackTargets(backups, createdDirs);
    return null;
  }
  return hash.digest('hex');
}

export function createParallelWorkspaceSlot(config: ParallelSlotConfig): WorkspaceSlotPort & { readonly cleanupAll: () => void } {
  const repoRoot = resolve(config.repoRoot);
  const baseDir = config.baseDir ?? tmpdir();
  const rawMaxSlots = config.maxSlots !== undefined && Number.isFinite(config.maxSlots) ? Math.trunc(config.maxSlots) : 4;
  const maxSlots = Math.max(1, rawMaxSlots);
  const slots = new Map<string, SlotRecord>();
  let inFlight = 0;
  let disposed = false;
  let integrateChain: Promise<void> = Promise.resolve();

  const withIntegrateLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = integrateChain;
    let releaseLock!: () => void;
    integrateChain = new Promise<void>((resolveLock) => { releaseLock = resolveLock; });
    await prev;
    try {
      return await fn();
    } finally {
      releaseLock();
    }
  };

  const releaseSlot = async (key: string): Promise<void> => {
    const rec = slots.get(key);
    if (!rec) return;
    slots.delete(key);
    if (rec.isWorktree) {
      try { await runGit(repoRoot, ['worktree', 'remove', '--force', rec.slotPath]); } catch { /* best-effort */ }
    }
    try { rmSync(rec.slotRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
    if (rec.isWorktree) {
      try { await runGit(repoRoot, ['worktree', 'prune']); } catch { /* best-effort */ }
    }
  };

  return {
    async acquireSlot(runId: string, unitId: string) {
      assertSafeSlotId('runId', runId);
      assertSafeSlotId('unitId', unitId);
      if (disposed) throw new Error(`${name}: slot manager has been cleaned up`);
      if (slots.size + inFlight >= maxSlots) throw new Error(`${name}: max concurrent slots (${maxSlots}) reached`);
      inFlight += 1;

      let slotRoot: string | null = null;
      let slotPath = '';
      let isWorktree = false;
      let worktreeAttempted = false;
      try {
        slotRoot = mkdtempSync(join(baseDir, 'berry-slot-'));
        slotPath = join(slotRoot, 'worktree');
        if (!existsSync(repoRoot) || !lstatSync(repoRoot).isDirectory()) {
          throw new Error(`${name}: repoRoot is not an existing directory: ${repoRoot}`);
        }
        const hasHead = existsSync(join(repoRoot, '.git')) && (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).exitCode === 0;
        if (hasHead) {
          worktreeAttempted = true;
          if ((await runGit(repoRoot, ['worktree', 'add', '--detach', slotPath, 'HEAD'])).exitCode === 0) {
            await runGit(slotPath, ['update-index', '--refresh']);
            isWorktree = true;
          } else {
            rmSync(slotPath, { recursive: true, force: true });
            await runGit(repoRoot, ['worktree', 'prune']);
          }
        }
        if (!isWorktree) {
          rmSync(slotPath, { recursive: true, force: true });
          cpSync(repoRoot, slotPath, {
            recursive: true,
            filter: (s) => {
              if (s === repoRoot) return true;
              const b = basename(s).toLowerCase();
              if (b === 'node_modules' || isForbiddenSegment(b)) return false;
              try {
                const st = lstatSync(s);
                return st.isFile() || st.isDirectory();
              } catch {
                return false;
              }
            },
          });
        }
        if (disposed) {
          throw new Error(`${name}: slot manager was cleaned up during acquireSlot`);
        }
        const key = realpathSync(slotPath);
        slots.set(key, { runId, unitId, slotRoot, slotPath, isWorktree });
        return { slotPath, release: () => releaseSlot(key) };
      } catch (err) {
        if (isWorktree) {
          try { await runGit(repoRoot, ['worktree', 'remove', '--force', slotPath]); } catch { /* best-effort */ }
        }
        if (slotRoot !== null) {
          try { rmSync(slotRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
        }
        if (isWorktree || worktreeAttempted) {
          try { await runGit(repoRoot, ['worktree', 'prune']); } catch { /* best-effort */ }
        }
        throw err;
      } finally {
        inFlight -= 1;
      }
    },

    async integrateSlot(slotPath: string, verify: (cwd: string) => Promise<boolean>) {
      if (disposed || typeof slotPath !== 'string' || !slotPath || slotPath.includes('\0')) return { ok: false };
      let key: string;
      try {
        key = realpathSync(slotPath);
      } catch {
        return { ok: false };
      }
      const rec = slots.get(key);
      if (!rec) return { ok: false };

      let verified: unknown;
      try {
        verified = await verify(rec.slotPath);
      } catch {
        return { ok: false };
      }
      if (verified !== true) return { ok: false };

      return withIntegrateLock(async () => {
        if (disposed || slots.get(key) !== rec) return { ok: false };
        if (!rec.isWorktree) {
          const digest = syncPlainDir(rec.slotPath, repoRoot);
          return digest ? { ok: true, commitSha: digest } : { ok: false };
        }
        return integrateGitWorktree(rec, repoRoot);
      });
    },

    cleanupAll() {
      disposed = true;
      let hadWorktree = false;
      for (const rec of slots.values()) {
        if (rec.isWorktree) hadWorktree = true;
        try { rmSync(rec.slotRoot, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
      slots.clear();
      if (hadWorktree || existsSync(join(repoRoot, '.git', 'worktrees'))) {
        try { execFileSync('git', [...GIT_PREFIX, 'worktree', 'prune'], { cwd: repoRoot, env: sanitizeGitEnv(), stdio: 'ignore', timeout: 10_000 }); }
        catch { /* best-effort prune */ }
      }
    },
  };
}

interface StagedWorktreeOp {
  readonly dst: string;
  readonly exists: boolean;
  readonly content?: Buffer;
  readonly mode?: number;
}

function stageWorktreeOps(
  slotReal: string,
  repoReal: string,
  changed: readonly string[],
): { readonly ops: readonly StagedWorktreeOp[]; readonly backups: readonly TargetBackup[] } | null {
  const ops: StagedWorktreeOp[] = [];
  const backups: TargetBackup[] = [];
  const seenDst = new Set<string>();
  for (const rel of changed) {
    const src = resolveNoSymlinkPath(slotReal, rel);
    const dst = resolveNoSymlinkPath(repoReal, rel);
    if (!src || !dst) return null;
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(src);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
    if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) return null;
    if (st && !isWithin(slotReal, realpathSync(src))) return null;
    if (!isSafeDestinationTarget(dst)) return null;
    try {
      if (!seenDst.has(dst)) {
        seenDst.add(dst);
        backups.push(backupTarget(dst));
      }
      if (st !== null) {
        const { content, mode } = readSafeFileNoFollow(src);
        ops.push({ dst, exists: true, content, mode });
      } else {
        ops.push({ dst, exists: false });
      }
    } catch {
      return null;
    }
  }
  return { ops, backups };
}

async function integrateGitWorktree(
  rec: SlotRecord,
  repoRoot: string,
): Promise<{ readonly ok: boolean; readonly commitSha?: string }> {
  const status = await runGit(rec.slotPath, ['status', '--porcelain', '-uall', '-z']);
  if (status.exitCode !== 0) return { ok: false };
  const changed = parsePorcelainZ(status.stdout);
  const staged = stageWorktreeOps(realpathSync(rec.slotPath), realpathSync(repoRoot), changed);
  if (!staged) return { ok: false };

  const createdDirs: string[] = [];
  let gitAddDone = false;
  const rollbackAll = async (): Promise<{ readonly ok: false }> => {
    rollbackTargets(staged.backups, createdDirs);
    if (gitAddDone && changed.length > 0) {
      try { await runGit(repoRoot, ['reset', '-q', 'HEAD', '--', ...changed]); } catch { /* best-effort */ }
    }
    return { ok: false };
  };

  try {
    for (const op of staged.ops) {
      if (!isSafeDestinationTarget(op.dst)) return await rollbackAll();
      if (op.exists && op.content !== undefined) {
        writeSafeFileNoFollow(op.dst, op.content, op.mode ?? 0o644, createdDirs);
      } else {
        rmSync(op.dst, { force: true });
      }
    }
    if (changed.length > 0) {
      const added = await runGit(repoRoot, ['add', '-A', '--', ...changed]);
      if (added.exitCode !== 0) return await rollbackAll();
      gitAddDone = true;
      const safeUnit = rec.unitId.replace(/[\0\r\n]+/g, ' ');
      const commit = await runGit(repoRoot, [
        '-c', 'user.name=berrycode', '-c', 'user.email=berrycode@local',
        'commit', '-m', `berrycode(slot): integrate ${safeUnit}`, '--only', '--', ...changed,
      ]);
      if (commit.exitCode !== 0) return await rollbackAll();
    }
    const head = await runGit(repoRoot, ['rev-parse', 'HEAD']);
    return head.exitCode === 0 ? { ok: true, commitSha: head.stdout.trim() } : await rollbackAll();
  } catch {
    return await rollbackAll();
  }
}

export function apply(ctx: ParallelContext, config: Partial<ParallelSlotConfig> = {}): () => void {
  const berrycode = ctx.berrycode ?? ctx.get?.<BerrycodeService>('berrycode');
  if (!berrycode) throw new Error(`${name}: missing required Cordis service "berrycode"`);
  if (typeof config?.repoRoot !== 'string' || !config.repoRoot.trim()) {
    throw new Error(`${name}: missing required config.repoRoot`);
  }
  const slotPort = createParallelWorkspaceSlot({ ...config, repoRoot: config.repoRoot });
  const unregister = berrycode.registerWorkspaceSlot(slotPort);
  let disposed = false;
  let effectDisposer: (() => void) | void;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const eff = effectDisposer;
    effectDisposer = undefined;
    try {
      unregister();
    } finally {
      try { slotPort.cleanupAll(); } finally {
        if (typeof eff === 'function') eff();
      }
    }
  };
  try {
    effectDisposer = ctx.effect?.(() => dispose);
  } catch (err) {
    dispose();
    throw err;
  }
  return dispose;
}
