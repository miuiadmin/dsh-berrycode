/**
 * Pure shell lexer (Layer 0, zero I/O): quote removal, `$VAR` / `${VAR}` expansion against a
 * known environment, assignment tracking across `;`/`&&`/`|`, and `unresolved` marking for
 * `$(...)`, backticks, `$((...))` and variables whose value is not statically known.
 * Shared by the auth-token check (state-policy) and the host shell R1 path checks.
 */

export interface ShellToken {
  readonly kind: 'word' | 'op';
  readonly text: string;
  /** True when the word still depends on a command substitution or an unknown variable. */
  readonly unresolved: boolean;
}

interface EnvValue {
  readonly value: string;
  readonly unresolved: boolean;
}

interface LexState {
  readonly src: string;
  i: number;
  cur: string;
  started: boolean;
  unresolved: boolean;
  readonly env: Map<string, EnvValue>;
  readonly out: ShellToken[];
  heredocs: string[];
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const OPS = ['&>>', '>>', '>|', '&>', '>&', '<&', '<>', '<<<', '<<-', '<<', '&&', '||', ';;', '|&', '>', '<', '|', '&', ';', '(', ')', '\n'];
const COMMAND_BREAK_OPS = new Set(['&&', '||', ';;', '|&', '|', '&', ';', '(', ')', '\n']);
const ASSIGN_PREFIX_CMDS = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);

/** Find the index just past the matching closer, honouring nested openers and quotes. */
function skipBalanced(src: string, start: number, open: string, close: string): number {
  let depth = 1;
  let quote = '';
  for (let k = start; k < src.length; k += 1) {
    const c = src[k]!;
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"') k += 1;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '\\') k += 1;
    else if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return k + 1;
    }
  }
  return src.length;
}

function appendVar(st: LexState, name: string, raw: string): void {
  const v = st.env.get(name);
  if (v && !v.unresolved) {
    st.cur += v.value;
    return;
  }
  st.cur += raw;
  st.unresolved = true;
}

/** Handle `$...` at st.i; appends the expansion (or the raw text, marked unresolved). */
function lexDollar(st: LexState, inDouble: boolean): void {
  const src = st.src;
  const next = src[st.i + 1];
  st.started = true;
  if (next === '(') {
    const end = skipBalanced(src, st.i + 2, '(', ')');
    st.cur += src.slice(st.i, end);
    st.unresolved = true;
    st.i = end;
    return;
  }
  if (next === '{') {
    const end = skipBalanced(src, st.i + 2, '{', '}');
    const inner = src.slice(st.i + 2, end - 1);
    if (NAME_RE.exec(inner)?.[0] === inner) appendVar(st, inner, src.slice(st.i, end));
    else {
      st.cur += src.slice(st.i, end);
      st.unresolved = true;
    }
    st.i = end;
    return;
  }
  const name = NAME_RE.exec(src.slice(st.i + 1))?.[0];
  if (name) {
    appendVar(st, name, `$${name}`);
    st.i += 1 + name.length;
    return;
  }
  if (next !== undefined && !inDouble && next === "'") {
    st.i += 1;
    return;
  }
  if (next !== undefined && /[0-9@*#?$!-]/.test(next)) {
    st.cur += `$${next}`;
    st.unresolved = true;
    st.i += 2;
    return;
  }
  st.cur += '$';
  st.i += 1;
}

function lexBacktick(st: LexState): void {
  let end = st.i + 1;
  while (end < st.src.length && st.src[end] !== '`') end += st.src[end] === '\\' ? 2 : 1;
  st.cur += st.src.slice(st.i, end + 1);
  st.unresolved = true;
  st.started = true;
  st.i = end + 1;
}

function lexDoubleQuoted(st: LexState): void {
  st.i += 1;
  st.started = true;
  while (st.i < st.src.length && st.src[st.i] !== '"') {
    const c = st.src[st.i]!;
    if (c === '\\' && /["\\$`\n]/.test(st.src[st.i + 1] ?? '')) {
      st.cur += st.src[st.i + 1];
      st.i += 2;
    } else if (c === '$') {
      lexDollar(st, true);
    } else if (c === '`') {
      lexBacktick(st);
    } else {
      st.cur += c;
      st.i += 1;
    }
  }
  st.i += 1;
}

function lexSingleQuoted(st: LexState): void {
  const end = st.src.indexOf("'", st.i + 1);
  const stop = end === -1 ? st.src.length : end;
  st.cur += st.src.slice(st.i + 1, stop);
  st.started = true;
  st.i = stop + 1;
}

function isCommandPosition(out: readonly ShellToken[]): boolean {
  for (let k = out.length - 1; k >= 0; k -= 1) {
    const t = out[k]!;
    if (t.kind === 'op') return COMMAND_BREAK_OPS.has(t.text);
    if (!ASSIGN_RE.test(t.text) && !ASSIGN_PREFIX_CMDS.has(t.text)) return false;
  }
  return true;
}

function flushWord(st: LexState): void {
  if (!st.started) return;
  const text = st.cur;
  const assigned = ASSIGN_RE.exec(text);
  if (assigned && isCommandPosition(st.out)) {
    st.env.set(assigned[1]!, { value: text.slice(assigned[0].length), unresolved: st.unresolved });
  }
  st.out.push({ kind: 'word', text, unresolved: st.unresolved });
  st.cur = '';
  st.started = false;
  st.unresolved = false;
}

function skipHeredocBodies(st: LexState): void {
  for (const delim of st.heredocs) {
    let lineEnd = st.src.indexOf('\n', st.i);
    while (lineEnd !== -1) {
      const line = st.src.slice(st.i, lineEnd);
      st.i = lineEnd + 1;
      if (line.replace(/^\t+/, '') === delim) break;
      lineEnd = st.src.indexOf('\n', st.i);
    }
    if (lineEnd === -1) st.i = st.src.length;
  }
  st.heredocs = [];
}

function lexOperator(st: LexState, op: string): void {
  flushWord(st);
  st.out.push({ kind: 'op', text: op, unresolved: false });
  st.i += op.length;
  if (op === '\n' && st.heredocs.length > 0) skipHeredocBodies(st);
  if (op !== '<<' && op !== '<<-') return;
  const rest = st.src.slice(st.i);
  const m = /^[ \t]*(['"]?)([^\s'";|&<>()]+)\1/.exec(rest);
  if (m) st.heredocs.push(m[2]!);
}

function lexStep(st: LexState): void {
  const c = st.src[st.i]!;
  if (c === "'") return lexSingleQuoted(st);
  if (c === '"') return lexDoubleQuoted(st);
  if (c === '`') return lexBacktick(st);
  if (c === '$') return lexDollar(st, false);
  if (c === '\\') {
    if (st.src[st.i + 1] !== '\n') st.cur += st.src[st.i + 1] ?? '';
    st.started = true;
    st.i += 2;
    return;
  }
  if (c === '#' && !st.started) {
    const nl = st.src.indexOf('\n', st.i);
    st.i = nl === -1 ? st.src.length : nl;
    return;
  }
  const op = OPS.find((o) => st.src.startsWith(o, st.i));
  if (op) return lexOperator(st, op);
  if (c === ' ' || c === '\t' || c === '\r') {
    flushWord(st);
    st.i += 1;
    return;
  }
  if (c === '~' && !st.started && /^(?:[/\s;|&)]|$)/.test(st.src.slice(st.i + 1, st.i + 2))) {
    const home = st.env.get('HOME');
    if (home && !home.unresolved) st.cur += home.value;
    else st.cur += '~';
    st.started = true;
    st.i += 1;
    return;
  }
  st.cur += c;
  st.started = true;
  st.i += 1;
}

/** Tokenize a shell script into words (quotes removed, known variables expanded) and operators. */
export function tokenizeShell(script: string, env: Readonly<Record<string, string>> = {}): ShellToken[] {
  const st: LexState = {
    src: script,
    i: 0,
    cur: '',
    started: false,
    unresolved: false,
    env: new Map(Object.entries(env).map(([k, v]) => [k, { value: v, unresolved: false }])),
    out: [],
    heredocs: [],
  };
  while (st.i < st.src.length) lexStep(st);
  flushWord(st);
  return st.out;
}

/** Split tokens into simple commands on `;`, `&&`, `||`, `|`, `&`, newlines and parentheses. */
export function splitShellCommands(tokens: readonly ShellToken[]): ShellToken[][] {
  const cmds: ShellToken[][] = [];
  let cur: ShellToken[] = [];
  for (const t of tokens) {
    if (t.kind === 'op' && COMMAND_BREAK_OPS.has(t.text)) {
      if (cur.length > 0) cmds.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length > 0) cmds.push(cur);
  return cmds;
}

const FILE_REDIRECT_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '<', '<>']);
const FD_DUP_OPS = new Set(['>&', '<&']);
const WRAPPER_CMDS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'builtin', 'nice', 'doas']);
const DEST_LAST_CMDS = new Set(['cp', 'mv', 'install', 'ln', 'rsync', 'rm', 'chmod', 'chown', 'touch', 'mkdir', 'truncate']);
const ALL_ARGS_CMDS = new Set(['tee']);
const FIRST_ARG_CMDS = new Set(['cd', 'pushd']);

function commandWords(cmd: readonly ShellToken[]): { readonly name: string; readonly args: ShellToken[] } {
  const words: ShellToken[] = [];
  for (let k = 0; k < cmd.length; k += 1) {
    const t = cmd[k]!;
    if (t.kind === 'op') {
      k += 1;
      continue;
    }
    words.push(t);
  }
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!.text;
    const isPrefix = ASSIGN_RE.test(w) || WRAPPER_CMDS.has(w) || (idx > 0 && w.startsWith('-') && WRAPPER_CMDS.has(words[idx - 1]!.text));
    if (!isPrefix) break;
    idx += 1;
  }
  const head = words[idx];
  return { name: head ? head.text.replace(/^.*\//, '') : '', args: words.slice(idx + 1) };
}

function pathArgsOf(name: string, args: readonly ShellToken[]): ShellToken[] {
  const positional = args.filter((a) => !/^-/.test(a.text));
  if (name === 'dd') return args.filter((a) => /^of=/.test(a.text));
  if (ALL_ARGS_CMDS.has(name)) return positional;
  if (FIRST_ARG_CMDS.has(name)) return positional.slice(0, 1).filter((a) => a.text !== '-');
  if (!DEST_LAST_CMDS.has(name)) return [];
  const tIdx = args.findIndex((a) => a.text === '-t' || a.text === '--target-directory');
  const tDir = tIdx >= 0 ? args[tIdx + 1] : args.find((a) => /^--target-directory=/.test(a.text));
  if (tDir) return [tDir];
  return positional.length >= 2 ? [positional[positional.length - 1]!] : [];
}

/**
 * First word used as a filesystem path (redirection target; cp/mv/install/ln/rsync destination;
 * tee files; dd of=; cd/pushd target) that still contains `$(`, a backtick or an unexpanded variable.
 */
export function findUnresolvedPathWord(tokens: readonly ShellToken[]): string | null {
  for (const cmd of splitShellCommands(tokens)) {
    for (let k = 0; k < cmd.length - 1; k += 1) {
      const t = cmd[k]!;
      const target = cmd[k + 1]!;
      if (t.kind !== 'op' || target.kind !== 'word' || !target.unresolved) continue;
      const fileRedirect = FILE_REDIRECT_OPS.has(t.text) || (FD_DUP_OPS.has(t.text) && !/^(?:\d+|-)$/.test(target.text));
      if (fileRedirect) return target.text;
    }
    const { name, args } = commandWords(cmd);
    const hit = pathArgsOf(name, args).find((a) => a.unresolved);
    if (hit) return hit.text;
  }
  return null;
}

const AUTH_CLI_BIN_RE = /^(?:.*\/)?(?:berrycode|berry|bin\.js)$/i;

export interface ShellPathUse {
  /** Quote-removed, known-variable-expanded word. */
  readonly text: string;
  /** Absolute lexical cwd of the simple command that used the word (cd / pushd tracked). */
  readonly cwd: string;
  /** True for filesystem write positions: file-redirect targets and cp/mv/install/ln/rsync/tee/dd destinations. */
  readonly write: boolean;
  readonly unresolved: boolean;
}

const OPTION_RE = /^-[^-]?/;
const SKIP_WORDS = new Set(['', '/', '(', ')']);

/** Lexical absolute join without touching the filesystem (core is zero-I/O). */
export function lexicalResolve(cwd: string, word: string): string {
  const base = word.startsWith('/') ? [] : cwd.replace(/\/+$/, '').split('/').filter(Boolean);
  for (const seg of word.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') base.pop();
    else base.push(seg);
  }
  return `/${base.join('/')}`;
}

export const MAX_SHELL_PATH_USES = 64;

/**
 * R3-F1：列出脚本里所有路径位置的词（非选项参数 + 重定向目标）及其有效 cwd，
 * 并标出写位置。宿主对每个词做 realpath 后再跑 R1 / R2，封堵经预存符号链接写出的绕过。
 */
export function shellPathUses(tokens: readonly ShellToken[], baseCwd: string): ShellPathUse[] {
  const uses: ShellPathUse[] = [];
  let cwd = lexicalResolve('/', baseCwd.replace(/\\/g, '/'));
  const push = (t: ShellToken, write: boolean): void => {
    if (t.kind !== 'word' || SKIP_WORDS.has(t.text) || OPTION_RE.test(t.text)) return;
    if (uses.length >= MAX_SHELL_PATH_USES) return;
    uses.push({ text: t.text, cwd, write, unresolved: t.unresolved });
  };
  for (const cmd of splitShellCommands(tokens)) {
    for (let k = 0; k < cmd.length - 1; k += 1) {
      const t = cmd[k]!;
      const target = cmd[k + 1]!;
      if (t.kind === 'op' && target.kind === 'word' && FILE_REDIRECT_OPS.has(t.text)) push(target, true);
    }
    const { name, args } = commandWords(cmd);
    const writes = new Set(pathArgsOf(name, args));
    for (const a of args) {
      const isWrite = name === 'dd' ? /^of=/.test(a.text) : writes.has(a) && !FIRST_ARG_CMDS.has(name);
      if (name === 'dd' && !isWrite) continue;
      push(a, isWrite);
    }
    if (FIRST_ARG_CMDS.has(name)) {
      const dest = pathArgsOf(name, args)[0];
      if (dest && !dest.unresolved) cwd = lexicalResolve(cwd, dest.text);
    }
  }
  return uses;
}

const DETACHED_LAUNCHERS = new Set(['setsid', 'disown']);

/**
 * R5（R4-G2 残留）：调度器 / 会话脱离型命令——`at`/`batch`/`crontab`/`launchctl`/`screen`/`tmux`。
 * 它们派生的进程活过本次派发，写入在 reconcile 之后才落盘。只看命令位（跳过 `env`/`nohup`/`sudo` 等包装器），
 * 所以 `grep at file`、`echo screen` 不会被误伤。不带 `&` 的裸 `nohup` 是同步的（R4 已钉为允许），不在此列。
 */
const SCHEDULER_LAUNCHERS = new Set(['at', 'batch', 'crontab', 'launchctl', 'screen', 'tmux']);
const SCHEDULER_WRAPPERS = new Set(['env', 'sudo', 'command', 'nice', 'timeout', 'exec', 'nohup']);

/** Command-position word of a simple command after skipping wrappers and env assignments (`FOO=1 cmd`). */
function commandPositionWord(cmd: readonly ShellToken[]): string | undefined {
  const words = cmd.filter((t) => t.kind === 'word');
  let i = 0;
  while (i < words.length) {
    const w = words[i]?.text;
    if (w === undefined) return undefined;
    const base = w.replace(/^.*\//, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i += 1;
      continue;
    }
    if (SCHEDULER_WRAPPERS.has(base)) {
      i += 1;
      continue;
    }
    return base;
  }
  return undefined;
}

/**
 * R4-G2：前台 shell 里会活过本次派发的进程——未加引号的 job-control `&`（含 `( … & )` 子壳）、`setsid` / `disown`，
 * 以及藏在 `$( … & )` / 反引号里的 `&`；R5 再加命令位的调度器 / 会话脱离型命令。
 * 对账只在 `next()` 返回时执行一次，这类写者在它之后才落盘，看不见；
 * 宿主据此要求改用 `run_in_background: true`（有登记写者 + job/settled 对账）。脚本里有裸 `wait` 的 `&` 视为同步。
 */
export function detectDetachedJob(script: string, env: Readonly<Record<string, string>> = {}): string | null {
  const tokens = tokenizeShell(script, env);
  if (tokens.some((t) => t.kind === 'op' && t.text === '&')) {
    const waited = tokens.some((t) => t.kind === 'word' && t.text === 'wait');
    if (!waited) return 'job-control `&`';
  }
  for (const cmd of splitShellCommands(tokens)) {
    const hit = cmd
      .filter((t) => t.kind === 'word')
      .map((w) => w.text.replace(/^.*\//, ''))
      .find((w) => DETACHED_LAUNCHERS.has(w));
    if (hit) return `\`${hit}\` (detaches from the dispatch)`;
    const scheduler = commandPositionWord(cmd);
    if (scheduler && SCHEDULER_LAUNCHERS.has(scheduler)) return `\`${scheduler}\` (schedules a process that outlives the dispatch)`;
  }
  if (/`[^`]*&(?!&)/.test(script) || /\$\([^)]*&(?!&)/.test(script)) return 'job-control `&` inside a command substitution';
  return null;
}

/**
 * True when a simple command invokes the berrycode CLI (berrycode / berry / .../bin.js) with an
 * `auth-token` word after quote removal and expansion, or with an argument that cannot be resolved.
 */
export function invokesAuthTokenCli(script: string, env: Readonly<Record<string, string>> = {}): boolean {
  for (const cmd of splitShellCommands(tokenizeShell(script, env))) {
    const words = cmd.filter((t) => t.kind === 'word');
    const binIdx = words.findIndex((w) => AUTH_CLI_BIN_RE.test(w.text));
    if (binIdx < 0) continue;
    const rest = words.slice(binIdx + 1);
    if (rest.some((w) => /\bauth-token\b/i.test(w.text) || w.unresolved)) return true;
  }
  return false;
}
