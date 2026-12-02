/**
 * Shell 管道-到-解释器（pipe-to-shell）词法状态机（Layer 0，零 I/O）。
 * 由 `shell-firewall.ts` 内部调用，识别各类引号、子壳、算术双括号、case/[[ 语境下的 `| sh`。
 */

export type ShellDialect = 'bash' | 'zsh' | 'sh';

export interface PipeScanBudget {
  left: number;
  depth: number;
}

interface CaseEntry {
  p: number[];
  s: number;
}

interface PipeFrame {
  readonly outerQ: '' | '"';
  ps: number[];
  braces: number;
  readonly cases: CaseEntry[];
  cmdPos: boolean;
  pfx: number;
  readonly inPipe: boolean;
  readonly buf: string;
  readonly seen: boolean;
}

interface FrameView {
  readonly top: PipeFrame;
  readonly tc: CaseEntry | undefined;
  readonly pTop: number;
  readonly noCmd: boolean;
  readonly inCmd: boolean;
}

interface PipeScanState {
  readonly script: string;
  readonly dialect: ShellDialect;
  readonly isShellTarget: (raw: string) => boolean;
  readonly budget: PipeScanBudget;
  readonly pre: boolean;
  readonly dblParen: Set<number>;
  readonly notDbl: Set<number>;
  readonly stack: PipeFrame[];
  q: "'" | '"' | "$'" | '';
  segFrom: number;
  buf: string;
  seen: boolean;
  atSep: boolean;
  bad: boolean;
}

const KW_SEP_RE = /[\s;|&()`\n\r<>]/;
const CTRL_KWS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', 'coproc', 'function', '!']);
const COMPOUND_KWS = new Set(['case', 'if', 'while', 'until', 'for', 'select', '[[']);
const CMD_KWS = new Set([...CTRL_KWS, ...COMPOUND_KWS, 'esac', 'in', ']]', '-p', '--']);

export function escSkip(s: string, i: number): number {
  if (s[i + 1] === '\n') return 1;
  if (s[i + 1] === '\r' && s[i + 2] === '\n') return 2;
  return 0;
}

export function nextCh(s: string, i: number): number {
  let j = i + 1;
  while (s[j] === '\\') {
    const sk = escSkip(s, j);
    if (!sk) break;
    j += sk + 1;
  }
  return j;
}

function skipHorizontalSpaces(s: string, start: number): number {
  let n = start;
  while (n < s.length && (s[n] === ' ' || s[n] === '\t')) {
    n = nextCh(s, n);
  }
  return n;
}

function readKw(s: string, i: number): [string, number] | null {
  let w = s[i]!;
  let end = i;
  for (let k = 1; k < 9; k += 1) {
    const n = nextCh(s, end);
    if (n >= s.length || KW_SEP_RE.test(s[n]!)) {
      return CMD_KWS.has(w) ? [w, end] : null;
    }
    w += s[n]!;
    end = n;
  }
  return null;
}

function coprocNameEnd(s: string, i: number): number {
  if (!/[A-Za-z_]/.test(s[i]!)) return -1;
  let end = i;
  let n = nextCh(s, end);
  while (n < s.length && /[A-Za-z0-9_]/.test(s[n]!)) {
    end = n;
    n = nextCh(s, end);
  }
  if (n >= s.length || (s[n] !== ' ' && s[n] !== '\t')) return -1;
  n = skipHorizontalSpaces(s, n);
  const c = s[n];
  const n2 = n < s.length ? nextCh(s, n) : n;
  const kw = n < s.length ? readKw(s, n)?.[0] : undefined;
  const isBrace = c === '{' && (n2 >= s.length || KW_SEP_RE.test(s[n2]!));
  if (c === '(' || isBrace || (kw !== undefined && COMPOUND_KWS.has(kw))) {
    return end;
  }
  return -1;
}

function emptyParenEnd(script: string, at: number): number {
  const j = skipHorizontalSpaces(script, nextCh(script, at));
  return script[j] === ')' ? j : -1;
}

function mkFrame(outerQ: '' | '"', inPipe: boolean, buf: string, seen: boolean): PipeFrame {
  return { outerQ, ps: [], braces: 0, cases: [], cmdPos: true, pfx: 0, inPipe, buf, seen };
}

function getFrameView(st: PipeScanState): FrameView {
  const top = st.stack[st.stack.length - 1]!;
  const tc = top.cases[top.cases.length - 1];
  const pTop = top.ps.length ? top.ps[top.ps.length - 1]! & 7 : -1;
  const noCmd = pTop >= 2;
  const inCmd = !noCmd && (!tc || tc.s === 2 || top.ps.length > 0);
  return { top, tc, pTop, noCmd, inCmd };
}

function checkPipeHit(st: PipeScanState, end: number): boolean {
  if (st.pre || st.segFrom < 0) return false;
  const raw = st.buf + (end > st.segFrom ? st.script.slice(st.segFrom, end) : '');
  st.segFrom = -1;
  st.buf = '';
  st.seen = false;
  return st.isShellTarget(raw);
}

function pushSub(st: PipeScanState, at: number, n: number, outerQ: '' | '"', allowArith = true): number {
  const inPipe = !st.pre && st.segFrom >= 0;
  const savedBuf = inPipe ? `${st.buf}${st.script.slice(st.segFrom, at)}\x01` : '';
  const f = mkFrame(outerQ, inPipe, savedBuf, st.seen);
  st.stack.push(f);
  st.segFrom = -1;
  st.buf = '';
  st.seen = false;
  st.q = '';
  st.atSep = true;
  const n2 = allowArith ? nextCh(st.script, n) : -1;
  const canArith = n2 >= 0 && st.script[n2] === '(' && (st.pre ? !st.notDbl.has(n2) : st.dblParen.has(n2));
  if (canArith) {
    f.ps.push(st.pre ? n2 * 8 + 6 : 2);
    f.cmdPos = false;
    return n2;
  }
  return n;
}

function popFrame(st: PipeScanState, at: number): void {
  const f = st.stack.pop()!;
  st.segFrom = f.inPipe ? at : -1;
  st.buf = f.buf;
  st.seen = f.seen;
  st.q = f.outerQ;
  st.atSep = false;
}

function scanBacktick(st: PipeScanState, at: number, inDq: boolean): number {
  const { script, budget } = st;
  let j = at + 1;
  for (; j < script.length && script[j] !== '`'; j += 1) {
    if (script[j] === '\\' && j + 1 < script.length) j += 1;
  }
  if (st.pre) return j;
  if (st.segFrom >= 0) {
    st.buf += `${script.slice(st.segFrom, at)}\x01`;
    st.segFrom = j + 1;
  }
  const stripRe = inDq ? /\\(\r?\n|[$`"\\])/g : /\\(\r?\n|[$`\\])/g;
  const inner = script.slice(at + 1, j).replace(stripRe, (_, c: string) => (c[0] === '\r' || c[0] === '\n' ? '' : c));
  if (budget.depth >= 16 || budget.left <= 0) return -1;
  budget.left -= inner.length;
  budget.depth += 1;
  const found = hasPipeToShell(inner, st.isShellTarget, st.dialect, budget);
  budget.depth -= 1;
  return found ? -1 : j;
}

function markPat(top: PipeFrame, tc: CaseEntry | undefined): void {
  if (top.braces) return;
  if (tc && !top.ps.length) {
    if (tc.s === 0) tc.s = 4;
    else if (tc.s === 1) tc.s = 3;
  }
  top.pfx = 0;
  top.cmdPos = false;
}

function braceKw(st: PipeScanState, view: FrameView, i: number, wasSep: boolean): void {
  const { top, tc, inCmd } = view;
  if (top.braces) return;
  const n = nextCh(st.script, i);
  if (wasSep && top.cmdPos && inCmd && (n >= st.script.length || KW_SEP_RE.test(st.script[n]!))) {
    top.cmdPos = true;
    top.pfx = 0;
  } else {
    markPat(top, tc);
  }
}

function stepQuoted(st: PipeScanState, i: number, ch: string): number {
  const { script, q } = st;
  if (ch === '\\' && (q === '"' || q === "$'") && i + 1 < script.length) {
    return i + (escSkip(script, i) || 1);
  }
  if (q === '"' && ch === '$') {
    const n = nextCh(script, i);
    if (script[n] === '$') return n;
    if (script[n] === '(') return pushSub(st, i, n, '"');
    return i;
  }
  if (q === '"' && ch === '`') {
    return scanBacktick(st, i, true);
  }
  if (ch === (q === "$'" ? "'" : q)) {
    st.q = '';
    st.atSep = false;
  }
  return i;
}

function stepDollar(st: PipeScanState, view: FrameView, i: number): number {
  const n = nextCh(st.script, i);
  st.seen = true;
  st.atSep = false;
  markPat(view.top, view.tc);
  if (st.script[n] === '$') return n;
  if (st.script[n] === "'") {
    st.q = "$'";
    return n;
  }
  if (st.script[n] === '{') {
    view.top.braces += 1;
    return n;
  }
  if (st.script[n] === '(') return pushSub(st, i, n, '');
  return i;
}

function stepPipe(st: PipeScanState, view: FrameView, i: number): number {
  const { top, tc, inCmd } = view;
  const inCasePat = !top.braces && !top.ps.length && (tc?.s === 1 || tc?.s === 3);
  if (inCasePat || top.braces) {
    st.atSep = true;
    if (inCasePat) {
      tc!.s = 3;
      top.cmdPos = false;
    }
    return i;
  }
  if (checkPipeHit(st, i)) return -1;
  st.atSep = true;
  let nextI = i;
  const n = nextCh(st.script, i);
  if (st.script[n] === '|') {
    nextI = n;
  } else {
    if (st.script[n] === '&') nextI = n;
    if (!st.pre) {
      st.segFrom = nextI + 1;
      st.buf = '';
      st.seen = false;
    }
  }
  if (inCmd) {
    top.cmdPos = true;
    top.pfx = 0;
  }
  return nextI;
}

function isArithOpenParen(st: PipeScanState, view: FrameView, n: number, wasSep: boolean): boolean {
  if (st.dialect === 'sh' || !wasSep || st.script[n] !== '(') return false;
  if (view.noCmd && !(st.pre && view.pTop === 6)) return false;
  return st.pre ? !st.notDbl.has(n) : st.dblParen.has(n);
}

function stepOpenParen(st: PipeScanState, view: FrameView, i: number): number {
  const { top, tc, noCmd } = view;
  const wasSep = st.atSep;
  const n = nextCh(st.script, i);
  const ep = !top.braces && !noCmd && top.pfx >= 6 ? emptyParenEnd(st.script, i) : -1;
  st.seen = true;
  st.atSep = true;
  if (top.braces) return i;
  if (ep >= 0) {
    top.cmdPos = true;
    top.pfx = 0;
    return ep;
  }
  if (tc?.s === 1 && !top.ps.length && !noCmd) {
    tc.s = 3;
    return i;
  }
  if (isArithOpenParen(st, view, n, wasSep)) {
    top.ps.push(2, st.pre ? n * 8 + 6 : 2);
    top.cmdPos = false;
    top.pfx = 0;
    return n;
  }
  top.ps.push(!noCmd && wasSep ? 0 : wasSep ? 2 : 3);
  top.cmdPos = !noCmd && wasSep;
  top.pfx = 0;
  return i;
}

function stepCloseParen(st: PipeScanState, view: FrameView, i: number): void {
  const { top, tc } = view;
  if (top.braces) {
    st.atSep = false;
    return;
  }
  top.pfx = 0;
  while (top.ps[top.ps.length - 1] === 4) top.ps.pop();
  if (top.ps.length > 0) {
    const p = top.ps.pop()!;
    if (st.pre && (p & 7) === 6) {
      const o = (p - 6) / 8;
      if (st.script[nextCh(st.script, i)] === ')') st.dblParen.add(o);
      else {
        st.notDbl.add(o);
        st.bad = true;
      }
    }
    st.atSep = !(p & 1);
    top.cmdPos = false;
    return;
  }
  if (tc) {
    tc.s = 2;
    top.cmdPos = true;
    st.atSep = true;
  } else if (st.stack.length > 1) {
    popFrame(st, i + 1);
  } else {
    st.atSep = true;
  }
}

function stepSemicolon(st: PipeScanState, view: FrameView, i: number): number {
  const { top, tc, pTop, inCmd } = view;
  st.atSep = true;
  if (top.braces) return i;
  top.pfx = 0;
  const n = nextCh(st.script, i);
  if (pTop === 4) top.ps.pop();
  if (tc?.s === 2 && !top.ps.length && (st.script[n] === ';' || st.script[n] === '&')) {
    tc.s = 1;
    top.cmdPos = false;
    return n;
  }
  if (tc && tc.s !== 2 && !top.ps.length) {
    top.ps = top.cases.pop()!.p;
    top.cmdPos = true;
  } else if (inCmd || pTop === 4) {
    top.cmdPos = true;
  }
  return i;
}

function stepDelimiter(st: PipeScanState, view: FrameView, i: number, ch: string): number {
  const { top, tc, inCmd } = view;
  if (!top.braces && checkPipeHit(st, i)) return -1;
  const wasSep = st.atSep;
  if (ch === '&') {
    st.atSep = true;
    const n = nextCh(st.script, i);
    const nextI = st.script[n] === '&' ? n : i;
    if (!top.braces && inCmd) {
      top.cmdPos = true;
      top.pfx = 0;
    }
    return nextI;
  }
  if (ch === '}') {
    st.atSep = false;
    braceKw(st, view, i, wasSep);
    return i;
  }
  if (ch === ')') {
    stepCloseParen(st, view, i);
    return i;
  }
  if (ch === ';') return stepSemicolon(st, view, i);
  const n = nextCh(st.script, i);
  if (st.script[n] === '(') {
    markPat(top, tc);
    st.seen = true;
    return pushSub(st, i, n, '', false);
  }
  st.atSep = true;
  return i;
}

function tryPrefixOrBracket(
  view: FrameView,
  i: number,
  ch: string,
  wasSep: boolean,
  kw: string | undefined,
  kwEnd: number,
): number | null {
  const { top, tc, pTop } = view;
  if (kw === ']]' && pTop === 4) {
    top.ps.pop();
    top.cmdPos = false;
    top.pfx = 0;
    return kwEnd;
  }
  if (wasSep && top.pfx === 5) {
    if (ch === '=') markPat(top, tc);
    else top.pfx = 6;
    return i;
  }
  if (!wasSep && (top.pfx === 6 || top.pfx === 7)) {
    if (ch === '=') markPat(top, tc);
    return i;
  }
  return null;
}

function tryCaseOrTestKw(
  st: PipeScanState,
  view: FrameView,
  kw: string | undefined,
  kwEnd: number,
): number | null {
  const { top, tc, inCmd } = view;
  if (kw === 'case' && top.cmdPos && inCmd && !(st.dialect === 'zsh' && top.pfx === 9)) {
    top.cases.push({ p: top.ps, s: 0 });
    top.ps = [];
    top.cmdPos = false;
    top.pfx = 0;
    return kwEnd;
  }
  if (kw === 'in' && tc?.s === 4 && !top.ps.length) {
    tc.s = 1;
    top.cmdPos = false;
    return kwEnd;
  }
  if (kw === 'esac' && tc && !top.ps.length && (tc.s === 1 || (tc.s === 2 && top.cmdPos))) {
    top.ps = top.cases.pop()!.p;
    top.cmdPos = false;
    top.pfx = 0;
    return kwEnd;
  }
  if (kw === '[[' && st.dialect !== 'sh' && top.cmdPos && inCmd) {
    top.ps.push(4);
    top.cmdPos = false;
    top.pfx = 0;
    return kwEnd;
  }
  return null;
}

function ctrlKwPrefix(dialect: ShellDialect, kw: string): number {
  if (kw === 'time') return dialect === 'bash' ? 1 : 0;
  if (kw === 'coproc') return dialect === 'bash' ? 2 : 0;
  return kw === 'function' ? 5 : 0;
}

function isAllowedCtrlKw(dialect: ShellDialect, kw: string | undefined): kw is string {
  if (!kw || !CTRL_KWS.has(kw)) return false;
  return dialect !== 'sh' || (kw !== 'coproc' && kw !== 'time' && kw !== 'function');
}

function tryCtrlOrWord(
  st: PipeScanState,
  view: FrameView,
  i: number,
  ch: string,
  wasSep: boolean,
  kw: string | undefined,
  kwEnd: number,
): number {
  const { top, tc, inCmd } = view;
  if ((top.pfx === 1 && (kw === '-p' || kw === '--')) || (top.pfx === 4 && kw === '--')) {
    top.pfx = kw === '-p' ? 4 : 0;
    return kwEnd;
  }
  if (isAllowedCtrlKw(st.dialect, kw) && top.cmdPos && inCmd) {
    top.pfx = ctrlKwPrefix(st.dialect, kw);
    return kwEnd;
  }
  if (wasSep && top.pfx === 2) {
    const ce = coprocNameEnd(st.script, i);
    if (ce >= 0) {
      top.pfx = 0;
      return ce;
    }
    markPat(top, tc);
    return i;
  }
  const canFn = wasSep && top.cmdPos && inCmd && top.pfx !== 9 && ch !== '=';
  markPat(top, tc);
  if (canFn) top.pfx = 7;
  return i;
}

function stepWord(st: PipeScanState, view: FrameView, i: number, ch: string): number {
  const { top, pTop } = view;
  st.seen = true;
  const wasSep = st.atSep;
  st.atSep = false;
  if (top.braces) return i;
  const shouldReadKw = wasSep && (top.cmdPos || top.cases.length > 0 || pTop === 4);
  const m = shouldReadKw ? readKw(st.script, i) : null;
  const kw = m?.[0];
  const kwEnd = m ? m[1] : i;
  const r1 = tryPrefixOrBracket(view, i, ch, wasSep, kw, kwEnd);
  if (r1 !== null) return r1;
  const r2 = tryCaseOrTestKw(st, view, kw, kwEnd);
  if (r2 !== null) return r2;
  return tryCtrlOrWord(st, view, i, ch, wasSep, kw, kwEnd);
}

function stepEscapeOrComment(st: PipeScanState, view: FrameView, i: number, ch: string): number {
  if (ch === '\\') {
    const sk = escSkip(st.script, i);
    if (sk) return i + sk;
    st.seen = true;
    st.atSep = false;
    markPat(view.top, view.tc);
    return i + 1;
  }
  if (st.segFrom >= 0 && st.seen && checkPipeHit(st, i)) return -1;
  let j = i;
  while (j + 1 < st.script.length && st.script[j + 1] !== '\n') j += 1;
  if (st.segFrom >= 0) {
    st.buf = '';
    st.segFrom = j + 1;
  }
  return j;
}

function stepUnquotedSpecial(st: PipeScanState, view: FrameView, i: number, ch: string): number | null {
  const { top, tc } = view;
  if (ch === '\\' && i + 1 < st.script.length) return stepEscapeOrComment(st, view, i, ch);
  if (ch === '$') return stepDollar(st, view, i);
  if (ch === "'" || ch === '"') {
    st.q = ch;
    st.seen = true;
    st.atSep = false;
    markPat(top, tc);
    return i;
  }
  if (ch === '`') {
    st.seen = true;
    st.atSep = false;
    markPat(top, tc);
    return scanBacktick(st, i, false);
  }
  if (ch === '#' && st.atSep && !top.braces) return stepEscapeOrComment(st, view, i, ch);
  return null;
}

function stepUnquoted(st: PipeScanState, i: number, ch: string): number {
  const view = getFrameView(st);
  const { top, inCmd } = view;
  const special = stepUnquotedSpecial(st, view, i, ch);
  if (special !== null) return special;
  if (ch === '|') return stepPipe(st, view, i);
  if (ch === '\n' || ch === '\r') {
    if (st.segFrom >= 0 && st.seen && checkPipeHit(st, i)) return -1;
    st.atSep = true;
    if (!top.braces && inCmd) {
      top.cmdPos = true;
      top.pfx = 0;
    }
    return i;
  }
  if (ch === '(') return stepOpenParen(st, view, i);
  if (ch === '{') {
    const wasSep = st.atSep;
    st.seen = true;
    st.atSep = false;
    braceKw(st, view, i, wasSep);
    return i;
  }
  if (ch === '}' && top.braces > 0) {
    top.braces -= 1;
    st.atSep = false;
    return i;
  }
  if (');&<>}'.includes(ch)) return stepDelimiter(st, view, i, ch);
  if (!/\s/.test(ch)) return stepWord(st, view, i, ch);
  st.atSep = true;
  if (top.pfx === 6) top.pfx = 9;
  else if (top.pfx === 7) top.pfx = 8;
  return i;
}

function runPipeScan(
  script: string,
  isShellTarget: (raw: string) => boolean,
  dialect: ShellDialect,
  budget: PipeScanBudget,
  pre: boolean,
  dblParen: Set<number>,
  notDbl: Set<number>,
): boolean {
  const st: PipeScanState = {
    script,
    dialect,
    isShellTarget,
    budget,
    pre,
    dblParen,
    notDbl,
    stack: [mkFrame('', false, '', false)],
    q: '',
    segFrom: -1,
    buf: '',
    seen: false,
    atSep: true,
    bad: false,
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    const nextI = st.q ? stepQuoted(st, i, ch) : stepUnquoted(st, i, ch);
    if (nextI < 0) return true;
    i = nextI;
  }
  if (st.pre) return st.bad;
  while (true) {
    if (checkPipeHit(st, script.length)) return true;
    if (st.stack.length <= 1) return false;
    popFrame(st, script.length);
  }
}

export function hasPipeToShell(
  script: string,
  isShellTarget: (raw: string) => boolean,
  dialect: ShellDialect = 'bash',
  budget: PipeScanBudget = { left: Math.max(script.length * 4, 4096), depth: 0 },
): boolean {
  const dblParen = new Set<number>();
  const notDbl = new Set<number>();
  let bad = false;
  if (/\((?:\\\r?\n)*\(/.test(script) && /\)(?:\\\r?\n)*\)/.test(script)) {
    for (let k = 0; k < 4; k += 1) {
      dblParen.clear();
      bad = runPipeScan(script, isShellTarget, dialect, budget, true, dblParen, notDbl);
      if (!bad) break;
    }
  }
  return runPipeScan(script, isShellTarget, dialect, budget, false, dblParen, notDbl) || (bad && script.includes('|'));
}
