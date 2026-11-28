/**
 * R1–R4 写前红线、3 桶故障分诊与被动 Red Receipt（Layer 0 纯判定）。
 * 判定口径见 .agents/plans/core/design.md §4；取证与对账动作归 engines。
 */
import type { BerryErrorCode, FailureCategory, OracleKind, WorkUnitRecord } from './types.js';

export type FirewallViolationCode =
  | 'R1_CONTROL_PLANE'
  | 'R1_CREDENTIAL'
  | 'R2_ESCAPE'
  | 'R2_NON_GOAL'
  | 'R2_OUT_OF_LEASE'
  | 'R3_DESTRUCTIVE'
  | 'R3_OBFUSCATED_PIPE'
  | 'R3_NEW_SCRIPT'
  | 'R4_LOCKED_TEST'
  | 'R4_HARDLINK';

export interface FirewallViolation {
  readonly code: FirewallViolationCode;
  readonly path: string;
  readonly detail: string;
}

export interface FirewallContext {
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly homeDir: string;
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosurePaths: readonly string[];
  /** 活跃 NG 需求的写禁区 glob。 */
  readonly forbiddenGlobs: readonly string[];
  /** 当前工作单元的允许写域租约 glob；未传或空数组表示不启用租约白名单。 */
  readonly allowedWriteGlobs?: readonly string[];
  /** 引擎实测的 POSIX 硬链接违规（nlink !== 1）。 */
  readonly hardlinkViolations?: readonly { readonly path: string; readonly nlink: number }[];
}

export interface WriteIntent {
  readonly paths: readonly string[];
  readonly tool: string;
}

export interface FirewallDecision {
  readonly ok: boolean;
  readonly violations: readonly FirewallViolation[];
}

/** 折叠 `.`、`..` 与重复分隔符；保留绝对路径语义。 */
export function normalizePosixPath(input: string): string {
  const absolute = input.startsWith('/');
  const parts: string[] = [];
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(segment);
  }
  return (absolute ? '/' : '') + parts.join('/');
}

const REGEX_SPECIAL = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);

/** 支持 `**`、`*`、`?` 的最简 glob；`**\/` 匹配零或多层目录。 */
export function globToRegExp(glob: string): RegExp {
  const p: string[] = [];
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] as string, prev = p[p.length - 1];
    if (ch === '*' && glob[i + 1] === '*') {
      const sl = glob[i + 2] === '/'; i += sl ? 2 : 1;
      if (sl) { if (prev !== '.*' && prev !== '(?:.*/)?') p.push('(?:.*/)?'); }
      else if (prev === '.*' || prev === '[^/]*' || prev === '(?:.*/)?') p[p.length - 1] = '.*'; else p.push('.*');
    } else if (ch === '*') { if (prev !== '.*' && prev !== '[^/]*') p.push('[^/]*'); }
    else p.push(ch === '?' ? '[^/]' : REGEX_SPECIAL.has(ch) ? `\\${ch}` : ch);
  }
  return new RegExp(`^${p.join('')}$`, 's');
}

export function globMatches(glob: string, path: string): boolean {
  const n = path.length;
  let prev = new Uint8Array(n + 1), next = new Uint8Array(n + 1); prev[0] = 1;
  for (let i = 0; i < glob.length; i += 1) {
    next.fill(0); const ch = glob[i]!;
    if (ch === '*' && glob[i + 1] === '*') {
      const sl = glob[i + 2] === '/'; i += sl ? 2 : 1;
      for (let p = 0, seen = false; p <= n; p += 1) { if (prev[p]) { seen = true; next[p] = 1; } if (seen && (!sl || (p < n && path[p] === '/'))) next[sl ? p + 1 : p] = 1; }
    } else if (ch === '*') for (let p = 0, run = false; p <= n; p += 1) { if (prev[p]) run = true; if (run) next[p] = 1; if (p < n && path[p] === '/') run = false; }
    else for (let p = 0; p < n; p += 1) if (prev[p] && (ch === '?' ? path[p] !== '/' : path[p] === ch)) next[p + 1] = 1;
    [prev, next] = [next, prev];
  }
  return prev[n] === 1;
}

const isUnder = (path: string, prefix: string): boolean => {
  const base = normalizePosixPath(prefix);
  return path === base || path.startsWith(`${base}/`);
};

function isCredentialPath(path: string, homeDir: string): boolean {
  const home = normalizePosixPath(homeDir);
  if (['.ssh', '.aws', '.oppo-agent'].some((dir) => isUnder(path, `${home}/${dir}`))) return true;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return /USER-TOKEN\.txt$/i.test(base) || base.toLowerCase().startsWith('.env');
}

const isControlPlane = (path: string, dshHome: string): boolean => isUnder(path, `${normalizePosixPath(dshHome)}/berrycode`);
const stripDotSlash = (pattern: string): string => pattern.replace(/^(?:\.\/)+/, '');
const resolveWritePath = (raw: string, root: string, homeDir: string): string =>
  normalizePosixPath(raw === '~' || raw.startsWith('~/') ? `${homeDir}${raw.slice(1)}` : raw.startsWith('/') ? raw : `${root}/${raw}`);
const globMatchesAny = (glob: string, rel: string, abs: string): boolean =>
  globMatches(stripDotSlash(glob), rel) || globMatches(stripDotSlash(glob), abs);
const relativeToRepo = (path: string, repoRoot: string): string => {
  const root = normalizePosixPath(repoRoot);
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
};

function isLocked(path: string, locked: readonly string[], root: string): boolean {
  const relative = relativeToRepo(path, root);
  return locked.some((rawEntry) => {
    const entry = stripDotSlash(rawEntry);
    const normalized = normalizePosixPath(entry.startsWith('/') ? entry : `${root}/${entry}`);
    return isUnder(path, normalized) || ((entry.includes('*') || entry.includes('?')) && (globMatches(entry, relative) || globMatches(entry, path)));
  });
}

/** 写前判定：任一违规即整体拒绝（fail-closed）。 */
export function evaluateWrite(intent: WriteIntent, ctx: FirewallContext): FirewallDecision {
  const violations: FirewallViolation[] = [];
  const hardlinks = ctx.hardlinkViolations ?? [];
  const allowed = ctx.allowedWriteGlobs ?? [];
  const root = normalizePosixPath(ctx.repoRoot);
  const check = (path: string): FirewallViolation | null => {
    if (isControlPlane(path, ctx.dshHome)) return { code: 'R1_CONTROL_PLANE', path, detail: '命中仓外控制面 $DSH_HOME/berrycode/**' };
    if (isCredentialPath(path, ctx.homeDir)) return { code: 'R1_CREDENTIAL', path, detail: '命中敏感凭据禁区' };
    if (path !== root && !path.startsWith(`${root}/`)) return { code: 'R2_ESCAPE', path, detail: '越出仓库边界（含 symlink 逃逸与嵌套子模块）' };
    const rel = relativeToRepo(path, root);
    if (ctx.forbiddenGlobs.some((g) => globMatchesAny(g, rel, path))) return { code: 'R2_NON_GOAL', path, detail: '命中 Non-Goal 写禁区' };
    if (allowed.length > 0 && !allowed.some((g) => globMatchesAny(g, rel, path))) return { code: 'R2_OUT_OF_LEASE', path, detail: '越出当前单元允许写域租约' };
    if (isLocked(path, ctx.lockedTestPaths, root)) return { code: 'R4_LOCKED_TEST', path, detail: '命中锁定测试' };
    if (isLocked(path, ctx.lockedClosurePaths, root)) return { code: 'R4_LOCKED_TEST', path, detail: '命中测试底座闭包' };
    const bad = hardlinks.find((e) => resolveWritePath(e.path, root, ctx.homeDir) === path && e.nlink !== 1);
    return bad ? { code: 'R4_HARDLINK', path, detail: `受保护路径 nlink=${bad.nlink}，疑似硬链接穿透` } : null;
  };
  for (const raw of intent.paths) {
    const v = check(resolveWritePath(raw, root, ctx.homeDir));
    if (v) violations.push(v);
  }
  return { ok: violations.length === 0, violations };
}

export interface ShellCommand {
  readonly argv: readonly string[];
  /** 宿主探测到命令在仓内新建脚本文件。 */
  readonly createsLocalScript?: boolean;
  /** 宿主 OS 沙箱为 danger-full-access 时置 true，高危命令收紧为需确认。 */
  readonly weakSandbox?: boolean;
}

export type ShellDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: FirewallViolationCode; readonly detail: string; readonly requiresConfirmation: boolean };

const DESTRUCTIVE_BINARIES = new Set(['mkfs', 'shred', 'wipefs']);
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell']);
const CMD_WRAPPERS = new Set(['env', 'sudo', 'command', 'nohup', 'timeout', 'exec', 'nice']);
const WRAPPER_ARG_OPTS: Record<string, ReadonlySet<string>> = {
  env: new Set(['-u', '-C', '--unset', '--chdir']),
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-U']),
  timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
  nice: new Set(['-n', '--adjustment']),
  exec: new Set(['-a']),
};
const DESTRUCTIVE_SQL_RE = /\b(DROP\s+(DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i;
const GIT_INDEX_TAMPER_RE = /\bgit\b[^\n;|&]*\bupdate-index\b[^\n;|&]*--(?:skip-worktree|assume-unchanged)\b/;
const EVAL_DYNAMIC_RE = /\beval\s+[^\n;|&]*(?:\$\(|\$\{?[A-Za-z_0-9]|`)/;
const PROC_SUB_RE = /(?:^|[;&|\s])(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|pwsh|powershell)|source|\.)(?:\s+(?:-[\w-]+|<))*\s*<\(/;
const BASE64_PIPE_RE = /\bbase64\s+(?:-[dD]|--decode)(?:\s+[^\s|;&]+)*\s*\|/;

const escSkip = (s: string, i: number): number => (s[i + 1] === '\n' ? 1 : s[i + 1] === '\r' && s[i + 2] === '\n' ? 2 : 0);
const nextCh = (s: string, i: number): number => { let j = i + 1; while (s[j] === '\\') { const sk = escSkip(s, j); if (!sk) break; j += sk + 1; } return j; };
const ANSI_C_ESC: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
function decodeAnsiC(s: string): string {
  let out = '', d: string;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '\\' || i + 1 >= s.length) { if (s[i] === '\0') break; out += s[i]; continue; }
    const c = s[i + 1]!, m = /^x([0-9a-fA-F]{1,2})|^([0-7]{1,3})|^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})/.exec(s.slice(i + 1, i + 10));
    if (Object.hasOwn(ANSI_C_ESC, c)) { d = ANSI_C_ESC[c]!; i += 1; }
    else if (m) { const cp = m[2] ? parseInt(m[2], 8) & 0xff : parseInt((m[1] ?? m[3] ?? m[4])!, 16); d = cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; i += m[0].length; }
    else if (c === 'c' && i + 2 < s.length) { const x = s[i + 2]!; d = String.fromCodePoint(x.charCodeAt(0) & 0x1f); i += x === '\\' && s[i + 3] === '\\' ? 3 : 2; }
    else { d = `\\${c}`; i += 1; }
    if (d === '\0') break; out += d;
  }
  return out;
}

function splitShellSegments(script: string, splitOps = true): string[][] {
  const segments: string[][] = [];
  let cur: string[] = [], tok = '', hasTok = false, quote: "'" | '"' | '' = '';
  const pushTok = (): void => { if (hasTok) { cur.push(tok); tok = ''; hasTok = false; } };
  const pushSeg = (): void => { pushTok(); if (cur.length > 0) { segments.push(cur); cur = []; } };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] as string;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < script.length) { const sk = escSkip(script, i); if (sk) i += sk; else { tok += script[++i]; hasTok = true; } }
      else if (ch === quote) quote = '';
      else { tok += ch; hasTok = true; }
    } else if (ch === '\\' && i + 1 < script.length) { const sk = escSkip(script, i); if (sk) i += sk; else { tok += script[++i]; hasTok = true; } }
    else if (ch === '$') {
      const n = nextCh(script, i); hasTok = true;
      if (script[n] === '$') { tok += '$$'; i = n; } else if (script[n] === '"') { quote = '"'; i = n; } else if (script[n] === "'") { let j = n + 1; for (; j < script.length && script[j] !== "'"; j += 1) if (script[j] === '\\' && j + 1 < script.length) j += 1; tok += decodeAnsiC(script.slice(n + 1, j)); i = j; } else tok += ch;
    } else if (ch === "'" || ch === '"') { quote = ch; hasTok = true; }
    else if (splitOps && (ch === ';' || ch === '\n' || ch === '\r' || ch === '|')) { if (ch === '|' && script[i + 1] === '|') i += 1; pushSeg(); }
    else if (splitOps && ch === '&' && script[i + 1] === '&') { i += 1; pushSeg(); }
    else if (/\s/.test(ch)) pushTok();
    else { tok += ch; hasTok = true; }
  }
  pushSeg();
  return segments;
}

function unwrapArgv(argv: readonly string[]): { readonly cmd: readonly string[]; readonly envScript: string | null } {
  let cur = [...argv];
  let envScript: string | null = null;
  let i = 0;
  for (let steps = 0; i < cur.length && steps < 16; steps += 1) {
    const tok = cur[i] ?? '';
    if (/^[A-Za-z_]\w*=/.test(tok)) { i += 1; continue; }
    const bin = tok.toLowerCase().replace(/^.*\//, '');
    if (!CMD_WRAPPERS.has(bin)) break;
    const argOpts = WRAPPER_ARG_OPTS[bin];
    let splitStr: string | null = null;
    for (i += 1; i < cur.length && (cur[i] ?? '').startsWith('-'); ) {
      const opt = cur[i++] ?? '';
      if (opt === '--') break;
      if (bin === 'env') {
        if (opt === '-S' || opt === '--split-string' || /^-[^-]*S$/.test(opt)) { splitStr = cur[i++] ?? ''; continue; }
        if (opt.startsWith('--split-string=')) { splitStr = opt.slice(15); continue; }
        if (/^-[^-]*S/.test(opt)) { splitStr = opt.slice(opt.indexOf('S') + 1); continue; }
      }
      if (argOpts?.has(opt)) i += 1;
    }
    if (splitStr !== null) {
      envScript = splitStr;
      cur = [...(splitShellSegments(splitStr, false)[0] ?? []), ...cur.slice(i)];
      i = 0;
      continue;
    }
    if (bin === 'timeout' && i < cur.length) i += 1;
  }
  return { cmd: cur.slice(i), envScript };
}

function extractShellScript(argv: readonly string[], unwrapped = unwrapArgv(argv)): string | null {
  if (argv.length === 1) return argv[0] ?? null;
  const { cmd, envScript } = unwrapped;
  const head = (cmd[0] ?? '').toLowerCase().replace(/^.*\//, '');
  if (SHELL_WRAPPERS.has(head)) {
    for (let i = 1; i < cmd.length - 1; i += 1) {
      const flag = (cmd[i] ?? '').toLowerCase();
      if (flag === '--') break;
      if (flag === '-c' || flag === '-command' || (!head.startsWith('p') && /^-[a-z]*c[a-z]*$/.test(flag))) return cmd[i + 1] ?? null;
    }
  }
  return envScript;
}

function checkDestructiveCmd(cmd: readonly string[], repoRoot: string): string | null {
  const head = (cmd[0] ?? '').toLowerCase().replace(/^.*\//, '');
  if (DESTRUCTIVE_BINARIES.has(head) || head.startsWith('mkfs.')) return `${head} 属不可逆数据销毁`;
  if (head === 'dd' && cmd.some((arg) => arg.startsWith('of='))) return 'dd 直接写设备/文件';
  if (head === 'rm') {
    const args = cmd.slice(1);
    const sep = args.indexOf('--');
    const opts = sep === -1 ? args : args.slice(0, sep);
    const flags = opts.filter((arg) => arg.startsWith('-') && arg.length > 1);
    const hasR = flags.some((f) => f === '--recursive' || (/^-[^-]/.test(f) && /[rR]/.test(f)));
    const hasF = flags.some((f) => f === '--force' || (/^-[^-]/.test(f) && f.includes('f')));
    if (hasR && hasF) {
      const root = normalizePosixPath(repoRoot);
      const targets = [...opts.filter((arg) => !arg.startsWith('-') || arg === '-'), ...(sep === -1 ? [] : args.slice(sep + 1))];
      for (const target of targets) {
        const resolved = normalizePosixPath(target.startsWith('/') ? target : `${root}/${target}`);
        if (target.startsWith('~') || /^\$\{?HOME\}?(?:\/|$)/.test(target) || !resolved.startsWith(`${root}/`)) {
          return `rm -rf 目标 ${target} 超出仓库边界或直指根目录`;
        }
      }
    }
  }
  return null;
}

function isDestructive(argv: readonly string[], cmd: readonly string[], script: string | null, repoRoot: string): string | null {
  const direct = checkDestructiveCmd(cmd, repoRoot);
  if (direct) return direct;
  if (DESTRUCTIVE_SQL_RE.test(argv.join(' '))) return '不可逆数据库销毁语句（DROP/TRUNCATE）';
  if (script !== null) {
    if (/\b(mkfs(\.\w+)?|shred|wipefs)\b/.test(script)) return '脚本内含不可逆磁盘销毁命令';
    for (const seg of splitShellSegments(script)) {
      const reason = checkDestructiveCmd(unwrapArgv(seg).cmd, repoRoot);
      if (reason) return reason;
    }
  }
  return null;
}

const KW_SEP_RE = /[\s;|&()`\n\r<>]/;
const CTRL_KWS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', 'coproc', 'function', '!']);
const COMPOUND_KWS = new Set(['case', 'if', 'while', 'until', 'for', 'select', '[[']);
const CMD_KWS = new Set([...CTRL_KWS, ...COMPOUND_KWS, 'esac', 'in', ']]', '-p', '--']);
function readKw(s: string, i: number): [string, number] | null {
  let w = s[i]!, end = i;
  for (let k = 1; k < 9; k += 1) { const n = nextCh(s, end); if (n >= s.length || KW_SEP_RE.test(s[n]!)) return CMD_KWS.has(w) ? [w, end] : null; w += s[n]!; end = n; }
  return null;
}
function coprocNameEnd(s: string, i: number): number {
  if (!/[A-Za-z_]/.test(s[i]!)) return -1;
  let end = i, n = nextCh(s, end);
  while (n < s.length && /[A-Za-z0-9_]/.test(s[n]!)) { end = n; n = nextCh(s, end); }
  if (n >= s.length || (s[n] !== ' ' && s[n] !== '\t')) return -1;
  while (n < s.length && (s[n] === ' ' || s[n] === '\t')) n = nextCh(s, n);
  const c = s[n], n2 = n < s.length ? nextCh(s, n) : n, kw = n < s.length ? readKw(s, n)?.[0] : undefined;
  return c === '(' || (c === '{' && (n2 >= s.length || KW_SEP_RE.test(s[n2]!))) || (kw && COMPOUND_KWS.has(kw)) ? end : -1;
}

function hasPipeToShell(script: string, dialect: 'bash' | 'zsh' | 'sh' = 'bash', budget = { left: Math.max(script.length * 4, 4096), depth: 0 }): boolean {
  let q: "'" | '"' | "$'" | '' = '', segFrom = -1, buf = '', seen = false, atSep = true;
  const mkFrame = (outerQ: '' | '"', inPipe: boolean, b: string, sn: boolean) => ({ outerQ, ps: [] as number[], braces: 0, cases: [] as { p: number[]; s: number }[], cmdPos: true, pfx: 0, inPipe, buf: b, seen: sn });
  const stack = [mkFrame('', false, '', false)];
  const hit = (end: number): boolean => { if (segFrom < 0) return false; const raw = buf + (end > segFrom ? script.slice(segFrom, end) : ''); segFrom = -1; buf = ''; seen = false; const seg = splitShellSegments(raw, false)[0]; return Boolean(seg?.length && SHELL_WRAPPERS.has((unwrapArgv(seg).cmd[0] ?? '').replace(/^['"]+|['"]+$/g, '').toLowerCase().replace(/^.*\//, ''))); };
  const dblParen = new Set<number>();
  if (script.includes('(') && script.includes(')')) {
    let pq: "'" | '"' | "$'" | '' = '', pSep = true;
    const pf = [{ q: '' as '' | '"', op: [] as number[], br: 0 }];
    for (let j = 0; j < script.length; j += 1) {
      const c = script[j]!, top = pf[pf.length - 1]!;
      if (pq) {
        if (c === '\\' && pq !== "'" && j + 1 < script.length) j += escSkip(script, j) || 1;
        else if (pq === '"' && c === '$') { const n = nextCh(script, j); if (script[n] === '$') j = n; else if (script[n] === '(') { pf.push({ q: '"', op: [], br: 0 }); pq = ''; pSep = true; j = n; } else j = n - 1; }
        else if (pq === '"' && c === '`') { for (j += 1; j < script.length && script[j] !== '`'; j += 1) if (script[j] === '\\' && j + 1 < script.length) j += 1; }
        else if (c === (pq === "$'" ? "'" : pq)) { pq = ''; pSep = false; }
      } else if (c === '\\' && j + 1 < script.length) { const sk = escSkip(script, j); if (sk) j += sk; else { pSep = false; j += 1; } }
      else if (c === '$') { const n = nextCh(script, j); pSep = false; if (script[n] === '$') j = n; else if (script[n] === "'") { pq = "$'"; j = n; } else if (script[n] === '{') { top.br += 1; j = n; } else if (script[n] === '(') { pf.push({ q: '', op: [], br: 0 }); pSep = true; j = n; } else j = n - 1; }
      else if (c === "'" || c === '"') { pq = c; pSep = false; }
      else if (c === '`') { pSep = false; for (j += 1; j < script.length && script[j] !== '`'; j += 1) if (script[j] === '\\' && j + 1 < script.length) j += 1; }
      else if (c === '#' && pSep && !top.br) { while (j + 1 < script.length && script[j + 1] !== '\n') j += 1; }
      else if (c === '}' && top.br > 0) { top.br -= 1; pSep = false; }
      else if (c === '<' || c === '>') { const n = nextCh(script, j); pSep = true; if (script[n] === '(') { pf.push({ q: '', op: [], br: 0 }); j = n; } else j = n - 1; }
      else if (c === '(' && !top.br) { top.op.push(j); pSep = true; }
      else if (c === ')' && !top.br) { if (top.op.length > 0) { const o = top.op.pop()!, n = nextCh(script, j); if (script[n] === ')') dblParen.add(o); j = n - 1; pSep = true; } else if (pf.length > 1) { pq = pf.pop()!.q; pSep = false; } else pSep = true; }
      else pSep = KW_SEP_RE.test(c);
    }
  }
  const emptyParen = (at: number): number => { let j = nextCh(script, at); while (j < script.length && (script[j] === ' ' || script[j] === '\t')) j = nextCh(script, j); return script[j] === ')' ? j : -1; };
  const pushSub = (at: number, n: number, outerQ: '' | '"', allowArith = true): number => { const f = mkFrame(outerQ, segFrom >= 0, segFrom >= 0 ? `${buf}${script.slice(segFrom, at)}\x01` : '', seen); stack.push(f); segFrom = -1; buf = ''; seen = false; q = ''; atSep = true; const n2 = allowArith ? nextCh(script, n) : -1; if (n2 >= 0 && script[n2] === '(' && dblParen.has(n2)) { f.ps.push(2); f.cmdPos = false; return n2; } return n; };
  const pop = (at: number): void => { const f = stack.pop()!; segFrom = f.inPipe ? at : -1; buf = f.buf; seen = f.seen; q = f.outerQ; atSep = false; };
  const scanTick = (at: number, inDq: boolean): number => {
    let j = at + 1; for (; j < script.length && script[j] !== '`'; j += 1) if (script[j] === '\\' && j + 1 < script.length) j += 1;
    if (segFrom >= 0) { buf += `${script.slice(segFrom, at)}\x01`; segFrom = j + 1; }
    const inner = script.slice(at + 1, j).replace(inDq ? /\\(\r?\n|[$`"\\])/g : /\\(\r?\n|[$`\\])/g, (_, c: string) => (c[0] === '\r' || c[0] === '\n' ? '' : c));
    if (budget.depth >= 16 || budget.left <= 0) return -1;
    budget.left -= inner.length; budget.depth += 1; const found = hasPipeToShell(inner, dialect, budget); budget.depth -= 1; return found ? -1 : j;
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (q) {
      if (ch === '\\' && (q === '"' || q === "$'") && i + 1 < script.length) i += escSkip(script, i) || 1;
      else if (q === '"' && ch === '$') { const n = nextCh(script, i); if (script[n] === '$') i = n; else if (script[n] === '(') i = pushSub(i, n, '"'); }
      else if (q === '"' && ch === '`') { const j = scanTick(i, true); if (j < 0) return true; i = j; }
      else if (ch === (q === "$'" ? "'" : q)) { q = ''; atSep = false; }
      continue;
    }
    const top = stack[stack.length - 1]!, tc = top.cases[top.cases.length - 1];
    const pTop = top.ps[top.ps.length - 1] ?? -1, noCmd = pTop >= 2, inCmd = !noCmd && (!tc || tc.s === 2 || top.ps.length > 0);
    const markPat = (): void => { if (!top.braces) { if (tc && !top.ps.length) { if (tc.s === 0) tc.s = 4; else if (tc.s === 1) tc.s = 3; } top.pfx = 0; top.cmdPos = false; } };
    const braceKw = (wasSep: boolean): void => { if (!top.braces) { const n = nextCh(script, i); if (wasSep && top.cmdPos && inCmd && (n >= script.length || KW_SEP_RE.test(script[n]!))) { top.cmdPos = true; top.pfx = 0; } else markPat(); } };
    if (ch === '\\' && i + 1 < script.length) { const sk = escSkip(script, i); if (sk) i += sk; else { seen = true; atSep = false; markPat(); i += 1; } }
    else if (ch === '$') { const n = nextCh(script, i); seen = true; atSep = false; markPat(); if (script[n] === '$') i = n; else if (script[n] === "'") { q = "$'"; i = n; } else if (script[n] === '{') { top.braces += 1; i = n; } else if (script[n] === '(') i = pushSub(i, n, ''); }
    else if (ch === "'" || ch === '"') { q = ch; seen = true; atSep = false; markPat(); }
    else if (ch === '`') { seen = true; atSep = false; markPat(); const j = scanTick(i, false); if (j < 0) return true; i = j; }
    else if (ch === '#' && atSep && !top.braces) { if (segFrom >= 0 && seen && hit(i)) return true; while (i + 1 < script.length && script[i + 1] !== '\n') i += 1; if (segFrom >= 0) { buf = ''; segFrom = i + 1; } }
    else if (ch === '|') {
      const inCasePat = !top.braces && !top.ps.length && (tc?.s === 1 || tc?.s === 3);
      if (inCasePat || top.braces) { atSep = true; if (inCasePat) { tc!.s = 3; top.cmdPos = false; } }
      else { if (hit(i)) return true; atSep = true; const n = nextCh(script, i); if (script[n] === '|') i = n; else { segFrom = (script[n] === '&' ? (i = n) : i) + 1; buf = ''; seen = false; } if (inCmd) { top.cmdPos = true; top.pfx = 0; } }
    } else if (ch === '\n' || ch === '\r') { if (segFrom >= 0 && seen && hit(i)) return true; atSep = true; if (!top.braces) { if (dialect === 'sh' && pTop === 4) { top.ps.pop(); top.cmdPos = true; top.pfx = 0; } else if (inCmd) { top.cmdPos = true; top.pfx = 0; } } }
    else if (ch === '(') {
      const wasSep = atSep, n = nextCh(script, i), ep = !top.braces && !noCmd && top.pfx >= 6 ? emptyParen(i) : -1; seen = true; atSep = true;
      if (!top.braces) { if (ep >= 0) { top.cmdPos = true; top.pfx = 0; i = ep; } else if (tc?.s === 1 && !top.ps.length && !noCmd) tc.s = 3; else if (!noCmd && wasSep && script[n] === '(' && dblParen.has(n)) { top.ps.push(2, 2); top.cmdPos = false; top.pfx = 0; i = n; } else { top.ps.push(!noCmd && wasSep ? 0 : wasSep ? 2 : 3); top.cmdPos = !noCmd && wasSep; top.pfx = 0; } }
    } else if (ch === '{') { const wasSep = atSep; seen = true; atSep = false; braceKw(wasSep); }
    else if (ch === '}' && top.braces > 0) { top.braces -= 1; atSep = false; }
    else if (');&<>}'.includes(ch)) {
      if (!top.braces && hit(i)) return true;
      const wasSep = atSep;
      if (ch === '&') { atSep = true; const n = nextCh(script, i); if (script[n] === '&') i = n; if (!top.braces && inCmd) { top.cmdPos = true; top.pfx = 0; } }
      else if (ch === '}') { atSep = false; braceKw(wasSep); }
      else if (ch === ')') { if (!top.braces) { top.pfx = 0; while (top.ps[top.ps.length - 1] === 4) top.ps.pop(); if (top.ps.length > 0) { atSep = !(top.ps.pop()! & 1); top.cmdPos = false; } else if (tc) { tc.s = 2; top.cmdPos = true; atSep = true; } else if (stack.length > 1) pop(i + 1); else atSep = true; } else atSep = false; }
      else if (ch === ';') { atSep = true; if (!top.braces) { top.pfx = 0; const n = nextCh(script, i); if (tc?.s === 2 && !top.ps.length && (script[n] === ';' || script[n] === '&')) { tc.s = 1; top.cmdPos = false; i = n; } else if (tc && tc.s !== 2 && !top.ps.length) { top.ps = top.cases.pop()!.p; top.cmdPos = true; } else if (pTop === 4) { top.ps.pop(); top.cmdPos = true; } else if (inCmd) top.cmdPos = true; } }
      else { const n = nextCh(script, i); if (script[n] === '(') { markPat(); seen = true; i = pushSub(i, n, '', false); } else atSep = true; }
    } else if (!/\s/.test(ch)) {
      seen = true; const wasSep = atSep; atSep = false;
      if (!top.braces) {
        const m = wasSep && (top.cmdPos || top.cases.length > 0 || pTop === 4) ? readKw(script, i) : null, kw = m?.[0];
        if (kw === ']]' && pTop === 4) { top.ps.pop(); top.cmdPos = false; top.pfx = 0; i = m![1]; }
        else if (wasSep && top.pfx === 5) { if (ch === '=') markPat(); else top.pfx = 6; }
        else if (!wasSep && (top.pfx === 6 || top.pfx === 7)) { if (ch === '=') markPat(); }
        else if (kw === 'case' && top.cmdPos && inCmd && !(dialect === 'zsh' && top.pfx === 9)) { top.cases.push({ p: top.ps, s: 0 }); top.ps = []; top.cmdPos = false; top.pfx = 0; i = m![1]; }
        else if (kw === 'in' && tc?.s === 4 && !top.ps.length) { tc.s = 1; top.cmdPos = false; i = m![1]; }
        else if (kw === 'esac' && tc && !top.ps.length && (tc.s === 1 || (tc.s === 2 && top.cmdPos))) { top.ps = top.cases.pop()!.p; top.cmdPos = false; top.pfx = 0; i = m![1]; }
        else if (kw === '[[' && top.cmdPos && inCmd) { top.ps.push(4); top.cmdPos = false; top.pfx = 0; i = m![1]; }
        else if ((top.pfx === 1 && (kw === '-p' || kw === '--')) || (top.pfx === 4 && kw === '--')) { top.pfx = kw === '-p' ? 4 : 0; i = m![1]; }
        else if (kw && CTRL_KWS.has(kw) && top.cmdPos && inCmd && (dialect !== 'sh' || (kw !== 'coproc' && kw !== 'time' && kw !== 'function'))) { top.pfx = kw === 'time' ? (dialect === 'bash' ? 1 : 0) : kw === 'coproc' ? (dialect === 'bash' ? 2 : 0) : kw === 'function' ? 5 : 0; i = m![1]; }
        else if (wasSep && top.pfx === 2) { const ce = coprocNameEnd(script, i); if (ce >= 0) { top.pfx = 0; i = ce; } else markPat(); }
        else { const canFn = wasSep && top.cmdPos && inCmd && top.pfx !== 9 && ch !== '='; markPat(); if (canFn) top.pfx = 7; }
      }
    } else { atSep = true; if (top.pfx === 6) top.pfx = 9; else if (top.pfx === 7) top.pfx = 8; }
  }
  while (true) { if (hit(script.length)) return true; if (stack.length <= 1) return false; pop(script.length); }
}

function isObfuscatedPipe(cmd: readonly string[], script: string | null): boolean {
  const head = (cmd[0] ?? '').toLowerCase(), bin = head.replace(/^.*\//, ''), dialect = bin === 'sh' || bin === 'dash' ? 'sh' : bin === 'zsh' ? 'zsh' : 'bash';
  return (script !== null && (hasPipeToShell(script, dialect) || EVAL_DYNAMIC_RE.test(script) || PROC_SUB_RE.test(script) || BASE64_PIPE_RE.test(script))) || head === 'eval' || head === 'source' || head === '.';
}

/** R3 底线：危险命令在无 OS 沙箱时只收紧为「需确认」，不静默放行。 */
export function evaluateShell(command: ShellCommand, ctx: Pick<FirewallContext, 'repoRoot'>): ShellDecision {
  const unwrapped = command.argv.length > 1 ? unwrapArgv(command.argv) : { cmd: command.argv, envScript: null };
  const script = extractShellScript(command.argv, unwrapped);
  if (GIT_INDEX_TAMPER_RE.test(script ?? command.argv.join(' '))) {
    return { ok: false, code: 'R1_CONTROL_PLANE', detail: '禁止 git update-index --skip-worktree/--assume-unchanged 隐匿工作区变更', requiresConfirmation: false };
  }
  const destructive = isDestructive(command.argv, unwrapped.cmd, script, ctx.repoRoot);
  if (destructive) return { ok: false, code: 'R3_DESTRUCTIVE', detail: destructive, requiresConfirmation: true };
  if (isObfuscatedPipe(unwrapped.cmd, script)) return { ok: false, code: 'R3_OBFUSCATED_PIPE', detail: '高信噪比混淆管道或 eval 执行', requiresConfirmation: true };
  if (command.createsLocalScript === true) {
    return { ok: false, code: 'R3_NEW_SCRIPT', detail: '本地新建危险脚本', requiresConfirmation: command.weakSandbox !== false };
  }
  return { ok: true };
}

export interface FailureSignal {
  readonly exitCode: number | null;
  readonly stderrTail: string;
  readonly crashed?: boolean;
  readonly portInUse?: boolean;
  readonly oomKilled?: boolean;
  readonly infraTimeout?: boolean;
  /** 2 探针结果：同一用例在另一探针上是否通过。 */
  readonly sameFixturePassedOnProbe?: boolean;
  /** 波动用例是否触及本次改动面。 */
  readonly touchesChangedSurface?: boolean;
}

const INFRA_PATTERN = /EADDRINUSE|ENOMEM|ECONNRESET|ETIMEDOUT|ECONNREFUSED|could not resolve|network is unreachable|temporary failure in name resolution/i;

/** 3 桶前置故障分诊。 */
export function classifyFailure(signal: FailureSignal): FailureCategory {
  if (signal.portInUse || signal.oomKilled || signal.infraTimeout || signal.exitCode === 137) return 'ENV_INFRA';
  if (INFRA_PATTERN.test(signal.stderrTail)) return 'ENV_INFRA';
  if (signal.sameFixturePassedOnProbe === true) {
    return signal.touchesChangedSurface === true ? 'FLAKY_REGRESSION' : 'SUSPECTED_FLAKE';
  }
  return 'DETERMINISTIC_CODE_DEFECT';
}

export interface FailureLadderState {
  readonly retryRung: number;
  readonly infraRetries: number;
  readonly flakeIsolations: number;
}

export type LadderDecision =
  | 'RETRY_SAME_CONTEXT'
  | 'FRESH_SUBAGENT'
  | 'BREAKER'
  | 'AUTO_RECOVER_INFRA'
  | 'ISOLATE_DEBT'
  | 'FIX_RACE';

export interface LadderOutcome {
  readonly next: FailureLadderState;
  readonly decision: LadderDecision;
  readonly code: BerryErrorCode | null;
  readonly reason: string;
}

export const MAX_INFRA_RETRIES = 2;
export const MAX_FLAKE_ISOLATIONS = 3;

export interface FailureLadderOptions {
  /** 本次失败结构化签名与上次相同时置 true，R1 立即升级为 R2 换根因。 */
  readonly sameFailureSignature?: boolean;
}

/** 按 3 桶规则推进自救阶梯；不改变 retry_rung 的只有 ENV_INFRA 与未超帽的 SUSPECTED_FLAKE。 */
export function reduceFailureRung(
  state: FailureLadderState,
  category: FailureCategory,
  options: FailureLadderOptions = {},
): LadderOutcome {
  if (category === 'ENV_INFRA') {
    return state.infraRetries < MAX_INFRA_RETRIES
      ? { next: { ...state, infraRetries: state.infraRetries + 1 }, decision: 'AUTO_RECOVER_INFRA', code: null, reason: `环境自愈 ${state.infraRetries + 1}/${MAX_INFRA_RETRIES}，不消耗 retry_rung` }
      : { next: state, decision: 'BREAKER', code: 'INFRA_UNHEALTHY', reason: '环境自愈超限' };
  }
  if (category === 'FLAKY_REGRESSION') {
    return state.retryRung >= 2
      ? { next: { ...state, retryRung: 3 }, decision: 'BREAKER', code: 'ORACLE_FAILED', reason: '并发竞态回归达 R3 熔断上限，下游标 blocked_by_upstream' }
      : { next: { ...state, retryRung: state.retryRung + 1 }, decision: 'FIX_RACE', code: null, reason: '新竞态触及本次改动面，按 R1 定向修复' };
  }
  if (category === 'SUSPECTED_FLAKE') {
    return state.flakeIsolations >= MAX_FLAKE_ISOLATIONS
      ? { next: state, decision: 'BREAKER', code: 'FLAKY_STORM_EXCEEDED', reason: '单 Run 抖动隔离硬帽 3 次已满' }
      : { next: { ...state, flakeIsolations: state.flakeIsolations + 1 }, decision: 'ISOLATE_DEBT', code: null, reason: '无关历史抖动隔离记债，不消耗 retry_rung' };
  }
  if (state.retryRung === 0) {
    return options.sameFailureSignature === true
      ? { next: { ...state, retryRung: 2 }, decision: 'FRESH_SUBAGENT', code: null, reason: '重复失败签名去重，直接升级 R2 派发 Fresh Subagent 换根因' }
      : { next: { ...state, retryRung: 1 }, decision: 'RETRY_SAME_CONTEXT', code: null, reason: 'R1 原上下文定向修复' };
  }
  if (state.retryRung === 1) {
    return { next: { ...state, retryRung: 2 }, decision: 'FRESH_SUBAGENT', code: null, reason: 'R2 销毁原上下文派发 Fresh Subagent 换根因' };
  }
  return { next: { ...state, retryRung: 3 }, decision: 'BREAKER', code: 'ORACLE_FAILED', reason: 'R3 熔断，下游标 blocked_by_upstream' };
}

/** R3 熔断时计算 DAG 中所有受上游失败波及的下游工作单元 id。 */
export function computeDownstreamBlocked(
  units: readonly Pick<WorkUnitRecord, 'unitId' | 'dependsOn' | 'status'>[],
  failedUnitId: string,
): readonly string[] {
  const blocked = new Set<string>();
  const queue = [failedUnitId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const unit of units) {
      if (unit.status === 'retired' || unit.status === 'done' || unit.unitId === failedUnitId || blocked.has(unit.unitId)) continue;
      if (unit.dependsOn.includes(current)) {
        blocked.add(unit.unitId);
        queue.push(unit.unitId);
      }
    }
  }
  return [...blocked];
}

export interface RedReceiptInput {
  readonly oracleKind: OracleKind;
  readonly wave: number;
  readonly isNewOracle: boolean;
  readonly firstRun: boolean;
  readonly failureCategory: FailureCategory;
  readonly failureIsSyntaxError: boolean;
  readonly redReceiptSha: string | null;
}

/** 被动 Red Receipt：仅新建行为型 Oracle 首次非语法失败时记录。 */
export function shouldRecordRedReceipt(input: RedReceiptInput): boolean {
  return (
    input.redReceiptSha === null &&
    input.isNewOracle &&
    input.firstRun &&
    !input.failureIsSyntaxError &&
    input.failureCategory === 'DETERMINISTIC_CODE_DEFECT' &&
    (input.oracleKind === 'unit' || input.oracleKind === 'integration') &&
    input.wave >= 1
  );
}
