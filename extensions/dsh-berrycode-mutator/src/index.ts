/**
 * 可选扩展示范：Rung 5 `fast_30s` 关键守卫微变异校验器（独立计账，不占核心 7,200 LOC）。
 * 通过 Cordis `inject = ['berrycode']` 注册至 BerrycodeService，绝不修改活工作树文件。
 */
import { execFile } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  BerrycodeService, BerrycodeVerifierExt, CancelSignal, InPlaceOracleInput, OracleExecutionReceipt,
} from '../../../packages/core/src/ports.js';

export const name = 'dsh-berrycode-mutator';
export const inject = ['berrycode'] as const;

export interface MutatorContext {
  readonly berrycode?: BerrycodeService;
  readonly get?: <T = unknown>(service: string) => T | undefined;
  readonly effect?: (fn: () => (() => void) | void) => (() => void) | void;
}
export interface MutatorConfig { readonly targetPaths?: readonly string[]; readonly maxMutants?: number; readonly timeoutMs?: number; }
export interface GuardMutant {
  readonly filePath: string; readonly line: number; readonly operator: string; readonly replacement: string; readonly mutatedSource: string;
}

const FAST_30S_CAP_MS = 30_000;
const MUTATION_MAP: Readonly<Record<string, string>> = { '===': '!==', '!==': '===', '>=': '>', '<=': '<' };
const MUTATION_RE = /(===|!==|>=|<=)/g;
const SOURCE_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs']);

/** 扫描单文件代码行并生成受控边界微变异副本（纯内存，零磁盘写）。 */
export function generateGuardMutants(filePath: string, source: string, maxMutants = 6): readonly GuardMutant[] {
  const lines = source.split('\n');
  const out: GuardMutant[] = [];
  for (let i = 0; i < lines.length && out.length < maxMutants; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || /^import\s/.test(trimmed)) continue;
    for (const match of line.matchAll(MUTATION_RE)) {
      if (out.length >= maxMutants || match.index === undefined) break;
      const op = match[0];
      const repl = MUTATION_MAP[op];
      if (!repl) continue;
      const next = [...lines];
      next[i] = `${line.slice(0, match.index)}${repl}${line.slice(match.index + op.length)}`;
      out.push({ filePath, line: i + 1, operator: op, replacement: repl, mutatedSource: next.join('\n') });
    }
  }
  return out;
}

const isWithin = (rootReal: string, target: string): boolean => target === rootReal || target.startsWith(`${rootReal}${sep}`);

function resolveContainedFile(rootReal: string, rel: string): { readonly ok: true; readonly rel: string } | { readonly ok: false; readonly escaped: boolean } {
  if (!rel || rel.includes('\0') || isAbsolute(rel)) return { ok: false, escaped: true };
  const candidate = resolve(rootReal, rel);
  const norm = relative(rootReal, candidate);
  if (!norm || norm.startsWith('..') || isAbsolute(norm)) return { ok: false, escaped: true };
  const parts = norm.split(sep);
  if (parts.some((p) => p === '.git' || p === '..' || p === '')) return { ok: false, escaped: true };
  let cur = rootReal;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) return { ok: false, escaped: true };
    } catch (err) {
      return { ok: false, escaped: (err as NodeJS.ErrnoException).code !== 'ENOENT' };
    }
  }
  try {
    const st = lstatSync(candidate);
    if (!st.isFile()) return { ok: false, escaped: false };
    if (!isWithin(rootReal, realpathSync(candidate))) return { ok: false, escaped: true };
    return { ok: true, rel: norm.replace(/\\/g, '/') };
  } catch (err) {
    return { ok: false, escaped: (err as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
}

function discoverTargets(repoRootReal: string, configured?: readonly string[]): { readonly targets: string[]; readonly rejected: string[] } {
  if (configured && configured.length > 0) {
    const targets: string[] = [];
    const rejected: string[] = [];
    for (const rel of configured) {
      const res = resolveContainedFile(repoRootReal, rel);
      if (res.ok) targets.push(res.rel);
      else if (res.escaped) rejected.push(rel);
    }
    return { targets, rejected };
  }
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name)) && !/\.(?:test|spec)\./.test(entry.name)) {
        const res = resolveContainedFile(repoRootReal, relative(repoRootReal, abs));
        if (res.ok) found.push(res.rel);
      }
    }
  };
  walk(repoRootReal);
  return { targets: found, rejected: [] };
}

function runCommand(argv: readonly string[], cwd: string, timeoutMs: number): Promise<number> {
  const [bin, ...args] = argv;
  if (!bin) return Promise.resolve(1);
  return new Promise((done) => {
    execFile(bin, args, { cwd, timeout: Math.max(100, timeoutMs), shell: false }, (err) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      done(err ? (typeof code === 'number' ? code : 1) : 0);
    });
  });
}

export function createMutatorVerifier(config: MutatorConfig = {}): BerrycodeVerifierExt {
  return {
    id: name,
    async verify(input: InPlaceOracleInput, signal?: CancelSignal): Promise<OracleExecutionReceipt> {
      const started = Date.now();
      const budgetMs = Math.max(100, Math.min(config.timeoutMs ?? FAST_30S_CAP_MS, FAST_30S_CAP_MS));
      const repoRootReal = realpathSync(resolve(input.repoRoot));
      const { targets, rejected } = discoverTargets(repoRootReal, config.targetPaths);
      if (rejected.length > 0) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: 0, failedCount: rejected.length, skippedCount: 0,
          failureCategory: 'ENV_INFRA', errorCode: 'FIREWALL_BLOCKED',
          coveredPaths: [], v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: rejected out-of-repo target(s): ${rejected.join(', ')}`,
        };
      }
      const originals = new Map<string, string>();
      const mutants: GuardMutant[] = [];
      const limit = Math.max(0, Math.trunc(config.maxMutants ?? 6));
      for (const rel of targets) {
        if (mutants.length >= limit) break;
        const src = readFileSync(join(repoRootReal, rel), 'utf8');
        originals.set(rel, src);
        mutants.push(...generateGuardMutants(rel, src, limit - mutants.length));
      }
      const sandboxDir = mkdtempSync(join(tmpdir(), 'berry-mutator-'));
      let killed = 0;
      let skipped = 0;
      const survivors: string[] = [];
      try {
        cpSync(repoRootReal, sandboxDir, {
          recursive: true,
          filter: (src) => {
            if (src === repoRootReal) return true;
            const b = basename(src);
            if (b === '.git' || b === 'node_modules') return false;
            try { return !lstatSync(src).isSymbolicLink(); } catch { return false; }
          },
        });
        const sandboxReal = realpathSync(sandboxDir);
        for (const m of mutants) {
          const remaining = budgetMs - (Date.now() - started);
          if (signal?.aborted || remaining <= 50) { skipped += 1; continue; }
          const safeRes = resolveContainedFile(sandboxReal, m.filePath);
          if (!safeRes.ok) throw new Error(`${name}: target escaped sandbox: ${m.filePath}`);
          const targetAbs = join(sandboxReal, safeRes.rel);
          writeFileSync(targetAbs, m.mutatedSource, 'utf8');
          let code = 1;
          try { code = await runCommand(input.argv, sandboxReal, remaining); }
          finally { writeFileSync(targetAbs, originals.get(m.filePath) ?? '', 'utf8'); }
          if (code === 0) survivors.push(`${m.filePath}:${m.line}(${m.operator} -> ${m.replacement})`);
          else killed += 1;
        }
      } finally { rmSync(sandboxDir, { recursive: true, force: true }); }
      const ok = survivors.length === 0;
      return {
        oracleId: input.oracleId, ok, exitCode: ok ? 0 : 1, durationMs: Date.now() - started,
        passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
        ...(ok ? {} : { failureCategory: 'DETERMINISTIC_CODE_DEFECT' as const, errorCode: 'ORACLE_FAILED' as const }),
        coveredPaths: [...new Set(mutants.map((m) => m.filePath))],
        v8DiffCoverage: null,
        summary: ok
          ? `Rung 5 fast_30s mutator: killed ${killed}/${mutants.length} mutants (0 survived)`
          : `Rung 5 fast_30s mutator: ${survivors.length} surviving mutant(s): ${survivors.join(', ')}`,
      };
    },
  };
}

export function apply(ctx: MutatorContext, config: MutatorConfig = {}): () => void {
  const berrycode = ctx.berrycode ?? ctx.get?.<BerrycodeService>('berrycode');
  if (!berrycode) throw new Error(`${name}: missing required Cordis service "berrycode"`);
  const unregister = berrycode.registerVerifier(createMutatorVerifier(config));
  let disposed = false;
  const dispose = (): void => { if (!disposed) { disposed = true; unregister(); } };
  ctx.effect?.(() => dispose);
  return dispose;
}
