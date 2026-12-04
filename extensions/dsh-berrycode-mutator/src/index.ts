/**
 * 可选扩展示范：Rung 5 `fast_30s` 关键守卫微变异校验器（独立计账，不占核心 7,200 LOC）。
 * 通过 Cordis `inject = ['berrycode']` 注册至 BerrycodeService，绝不修改活工作树文件。
 */
import { spawn } from 'node:child_process';
import {
  closeSync, constants, cpSync, existsSync, fstatSync, ftruncateSync, lstatSync, mkdtempSync, openSync, readdirSync,
  readFileSync, realpathSync, rmSync, symlinkSync, writeSync,
} from 'node:fs';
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
export interface MutatorConfig {
  readonly targetPaths?: readonly string[];
  readonly maxMutants?: number;
  readonly timeoutMs?: number;
  readonly oracleIds?: readonly string[];
  readonly includePathPrefixes?: readonly string[];
}
export interface GuardMutant {
  readonly filePath: string; readonly line: number; readonly operator: string; readonly replacement: string; readonly mutatedSource: string;
}

const FAST_30S_CAP_MS = 30_000;
const MAX_MUTANTS_CAP = 64;
const KILL_GRACE_MS = 100;
const MUTATION_MAP: Readonly<Record<string, string>> = { '===': '!==', '!==': '===', '>=': '>', '<=': '<' };
const MUTATION_RE = /(===|!==|>=|<=)/g;
const SOURCE_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs']);
const BLOCKED_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'cmd', 'powershell', 'pwsh']);
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'NODE_ENV', 'CI', 'TZ', 'SYSTEMROOT', 'PATHEXT']);
const DENIED_ENV_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)|^(?:AWS|OPENAI|ANTHROPIC|DEEPSEEK|NODE_OPTIONS|LD_|DYLD_|BASH_ENV|ENV|GIT_)/i;
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of', 'else', 'do', 'default',
]);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

type CommandResult =
  | { readonly kind: 'exit'; readonly exitCode: number }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'spawn_error'; readonly code: string; readonly message: string };

class SandboxEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxEscapeError';
  }
}

function sanitizeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || DENIED_ENV_RE.test(k)) continue;
    const upper = k.toUpperCase();
    if (ALLOWED_ENV.has(upper) || upper.startsWith('LC_')) clean[k] = v;
  }
  return clean;
}

function validateArgv(argv: unknown): string | null {
  if (!Array.isArray(argv) || argv.length === 0) return 'empty argv';
  for (let i = 0; i < argv.length; i += 1) {
    const entry = argv[i];
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) {
      return `invalid argv entry at index ${i}`;
    }
  }
  const bin = argv[0] as string;
  if (bin.trim().length === 0) return 'blank executable';
  const rawBase = (bin.split(/[\\/]/).pop() ?? '').toLowerCase();
  const normalizedBase = rawBase.replace(/\.(?:exe|cmd|bat|com)$/, '');
  if (BLOCKED_SHELLS.has(normalizedBase)) return `shell executable "${rawBase}" is blocked`;
  return null;
}

/** 单遍词法遮蔽：屏蔽注释、字符串、模板字面量文本段与正则字面量，保留精确换行与字符偏移。 */
function maskNonCode(source: string): string {
  const len = source.length;
  const out: string[] = new Array(len);
  let i = 0;
  let canStartRegex = true;
  let afterDot = false;
  let pendingControlParen = false;
  let sawLineTerminator = false;
  let braceDepth = 0;
  const templateBraceStack: number[] = [];
  const parenIsControlStack: boolean[] = [];

  const scanTemplateChunk = (): void => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\') {
        out[i] = ' ';
        i += 1;
        if (i < len) {
          out[i] = source[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        out[i] = ' ';
        i += 1;
        canStartRegex = false;
        afterDot = false;
        pendingControlParen = false;
        sawLineTerminator = false;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        canStartRegex = true;
        afterDot = false;
        pendingControlParen = false;
        sawLineTerminator = false;
        return;
      }
      out[i] = ch === '\n' ? '\n' : ' ';
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }

    // Multi-line block comment
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        if (source[i] === '\n' || source[i] === '\r') sawLineTerminator = true;
        out[i] = source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Single- or double-quoted string literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out[i] = ' ';
      i += 1;
      let brokeAtNewline = false;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          out[i] = ' ';
          i += 1;
          if (i < len) {
            if (source[i] === '\r' && source[i + 1] === '\n') {
              out[i] = ' ';
              out[i + 1] = '\n';
              i += 2;
            } else {
              out[i] = source[i] === '\n' ? '\n' : ' ';
              i += 1;
            }
          }
          continue;
        }
        if (c === '\n' || c === '\r') {
          out[i] = c;
          i += 1;
          brokeAtNewline = true;
          break;
        }
        out[i] = ' ';
        i += 1;
        if (c === quote) break;
      }
      canStartRegex = brokeAtNewline;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = brokeAtNewline;
      continue;
    }

    // Template literal
    if (ch === '`') {
      out[i] = ' ';
      i += 1;
      scanTemplateChunk();
      continue;
    }

    // Regex literal (single-line lookahead to avoid false positives on division)
    if (ch === '/' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let foundEnd = -1;
      while (j < len) {
        const c = source[j]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          if (j + 1 >= len || source[j + 1] === '\n' || source[j + 1] === '\r') break;
          j += 2;
          continue;
        }
        if (c === '[') { inClass = true; j += 1; continue; }
        if (c === ']') { inClass = false; j += 1; continue; }
        if (c === '/' && !inClass) { foundEnd = j; break; }
        j += 1;
      }
      if (foundEnd !== -1) {
        while (i <= foundEnd) { out[i] = ' '; i += 1; }
        canStartRegex = false;
        afterDot = false;
        pendingControlParen = false;
        sawLineTerminator = false;
        continue;
      }
      out[i] = ch;
      i += 1;
      canStartRegex = true;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = false;
      continue;
    }

    // Template interpolation closing brace
    if (ch === '}') {
      if (templateBraceStack.length > 0 && braceDepth > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth - 1) {
        templateBraceStack.pop();
        braceDepth -= 1;
        out[i] = ' ';
        i += 1;
        scanTemplateChunk();
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      out[i] = ch;
      i += 1;
      canStartRegex = true;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = false;
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      out[i] = ch;
      i += 1;
      canStartRegex = true;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = false;
      continue;
    }

    // Whitespace preserves canStartRegex, afterDot, and pendingControlParen
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      if (ch === '\n' || ch === '\r') sawLineTerminator = true;
      out[i] = ch;
      i += 1;
      continue;
    }

    // Identifier or keyword
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      const start = i;
      while (i < len) {
        const c = source[i]!;
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$') {
          out[i] = c;
          i += 1;
        } else break;
      }
      const word = source.slice(start, i);
      if (afterDot) {
        canStartRegex = false;
        pendingControlParen = false;
      } else {
        canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
        if (CONTROL_PAREN_KEYWORDS.has(word)) {
          pendingControlParen = true;
        } else if (word !== 'await') {
          pendingControlParen = false;
        }
      }
      afterDot = false;
      sawLineTerminator = false;
      continue;
    }

    // Numeric literal
    if (ch >= '0' && ch <= '9') {
      while (i < len) {
        const c = source[i]!;
        if ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '.') {
          out[i] = c;
          i += 1;
        } else break;
      }
      canStartRegex = false;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = false;
      continue;
    }

    // Postfix/prefix ++ and --
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out[i] = ch;
      out[i + 1] = next;
      i += 2;
      canStartRegex = false;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = false;
      continue;
    }

    // Spread/rest ...
    if (ch === '.' && next === '.' && source[i + 2] === '.') {
      out[i] = '.';
      out[i + 1] = '.';
      out[i + 2] = '.';
      i += 3;
      canStartRegex = true;
      afterDot = false;
      pendingControlParen = false;
      sawLineTerminator = false;
      continue;
    }

    out[i] = ch;
    i += 1;
    if (ch === '(') {
      parenIsControlStack.push(pendingControlParen);
      pendingControlParen = false;
      afterDot = false;
      canStartRegex = true;
    } else if (ch === ')') {
      canStartRegex = parenIsControlStack.pop() ?? false;
      pendingControlParen = false;
      afterDot = false;
    } else if (ch === ']') {
      canStartRegex = false;
      pendingControlParen = false;
      afterDot = false;
    } else if (ch === '.') {
      canStartRegex = false;
      pendingControlParen = false;
      afterDot = true;
    } else if (ch === '!') {
      canStartRegex = canStartRegex || sawLineTerminator;
      pendingControlParen = false;
      afterDot = false;
    } else {
      canStartRegex = true;
      pendingControlParen = false;
      afterDot = false;
    }
    sawLineTerminator = false;
  }

  return out.join('');
}

/** 扫描单文件代码行并生成受控边界微变异副本（纯内存，零磁盘写）。 */
export function generateGuardMutants(filePath: string, source: string, maxMutants = 6): readonly GuardMutant[] {
  const limit = Number.isFinite(maxMutants) ? Math.max(0, Math.min(Math.trunc(maxMutants), MAX_MUTANTS_CAP)) : 6;
  if (limit <= 0) return [];
  const lines = source.split('\n');
  const maskedLines = maskNonCode(source).split('\n');
  const out: GuardMutant[] = [];
  for (let i = 0; i < lines.length && out.length < limit; i += 1) {
    const line = lines[i] ?? '';
    const maskedLine = maskedLines[i] ?? '';
    const trimmed = maskedLine.trim();
    if (!trimmed || /^import(?:\s|[{*'"])/.test(trimmed)) continue;
    for (const match of maskedLine.matchAll(MUTATION_RE)) {
      if (out.length >= limit || match.index === undefined) break;
      const op = match[0];
      if ((op === '<=' || op === '>=') && match.index > 0) {
        const prevCh = line[match.index - 1];
        if (prevCh === '<' || prevCh === '>') continue;
      }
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
  if (parts.some((p) => p.toLowerCase() === '.git' || p === '..' || p === '')) return { ok: false, escaped: true };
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

function writeContainedFileNoFollow(sandboxReal: string, relPath: string, content: string): void {
  const safeRes = resolveContainedFile(sandboxReal, relPath);
  if (!safeRes.ok) throw new SandboxEscapeError(`${name}: target escaped sandbox: ${relPath}`);
  const targetAbs = join(sandboxReal, safeRes.rel);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') {
      throw new SandboxEscapeError(`${name}: inaccessible target in sandbox (${code}): ${relPath}`);
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new SandboxEscapeError(`${name}: unsafe target file in sandbox: ${relPath}`);
  }
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(targetAbs, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === 'ELOOP' || code === 'EMLINK' || code === 'ENOENT' ||
      code === 'EISDIR' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM'
    ) {
      throw new SandboxEscapeError(`${name}: refused unsafe target in sandbox (${code}): ${relPath}`);
    }
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1 || fst.dev !== st.dev || fst.ino !== st.ino) {
      throw new SandboxEscapeError(`${name}: target file changed before write in sandbox: ${relPath}`);
    }
    ftruncateSync(fd, 0);
    const buf = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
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
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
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

function killProcessTree(pid: number | undefined, childKill: (sig: NodeJS.Signals) => boolean, sig: NodeJS.Signals): void {
  if (process.platform !== 'win32' && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fallback to direct child kill if process group no longer exists or is unavailable
    }
  }
  try { childKill(sig); } catch { /* best-effort */ }
}

function runCommand(argv: readonly string[], cwd: string, timeoutMs: number, signal?: CancelSignal): Promise<CommandResult> {
  const [bin, ...args] = argv;
  if (!bin) return Promise.resolve({ kind: 'spawn_error', code: 'EINVAL', message: 'missing binary' });
  if (signal?.aborted) return Promise.resolve({ kind: 'aborted' });

  const effectiveTimeout = Number.isFinite(timeoutMs) ? Math.max(100, timeoutMs) : FAST_30S_CAP_MS;

  return new Promise<CommandResult>((done) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killing = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    const child = spawn(bin, args, {
      cwd,
      env: sanitizeChildEnv(process.env),
      shell: false,
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });

    const abortTarget = signal as (CancelSignal & {
      addEventListener?: (type: string, listener: () => void, options?: { once?: boolean }) => void;
      removeEventListener?: (type: string, listener: () => void) => void;
    }) | undefined;

    const terminate = (reason: 'timeout' | 'aborted'): void => {
      if (reason === 'aborted') aborted = true;
      else timedOut = true;
      if (killing || settled) return;
      killing = true;
      killProcessTree(child.pid, (sig) => child.kill(sig), 'SIGTERM');
      graceTimer = setTimeout(() => {
        killProcessTree(child.pid, (sig) => child.kill(sig), 'SIGKILL');
      }, KILL_GRACE_MS);
      graceTimer.unref();
    };

    const onAbort = (): void => terminate('aborted');

    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      if (abortTarget && typeof abortTarget.removeEventListener === 'function') {
        try { abortTarget.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
      // Best-effort reap of any remaining grandchildren in the detached process group
      if (process.platform !== 'win32' && child.pid !== undefined && child.pid > 0) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      done(result);
    };

    child.once('error', (err: NodeJS.ErrnoException) => {
      finish({ kind: 'spawn_error', code: String(err.code ?? 'SPAWN_ERROR'), message: err.message });
    });

    child.once('close', (code) => {
      if (aborted) finish({ kind: 'aborted' });
      else if (timedOut) finish({ kind: 'timeout' });
      else finish({ kind: 'exit', exitCode: code ?? 1 });
    });

    timeoutTimer = setTimeout(() => terminate('timeout'), effectiveTimeout);
    timeoutTimer.unref();

    if (signal) {
      if (signal.aborted) {
        terminate('aborted');
      } else {
        if (abortTarget && typeof abortTarget.addEventListener === 'function') {
          abortTarget.addEventListener('abort', onAbort, { once: true });
        }
        pollTimer = setInterval(() => {
          if (signal.aborted) terminate('aborted');
        }, 50);
        pollTimer.unref();
      }
    }
  });
}

const NON_JS_RUNNERS = new Set(['go', 'cargo', 'rustc', 'python', 'python3', 'pytest', 'ruby', 'java', 'mvn', 'gradle', 'dotnet']);
const WRAPPER_RUNNERS = new Set(['pnpm', 'npx', 'yarn', 'npm', 'bun', 'uv', 'poetry']);
const MONOREPO_ROOT_DIRS = new Set(['services', 'packages', 'apps', 'libs', 'modules']);

function isJsTsOracleArgv(argv: readonly string[]): boolean {
  let idx = 0;
  const baseOf = (s: string): string => (s.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  let head = baseOf(argv[0] ?? '');
  if (WRAPPER_RUNNERS.has(head)) {
    idx = argv[1] === 'exec' || argv[1] === 'run' ? 2 : 1;
    head = baseOf(argv[idx] ?? '');
  }
  return !NON_JS_RUNNERS.has(head);
}

const normPrefix = (p: string): string => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
const matchesPrefix = (rel: string, prefix: string): boolean => {
  const n = normPrefix(prefix);
  return n === '' || rel === n || rel.startsWith(`${n}/`);
};

function inferOracleScopePrefixes(repoRootReal: string, input: InPlaceOracleInput, relCwd = ''): readonly string[] | null {
  if (relCwd) return [relCwd];
  const closurePaths = Object.keys(input.lockedClosureHashes ?? {})
    .map((p) => normPrefix(p))
    .filter((p) => p && !p.startsWith('node_modules/') && !/^(?:package\.json|tsconfig(?:\.[^/]+)?\.json|(?:vitest|jest)\.config\.[^/]+|pytest\.ini|pyproject\.toml|go\.mod|Cargo\.toml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|\.env(?:\.[^/]+)?)$/.test(p));
  if (closurePaths.length === 0) return null;
  const prefixes = new Set<string>();
  for (const rel of closurePaths) {
    const parts = rel.split('/');
    let pkgPrefix: string | null = null;
    for (let i = parts.length - 1; i >= 1; i -= 1) {
      const dir = parts.slice(0, i).join('/');
      let hasPkg = false;
      try {
        hasPkg = lstatSync(join(repoRootReal, dir, 'package.json')).isFile() || lstatSync(join(repoRootReal, dir, 'tsconfig.json')).isFile();
      } catch { /* ignore */ }
      if (hasPkg) { pkgPrefix = dir; break; }
    }
    if (!pkgPrefix && parts.length >= 3 && MONOREPO_ROOT_DIRS.has(parts[0]!)) pkgPrefix = `${parts[0]}/${parts[1]}`;
    if (!pkgPrefix) return null;
    prefixes.add(pkgPrefix);
  }
  return [...prefixes];
}

export function createMutatorVerifier(config: MutatorConfig = {}): BerrycodeVerifierExt {
  return {
    id: name,
    mode: 'chain',
    async verify(input: InPlaceOracleInput, signal?: CancelSignal): Promise<OracleExecutionReceipt> {
      const started = Date.now();
      const argvError = validateArgv(input.argv);
      if (argvError !== null) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: 0, failedCount: 0, skippedCount: 0,
          failureCategory: 'ENV_INFRA', errorCode: 'FIREWALL_BLOCKED',
          coveredPaths: [], v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: rejected argv (${argvError})`,
        };
      }
      const skipReceipt = (reason: string): OracleExecutionReceipt => ({
        oracleId: input.oracleId, ok: true, exitCode: 0, durationMs: Date.now() - started,
        passedCount: 0, failedCount: 0, skippedCount: 0,
        coveredPaths: [], v8DiffCoverage: null,
        summary: `Rung 5 fast_30s mutator: skipped (${reason})`,
      });
      if (config.oracleIds && config.oracleIds.length > 0 && !config.oracleIds.includes(input.oracleId)) {
        return skipReceipt(`oracle ${input.oracleId} out of scope`);
      }
      if (!isJsTsOracleArgv(input.argv)) {
        return skipReceipt('non-JS/TS oracle');
      }

      const rawTimeout = config.timeoutMs !== undefined && Number.isFinite(config.timeoutMs) ? config.timeoutMs : FAST_30S_CAP_MS;
      const budgetMs = Math.max(100, Math.min(rawTimeout, FAST_30S_CAP_MS));
      const repoRootReal = realpathSync(resolve(input.repoRoot));
      let relCwd = '';
      if (input.cwd) {
        let realCwd: string;
        try {
          realCwd = realpathSync(isAbsolute(input.cwd) ? resolve(input.cwd) : resolve(repoRootReal, input.cwd));
        } catch {
          return {
            oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
            passedCount: 0, failedCount: 0, skippedCount: 0,
            failureCategory: 'ENV_INFRA', errorCode: 'FIREWALL_BLOCKED',
            coveredPaths: [], v8DiffCoverage: null,
            summary: `Rung 5 fast_30s mutator: rejected missing/unresolvable cwd (${input.cwd})`,
          };
        }
        if (!isWithin(repoRootReal, realCwd) || !lstatSync(realCwd).isDirectory()) {
          return {
            oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
            passedCount: 0, failedCount: 0, skippedCount: 0,
            failureCategory: 'ENV_INFRA', errorCode: 'FIREWALL_BLOCKED',
            coveredPaths: [], v8DiffCoverage: null,
            summary: `Rung 5 fast_30s mutator: rejected out-of-repo cwd (${input.cwd})`,
          };
        }
        relCwd = normPrefix(relative(repoRootReal, realCwd));
      }
      const { targets: discoveredTargets, rejected } = discoverTargets(repoRootReal, config.targetPaths);
      if (rejected.length > 0) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: 0, failedCount: rejected.length, skippedCount: 0,
          failureCategory: 'ENV_INFRA', errorCode: 'FIREWALL_BLOCKED',
          coveredPaths: [], v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: rejected out-of-repo target(s): ${rejected.join(', ')}`,
        };
      }
      const configPrefixes = config.includePathPrefixes?.filter(Boolean) ?? [];
      const oraclePrefixes = inferOracleScopePrefixes(repoRootReal, input, relCwd);
      const targets = discoveredTargets.filter((rel) =>
        (configPrefixes.length === 0 || configPrefixes.some((p) => matchesPrefix(rel, p)))
        && (oraclePrefixes === null || oraclePrefixes.some((p) => matchesPrefix(rel, p))),
      );
      if (targets.length === 0) {
        return skipReceipt('0 in-scope targets');
      }
      const originals = new Map<string, string>();
      const mutants: GuardMutant[] = [];
      const rawMax = config.maxMutants !== undefined && Number.isFinite(config.maxMutants) ? config.maxMutants : 6;
      const limit = Math.max(0, Math.min(Math.trunc(rawMax), MAX_MUTANTS_CAP));
      for (const rel of targets) {
        if (mutants.length >= limit) break;
        const src = readFileSync(join(repoRootReal, rel), 'utf8');
        originals.set(rel, src);
        mutants.push(...generateGuardMutants(rel, src, limit - mutants.length));
      }
      const sandboxDir = mkdtempSync(join(tmpdir(), 'berry-mutator-'));
      let killed = 0;
      let skipped = 0;
      let aborted = Boolean(signal?.aborted);
      let spawnFailure: { readonly code: string; readonly message: string } | null = null;
      let escapeFailure: string | null = null;
      const survivors: string[] = [];
      try {
        cpSync(repoRootReal, sandboxDir, {
          recursive: true,
          filter: (src) => {
            if (src === repoRootReal) return true;
            const b = basename(src);
            if (b === '.git' || b === 'node_modules') return false;
            try {
              const st = lstatSync(src);
              return st.isFile() || st.isDirectory();
            } catch {
              return false;
            }
          },
        });
        const sandboxReal = realpathSync(sandboxDir);
        const execCwd = relCwd ? join(sandboxReal, relCwd) : sandboxReal;
        const linkNodeModules = (srcDir: string, dstDir: string): void => {
          const srcNm = join(srcDir, 'node_modules');
          const dstNm = join(dstDir, 'node_modules');
          if (existsSync(srcNm) && !existsSync(dstNm)) {
            try { symlinkSync(srcNm, dstNm, 'dir'); } catch { /* best-effort */ }
          }
        };
        linkNodeModules(repoRootReal, sandboxReal);
        if (relCwd) linkNodeModules(join(repoRootReal, relCwd), execCwd);

        if (signal?.aborted || aborted) {
          aborted = true;
          skipped = mutants.length;
        } else {
          // V2-R10: Mandatory unmutated baseline-green precheck prevents 100% false-green killed scores.
          const baselineRemaining = budgetMs - (Date.now() - started);
          const baselineRes = await runCommand(input.argv, execCwd, Math.max(500, baselineRemaining), signal);
          if (baselineRes.kind === 'aborted') {
            aborted = true;
            skipped = mutants.length;
          } else if (baselineRes.kind === 'spawn_error') {
            spawnFailure = { code: baselineRes.code, message: baselineRes.message };
          } else if (baselineRes.kind !== 'exit' || baselineRes.exitCode !== 0) {
            spawnFailure = {
              code: 'BASELINE_FAILED',
              message: `Unmutated sandbox baseline failed (${baselineRes.kind}${baselineRes.kind === 'exit' ? ` exit=${baselineRes.exitCode}` : ''}); refusing false-green mutation score`,
            };
          }
        }

        for (const m of spawnFailure || aborted ? [] : mutants) {
          if (signal?.aborted || aborted) { aborted = true; skipped += 1; continue; }
          const remaining = budgetMs - (Date.now() - started);
          if (remaining <= 50) { skipped += 1; continue; }
          writeContainedFileNoFollow(sandboxReal, m.filePath, m.mutatedSource);
          let cmdRes: CommandResult = { kind: 'exit', exitCode: 1 };
          try {
            cmdRes = await runCommand(input.argv, execCwd, remaining, signal);
          } finally {
            writeContainedFileNoFollow(sandboxReal, m.filePath, originals.get(m.filePath) ?? '');
          }
          if (cmdRes.kind === 'spawn_error') {
            spawnFailure = { code: cmdRes.code, message: cmdRes.message };
            break;
          }
          if (cmdRes.kind === 'aborted') {
            aborted = true;
            skipped += 1;
            continue;
          }
          if (cmdRes.kind === 'timeout') {
            killed += 1;
          } else if (cmdRes.exitCode === 0) {
            survivors.push(`${m.filePath}:${m.line}(${m.operator} -> ${m.replacement})`);
          } else {
            killed += 1;
          }
        }
      } catch (err) {
        if (err instanceof SandboxEscapeError) {
          escapeFailure = err.message;
        } else {
          throw err;
        }
      } finally {
        rmSync(sandboxDir, { recursive: true, force: true });
      }

      const coveredPaths = [...new Set(mutants.map((m) => m.filePath))];
      if (escapeFailure !== null) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
          failureCategory: 'ENV_INFRA', errorCode: 'FIREWALL_BLOCKED',
          coveredPaths, v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: blocked sandbox escape (${escapeFailure})`,
        };
      }
      if (spawnFailure !== null) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
          failureCategory: 'ENV_INFRA', errorCode: 'INFRA_UNHEALTHY',
          coveredPaths, v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: failed to spawn verifier (${spawnFailure.code}: ${spawnFailure.message})`,
        };
      }
      if (aborted || signal?.aborted) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
          failureCategory: 'ENV_INFRA', errorCode: 'INFRA_UNHEALTHY',
          coveredPaths, v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: aborted (${killed} killed, ${skipped} skipped)`,
        };
      }
      if (mutants.length > 0 && skipped === mutants.length) {
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
          failureCategory: 'ENV_INFRA', errorCode: 'INFRA_UNHEALTHY',
          coveredPaths, v8DiffCoverage: null,
          summary: `Rung 5 fast_30s mutator: budget exhausted before testing any mutant (0/${mutants.length}, ${skipped} skipped)`,
        };
      }
      if (skipped > 0) {
        // 预算在测完基线后中途耗尽：未跑的 mutant 不是「被杀死」的证据，分数不完整就不得判绿。
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: Date.now() - started,
          passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
          failureCategory: 'ENV_INFRA', errorCode: 'INFRA_UNHEALTHY',
          coveredPaths, v8DiffCoverage: null,
          summary:
            `Rung 5 fast_30s mutator: budget exhausted before testing all mutants ` +
            `(${killed}/${mutants.length} killed, ${survivors.length} survived, ${skipped} skipped); refusing a partial mutation score`,
        };
      }
      const ok = survivors.length === 0;
      return {
        oracleId: input.oracleId, ok, exitCode: ok ? 0 : 1, durationMs: Date.now() - started,
        passedCount: killed, failedCount: survivors.length, skippedCount: skipped,
        ...(ok ? {} : { failureCategory: 'DETERMINISTIC_CODE_DEFECT' as const, errorCode: 'ORACLE_FAILED' as const }),
        coveredPaths,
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
  let effectDisposer: (() => void) | void;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const eff = effectDisposer;
    effectDisposer = undefined;
    try { unregister(); } finally {
      if (typeof eff === 'function') eff();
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
