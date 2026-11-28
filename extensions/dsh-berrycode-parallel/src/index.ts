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
  '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=',
] as const;
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ', 'NODE_ENV', 'CI', 'DSH_HOME']);
const DENIED_ENV_RE = /(?:_TOKEN|_KEY|_SECRET|_PASSWORD)$|^(?:AWS_|OPENAI_|ANTHROPIC_|DEEPSEEK_|DYLD_|GIT_EXTERNAL_DIFF$|GIT_CONFIG_PARAMETERS$|GIT_CONFIG_COUNT$|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|LD_PRELOAD$)/i;

function sanitizeGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !DENIED_ENV_RE.test(k) && (ALLOWED_ENV.has(k) || k.startsWith('LC_'))) clean[k] = v;
  }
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
  if (parts.some((p) => p === '.git' || p === '..' || p === '')) return null;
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

function syncPlainDir(srcDir: string, dstDir: string): string | null {
  const srcReal = realpathSync(srcDir);
  const dstReal = realpathSync(dstDir);
  const files: { readonly rel: string; readonly src: string; readonly dst: string }[] = [];
  const walk = (dir: string): boolean => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      if (e.isSymbolicLink()) return false;
      const src = join(dir, e.name);
      if (e.isDirectory()) { if (!walk(src)) return false; }
      else if (e.isFile()) {
        const rel = relative(srcReal, src);
        const safeSrc = resolveNoSymlinkPath(srcReal, rel);
        const safeDst = resolveNoSymlinkPath(dstReal, rel);
        if (!safeSrc || !safeDst) return false;
        files.push({ rel, src: safeSrc, dst: safeDst });
      }
    }
    return true;
  };
  if (!walk(srcReal)) return null;
  const hash = createHash('sha256');
  for (const f of files) {
    mkdirSync(dirname(f.dst), { recursive: true });
    copyFileSync(f.src, f.dst);
    hash.update(f.rel).update('\0').update(readFileSync(f.src));
  }
  return hash.digest('hex');
}

export function createParallelWorkspaceSlot(config: ParallelSlotConfig): WorkspaceSlotPort & { readonly cleanupAll: () => void } {
  const repoRoot = resolve(config.repoRoot);
  const baseDir = config.baseDir ?? tmpdir();
  const maxSlots = config.maxSlots ?? 4;
  const slots = new Map<string, SlotRecord>();

  const releaseSlot = async (key: string): Promise<void> => {
    const rec = slots.get(key);
    if (!rec) return;
    slots.delete(key);
    try {
      if (rec.isWorktree) {
        await runGit(repoRoot, ['worktree', 'remove', '--force', rec.slotPath]);
        await runGit(repoRoot, ['worktree', 'prune']);
      }
    } finally {
      rmSync(rec.slotRoot, { recursive: true, force: true });
    }
  };

  return {
    async acquireSlot(runId: string, unitId: string) {
      if (slots.size >= maxSlots) throw new Error(`${name}: max concurrent slots (${maxSlots}) reached`);
      const slotRoot = mkdtempSync(join(baseDir, 'berry-slot-'));
      const slotPath = join(slotRoot, 'worktree');
      let isWorktree = false;
      try {
        if (!existsSync(repoRoot) || !lstatSync(repoRoot).isDirectory()) {
          throw new Error(`${name}: repoRoot is not an existing directory: ${repoRoot}`);
        }
        const hasHead = existsSync(join(repoRoot, '.git')) && (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).exitCode === 0;
        if (hasHead && (await runGit(repoRoot, ['worktree', 'add', '--detach', slotPath, 'HEAD'])).exitCode === 0) {
          isWorktree = true;
        } else {
          rmSync(slotPath, { recursive: true, force: true });
          cpSync(repoRoot, slotPath, {
            recursive: true,
            filter: (s) => {
              if (s === repoRoot) return true;
              const b = basename(s);
              if (b === '.git' || b === 'node_modules') return false;
              try { return !lstatSync(s).isSymbolicLink(); } catch { return false; }
            },
          });
        }
        const key = resolve(slotPath);
        slots.set(key, { runId, unitId, slotRoot, slotPath, isWorktree });
        return { slotPath, release: () => releaseSlot(key) };
      } catch (err) {
        try {
          if (isWorktree) {
            await runGit(repoRoot, ['worktree', 'remove', '--force', slotPath]);
            await runGit(repoRoot, ['worktree', 'prune']);
          }
        } finally {
          rmSync(slotRoot, { recursive: true, force: true });
        }
        throw err;
      }
    },

    async integrateSlot(slotPath: string, verify: (cwd: string) => Promise<boolean>) {
      const rec = slots.get(resolve(slotPath));
      if (!rec) return { ok: false };
      if (!(await verify(rec.slotPath))) return { ok: false };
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
        if (st && (st.isSymbolicLink() || !st.isFile())) return { ok: false };
        if (st && !isWithin(slotReal, realpathSync(src))) return { ok: false };
        ops.push({ src, dst, exists: st !== null });
      }
      for (const op of ops) {
        if (op.exists) { mkdirSync(dirname(op.dst), { recursive: true }); copyFileSync(op.src, op.dst); }
        else rmSync(op.dst, { force: true });
      }
      if (changed.length > 0) {
        const added = await runGit(repoRoot, ['add', '-A', '--', ...changed]);
        if (added.exitCode !== 0) return { ok: false };
        const safeUnit = rec.unitId.replace(/[\r\n]+/g, ' ');
        const commit = await runGit(repoRoot, ['-c', 'user.name=berrycode', '-c', 'user.email=berrycode@local', 'commit', '-m', `berrycode(slot): integrate ${safeUnit}`]);
        if (commit.exitCode !== 0) return { ok: false };
      }
      const head = await runGit(repoRoot, ['rev-parse', 'HEAD']);
      return head.exitCode === 0 ? { ok: true, commitSha: head.stdout.trim() } : { ok: false };
    },

    cleanupAll() {
      let hadWorktree = false;
      for (const rec of slots.values()) {
        if (rec.isWorktree) hadWorktree = true;
        try { rmSync(rec.slotRoot, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
      slots.clear();
      if (hadWorktree) {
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
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
    slotPort.cleanupAll();
  };
  ctx.effect?.(() => dispose);
  return dispose;
}
