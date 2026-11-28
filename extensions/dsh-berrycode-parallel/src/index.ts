/**
 * 可选扩展示范：多槽并发工作树端口（WorkspaceSlotPort，独立计账，不占核心 7,200 LOC）。
 * 通过 Cordis `inject = ['berrycode']` 注册至 BerrycodeService，集成前强制执行 `verify(slotPath)`。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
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

const GIT_PREFIX = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

function runGit(cwd: string, args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return new Promise((done) => {
    execFile('git', [...GIT_PREFIX, ...args], { cwd, shell: false, encoding: 'utf8' }, (err, stdout) => {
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

function syncPlainDir(srcDir: string, dstDir: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const src = join(dir, e.name);
      if (e.isDirectory()) walk(src);
      else if (e.isFile()) {
        const rel = relative(srcDir, src);
        const dst = join(dstDir, rel);
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(src, dst);
        hash.update(rel).update('\0').update(readFileSync(src));
      }
    }
  };
  walk(srcDir);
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
    if (rec.isWorktree) {
      await runGit(repoRoot, ['worktree', 'remove', '--force', rec.slotPath]);
      await runGit(repoRoot, ['worktree', 'prune']);
    }
    rmSync(rec.slotRoot, { recursive: true, force: true });
  };

  return {
    async acquireSlot(runId: string, unitId: string) {
      if (slots.size >= maxSlots) throw new Error(`${name}: max concurrent slots (${maxSlots}) reached`);
      const slotRoot = mkdtempSync(join(baseDir, 'berry-slot-'));
      const slotPath = join(slotRoot, 'worktree');
      const hasHead = existsSync(join(repoRoot, '.git')) && (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).exitCode === 0;
      let isWorktree = false;
      if (hasHead && (await runGit(repoRoot, ['worktree', 'add', '--detach', slotPath, 'HEAD'])).exitCode === 0) {
        isWorktree = true;
      } else {
        cpSync(repoRoot, slotPath, { recursive: true, filter: (s) => { const b = basename(s); return b !== '.git' && b !== 'node_modules'; } });
      }
      const key = resolve(slotPath);
      slots.set(key, { runId, unitId, slotRoot, slotPath, isWorktree });
      return { slotPath, release: () => releaseSlot(key) };
    },

    async integrateSlot(slotPath: string, verify: (cwd: string) => Promise<boolean>) {
      const rec = slots.get(resolve(slotPath));
      if (!rec) return { ok: false };
      if (!(await verify(rec.slotPath))) return { ok: false };
      if (!rec.isWorktree) return { ok: true, commitSha: syncPlainDir(rec.slotPath, repoRoot) };
      const status = await runGit(rec.slotPath, ['status', '--porcelain', '-uall', '-z']);
      const changed = parsePorcelainZ(status.stdout);
      for (const rel of changed) {
        const src = join(rec.slotPath, rel);
        const dst = join(repoRoot, rel);
        if (existsSync(src)) { mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); }
        else rmSync(dst, { force: true });
      }
      if (changed.length > 0) {
        await runGit(repoRoot, ['add', '-A', '--', ...changed]);
        const commit = await runGit(repoRoot, ['-c', 'user.name=berrycode', '-c', 'user.email=berrycode@local', 'commit', '-m', `berrycode(slot): integrate ${rec.unitId}`]);
        if (commit.exitCode !== 0) return { ok: false };
      }
      const head = await runGit(repoRoot, ['rev-parse', 'HEAD']);
      return head.exitCode === 0 ? { ok: true, commitSha: head.stdout.trim() } : { ok: false };
    },

    cleanupAll() {
      for (const rec of slots.values()) rmSync(rec.slotRoot, { recursive: true, force: true });
      slots.clear();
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
