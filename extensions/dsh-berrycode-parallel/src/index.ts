/**
 * 可选扩展示范：多槽并发工作树端口（WorkspaceSlotPort，独立计账，不占核心 7,200 LOC）。
 * 通过 Cordis `inject = ['berrycode']` 注册至 BerrycodeService，集成前强制执行 `verify(slotPath)`。
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
  const hash = createHash('sha256');
  for (const f of files) {
    if (!isSafeDestinationTarget(f.dst)) return null;
    mkdirSync(dirname(f.dst), { recursive: true });
    copyFileSync(f.src, f.dst);
    hash.update(f.rel).update('\0').update(readFileSync(f.src));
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
        const key = resolve(slotPath);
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
      const key = resolve(slotPath);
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
        const status = await runGit(rec.slotPath, ['status', '--porcelain', '-uall', '-z']);
        if (status.exitCode !== 0) return { ok: false };
        const changed = parsePorcelainZ(status.stdout);
        const slotReal = realpathSync(rec.slotPath);
        const repoReal = realpathSync(repoRoot);
        const ops: { readonly src: string; readonly dst: string; readonly exists: boolean }[] = [];
        for (const rel of changed) {
          const src = resolveNoSymlinkPath(slotReal, rel);
          const dst = resolveNoSymlinkPath(repoReal, rel);
          if (!src || !dst) return { ok: false };
          let st: ReturnType<typeof lstatSync> | null = null;
          try { st = lstatSync(src); } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false };
          }
          if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) return { ok: false };
          if (st && !isWithin(slotReal, realpathSync(src))) return { ok: false };
          if (!isSafeDestinationTarget(dst)) return { ok: false };
          ops.push({ src, dst, exists: st !== null });
        }
        for (const op of ops) {
          if (!isSafeDestinationTarget(op.dst)) return { ok: false };
          if (op.exists) { mkdirSync(dirname(op.dst), { recursive: true }); copyFileSync(op.src, op.dst); }
          else rmSync(op.dst, { force: true });
        }
        if (changed.length > 0) {
          const added = await runGit(repoRoot, ['add', '-A', '--', ...changed]);
          if (added.exitCode !== 0) return { ok: false };
          const safeUnit = rec.unitId.replace(/[\0\r\n]+/g, ' ');
          const commit = await runGit(repoRoot, [
            '-c', 'user.name=berrycode', '-c', 'user.email=berrycode@local',
            'commit', '-m', `berrycode(slot): integrate ${safeUnit}`, '--only', '--', ...changed,
          ]);
          if (commit.exitCode !== 0) return { ok: false };
        }
        const head = await runGit(repoRoot, ['rev-parse', 'HEAD']);
        return head.exitCode === 0 ? { ok: true, commitSha: head.stdout.trim() } : { ok: false };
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

export function apply(ctx: ParallelContext, config: ParallelSlotConfig): () => void {
  const berrycode = ctx.berrycode ?? ctx.get?.<BerrycodeService>('berrycode');
  if (!berrycode) throw new Error(`${name}: missing required Cordis service "berrycode"`);
  const slotPort = createParallelWorkspaceSlot(config);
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
