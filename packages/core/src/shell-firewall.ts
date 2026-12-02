/**
 * Shell 命令防火墙（R1 索引篡改 / R3 销毁命令 / 混淆管道 / V2 限制，Layer 0 纯判定）。
 */
import type { FirewallContext, FirewallViolationCode } from './firewall.js';
import { escSkip, hasPipeToShell, nextCh, type ShellDialect } from './shell-pipe-scanner.js';
import { checkV2ShellRestrictions } from './state-policy.js';

export interface ShellCommand {
  readonly argv: readonly string[];
  /** 宿主探测到命令在仓内新建脚本文件。 */
  readonly createsLocalScript?: boolean;
  /** 宿主 OS 沙箱为 danger-full-access 时置 true，高危命令收紧为需确认。 */
  readonly weakSandbox?: boolean;
  /** 是否处于活跃 BerryCode Run 内（启用 auth-token 防自签等额外红线）。 */
  readonly activeRun?: boolean;
}

export type ShellDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: FirewallViolationCode;
      readonly detail: string;
      readonly requiresConfirmation: boolean;
    };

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
const PROC_SUB_RE =
  /(?:^|[;&|\s])(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|pwsh|powershell)|source|\.)(?:\s+(?:-[\w-]+|<))*\s*<\(/;
const BASE64_PIPE_RE = /\bbase64\s+(?:-[dD]|--decode)(?:\s+[^\s|;&]+)*\s*\|/;

const ANSI_C_ESC: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

function decodeAnsiC(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '\\' || i + 1 >= s.length) {
      if (s[i] === '\0') break;
      out += s[i];
      continue;
    }
    const c = s[i + 1]!;
    const m = /^x([0-9a-fA-F]{1,2})|^([0-7]{1,3})|^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})/.exec(
      s.slice(i + 1, i + 10),
    );
    let d: string;
    if (Object.hasOwn(ANSI_C_ESC, c)) {
      d = ANSI_C_ESC[c]!;
      i += 1;
    } else if (m) {
      const cp = m[2] ? parseInt(m[2], 8) & 0xff : parseInt((m[1] ?? m[3] ?? m[4])!, 16);
      d = cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      i += m[0].length;
    } else if (c === 'c' && i + 2 < s.length) {
      const x = s[i + 2]!;
      d = String.fromCodePoint(x.charCodeAt(0) & 0x1f);
      i += x === '\\' && s[i + 3] === '\\' ? 3 : 2;
    } else {
      d = `\\${c}`;
      i += 1;
    }
    if (d === '\0') break;
    out += d;
  }
  return out;
}

interface SplitState {
  readonly segments: string[][];
  cur: string[];
  tok: string;
  hasTok: boolean;
  quote: "'" | '"' | '';
}

function pushToken(st: SplitState): void {
  if (!st.hasTok) return;
  st.cur.push(st.tok);
  st.tok = '';
  st.hasTok = false;
}

function pushSegment(st: SplitState): void {
  pushToken(st);
  if (st.cur.length > 0) {
    st.segments.push(st.cur);
    st.cur = [];
  }
}

function stepSplitQuoted(script: string, i: number, ch: string, st: SplitState): number {
  if (ch === '\\' && st.quote === '"' && i + 1 < script.length) {
    const sk = escSkip(script, i);
    if (sk) return i + sk;
    st.tok += script[i + 1];
    st.hasTok = true;
    return i + 1;
  }
  if (ch === st.quote) {
    st.quote = '';
    return i;
  }
  st.tok += ch;
  st.hasTok = true;
  return i;
}

function stepSplitDollar(script: string, i: number, st: SplitState): number {
  const n = nextCh(script, i);
  st.hasTok = true;
  if (script[n] === '$') {
    st.tok += '$$';
    return n;
  }
  if (script[n] === '"') {
    st.quote = '"';
    return n;
  }
  if (script[n] === "'") {
    let j = n + 1;
    for (; j < script.length && script[j] !== "'"; j += 1) {
      if (script[j] === '\\' && j + 1 < script.length) j += 1;
    }
    st.tok += decodeAnsiC(script.slice(n + 1, j));
    return j;
  }
  st.tok += '$';
  return i;
}

function stepSplitUnquoted(script: string, i: number, ch: string, splitOps: boolean, st: SplitState): number {
  if (ch === '\\' && i + 1 < script.length) {
    const sk = escSkip(script, i);
    if (sk) return i + sk;
    st.tok += script[i + 1];
    st.hasTok = true;
    return i + 1;
  }
  if (ch === '$') return stepSplitDollar(script, i, st);
  if (ch === "'" || ch === '"') {
    st.quote = ch;
    st.hasTok = true;
    return i;
  }
  if (splitOps && (ch === ';' || ch === '\n' || ch === '\r' || ch === '|')) {
    const nextI = ch === '|' && script[i + 1] === '|' ? i + 1 : i;
    pushSegment(st);
    return nextI;
  }
  if (splitOps && ch === '&' && script[i + 1] === '&') {
    pushSegment(st);
    return i + 1;
  }
  if (/\s/.test(ch)) {
    pushToken(st);
    return i;
  }
  st.tok += ch;
  st.hasTok = true;
  return i;
}

export function splitShellSegments(script: string, splitOps = true): string[][] {
  const st: SplitState = { segments: [], cur: [], tok: '', hasTok: false, quote: '' };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] as string;
    i = st.quote ? stepSplitQuoted(script, i, ch, st) : stepSplitUnquoted(script, i, ch, splitOps, st);
  }
  pushSegment(st);
  return st.segments;
}

function parseEnvSplitOption(
  opt: string,
  cur: readonly string[],
  nextIdx: number,
): { readonly splitStr: string; readonly nextIdx: number } | null {
  if (opt === '-S' || opt === '--split-string' || /^-[^-]*S$/.test(opt)) {
    return { splitStr: cur[nextIdx] ?? '', nextIdx: nextIdx + 1 };
  }
  if (opt.startsWith('--split-string=')) {
    return { splitStr: opt.slice(15), nextIdx };
  }
  if (/^-[^-]*S/.test(opt)) {
    return { splitStr: opt.slice(opt.indexOf('S') + 1), nextIdx };
  }
  return null;
}

function skipWrapperOptions(
  bin: string,
  cur: readonly string[],
  startIdx: number,
): { readonly nextIdx: number; readonly splitStr: string | null } {
  const argOpts = WRAPPER_ARG_OPTS[bin];
  let splitStr: string | null = null;
  let i = startIdx;
  while (i < cur.length && (cur[i] ?? '').startsWith('-')) {
    const opt = cur[i] ?? '';
    i += 1;
    if (opt === '--') break;
    if (bin === 'env') {
      const parsed = parseEnvSplitOption(opt, cur, i);
      if (parsed) {
        splitStr = parsed.splitStr;
        i = parsed.nextIdx;
        continue;
      }
    }
    if (argOpts?.has(opt)) i += 1;
  }
  return { nextIdx: i, splitStr };
}

export function unwrapArgv(
  argv: readonly string[],
): { readonly cmd: readonly string[]; readonly envScript: string | null } {
  let cur = [...argv];
  let envScript: string | null = null;
  let i = 0;
  for (let steps = 0; i < cur.length && steps < 16; steps += 1) {
    const tok = cur[i] ?? '';
    if (/^[A-Za-z_]\w*=/.test(tok)) {
      i += 1;
      continue;
    }
    const bin = tok.toLowerCase().replace(/^.*\//, '');
    if (!CMD_WRAPPERS.has(bin)) break;
    const { nextIdx, splitStr } = skipWrapperOptions(bin, cur, i + 1);
    i = nextIdx;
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

export function extractShellScript(argv: readonly string[], unwrapped = unwrapArgv(argv)): string | null {
  if (argv.length === 1) return argv[0] ?? null;
  const { cmd, envScript } = unwrapped;
  const head = (cmd[0] ?? '').toLowerCase().replace(/^.*\//, '');
  if (SHELL_WRAPPERS.has(head)) {
    for (let i = 1; i < cmd.length - 1; i += 1) {
      const flag = (cmd[i] ?? '').toLowerCase();
      if (flag === '--') break;
      const isCmdFlag =
        flag === '-c' || flag === '-command' || (!head.startsWith('p') && /^-[a-z]*c[a-z]*$/.test(flag));
      if (isCmdFlag) return cmd[i + 1] ?? null;
    }
  }
  return envScript;
}

function checkDestructiveRm(cmd: readonly string[], repoRoot: string): string | null {
  const args = cmd.slice(1);
  const sep = args.indexOf('--');
  const opts = sep === -1 ? args : args.slice(0, sep);
  const flags = opts.filter((arg) => arg.startsWith('-') && arg.length > 1);
  const hasR = flags.some((f) => f === '--recursive' || (/^-[^-]/.test(f) && /[rR]/.test(f)));
  const hasF = flags.some((f) => f === '--force' || (/^-[^-]/.test(f) && f.includes('f')));
  if (!hasR || !hasF) return null;
  const root = normalizePosixPath(repoRoot);
  const targets = [
    ...opts.filter((arg) => !arg.startsWith('-') || arg === '-'),
    ...(sep === -1 ? [] : args.slice(sep + 1)),
  ];
  for (const target of targets) {
    const resolved = normalizePosixPath(target.startsWith('/') ? target : `${root}/${target}`);
    if (target.startsWith('~') || /^\$\{?HOME\}?(?:\/|$)/.test(target) || !resolved.startsWith(`${root}/`)) {
      return `rm -rf 目标 ${target} 超出仓库边界或直指根目录`;
    }
  }
  return null;
}

function checkDestructiveCmd(cmd: readonly string[], repoRoot: string): string | null {
  const head = (cmd[0] ?? '').toLowerCase().replace(/^.*\//, '');
  if (DESTRUCTIVE_BINARIES.has(head) || head.startsWith('mkfs.')) return `${head} 属不可逆数据销毁`;
  if (head === 'dd' && cmd.some((arg) => arg.startsWith('of='))) return 'dd 直接写设备/文件';
  if (head === 'rm') return checkDestructiveRm(cmd, repoRoot);
  return null;
}

function isDestructive(
  argv: readonly string[],
  cmd: readonly string[],
  script: string | null,
  repoRoot: string,
): string | null {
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

function isShellTargetSegment(raw: string): boolean {
  const seg = splitShellSegments(raw, false)[0];
  if (!seg?.length) return false;
  const head = (unwrapArgv(seg).cmd[0] ?? '')
    .replace(/^['"]+|['"]+$/g, '')
    .toLowerCase()
    .replace(/^.*\//, '');
  return SHELL_WRAPPERS.has(head);
}

function isObfuscatedPipe(cmd: readonly string[], script: string | null): boolean {
  const head = (cmd[0] ?? '').toLowerCase();
  const bin = head.replace(/^.*\//, '');
  const dialect: ShellDialect = bin === 'sh' || bin === 'dash' ? 'sh' : bin === 'zsh' ? 'zsh' : 'bash';
  if (head === 'eval' || head === 'source' || head === '.') return true;
  if (script === null) return false;
  if (hasPipeToShell(script, isShellTargetSegment, dialect)) return true;
  if (bin === 'sh' && script.includes('|') && hasPipeToShell(script, isShellTargetSegment, 'bash')) return true;
  return EVAL_DYNAMIC_RE.test(script) || PROC_SUB_RE.test(script) || BASE64_PIPE_RE.test(script);
}

/** R3 底线：危险命令在无 OS 沙箱时只收紧为「需确认」，不静默放行。 */
export function evaluateShell(command: ShellCommand, ctx: Pick<FirewallContext, 'repoRoot'>): ShellDecision {
  const unwrapped = command.argv.length > 1 ? unwrapArgv(command.argv) : { cmd: command.argv, envScript: null };
  const script = extractShellScript(command.argv, unwrapped);
  if (GIT_INDEX_TAMPER_RE.test(script ?? command.argv.join(' '))) {
    return {
      ok: false,
      code: 'R1_CONTROL_PLANE',
      detail: '禁止 git update-index --skip-worktree/--assume-unchanged 隐匿工作区变更',
      requiresConfirmation: false,
    };
  }
  const destructive = isDestructive(command.argv, unwrapped.cmd, script, ctx.repoRoot);
  if (destructive) return { ok: false, code: 'R3_DESTRUCTIVE', detail: destructive, requiresConfirmation: true };
  const v2Check = checkV2ShellRestrictions(script ?? command.argv.join(' '), command.activeRun === true);
  if (!v2Check.ok) {
    return {
      ok: false,
      code: v2Check.code!,
      detail: v2Check.detail!,
      requiresConfirmation: v2Check.code !== 'R1_CONTROL_PLANE',
    };
  }
  if (isObfuscatedPipe(unwrapped.cmd, script)) {
    return { ok: false, code: 'R3_OBFUSCATED_PIPE', detail: '高信噪比混淆管道或 eval 执行', requiresConfirmation: true };
  }
  if (command.createsLocalScript === true) {
    return {
      ok: false,
      code: 'R3_NEW_SCRIPT',
      detail: '本地新建危险脚本',
      requiresConfirmation: command.weakSandbox !== false,
    };
  }
  return { ok: true };
}
