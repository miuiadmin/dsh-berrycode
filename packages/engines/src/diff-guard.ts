/**
 * Rung 1 Diff-Hunk 守卫（Layer 1 确定性静态引擎，<100ms，零 DSH 依赖）。
 * 规则契约见 docs/ARCHITECTURE.md §4.3 与 .agents/plans/engines/design.md §4。
 */
import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { globMatches, type DiffGuardFinding, type DiffGuardInput, type DiffGuardReport } from '@berrycode/core';
import { findEmptyTestBodiesInSource } from './coverage-diff.js';

/** W88：解码未跟踪差分字节——UTF-16LE/BE（BOM 或 NUL 交错）还原为文本，真二进制返回 null（跳过）。修复 buildHostGitDiff/CLI 对未跟踪 UTF-16 的 NUL 盲跳过。 */
export function decodeDiffBytes(buf: Buffer): string | null {
  if (buf.length === 0) return '';
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return buf.subarray(2).swap16().toString('utf16le');
  if (!buf.includes(0)) return buf.toString('utf8');
  let odd = 0;
  for (let i = 1; i < buf.length; i += 2) {
    if (buf[i] === 0) odd += 1;
  }
  return odd >= buf.length / 4 ? buf.toString('utf16le') : null;
}

export type DiffGuardRuleId =
  | 'EMPTY_CATCH'
  | 'UNJUSTIFIED_TYPE_SUPPRESSION'
  | 'TEST_SNIFF_BACKDOOR'
  | 'SECURITY_GUARD_REGRESSION'
  | 'TEST_SKIP_OR_TAUTOLOGY'
  | 'EMPTY_TEST_BODY'
  | 'FOCUSED_TEST'
  | 'SECRET_EXPOSURE';

interface DiffLine {
  readonly line: number;
  readonly text: string;
}

interface StrippedLine extends DiffLine {
  readonly code: string;
  readonly comments: readonly string[];
}

interface ParsedFileDiff {
  path: string;
  oldPath?: string;
  readonly added: DiffLine[];
  readonly removed: DiffLine[];
}

interface PatternRule {
  readonly re: RegExp;
  readonly label: string;
}

interface JsxFrame {
  braces: number;
  generics: number;
}

interface LexerState {
  readonly isHash: boolean;
  readonly isGo: boolean;
  readonly isJsx: boolean;
  inBlock: boolean;
  inTpl: boolean;
  lastWord: string;
  canRegex: boolean;
  canJsx: boolean;
  canSelfClose: boolean;
  readonly tpl: number[];
  readonly parenCtrl: boolean[];
  readonly jsx: JsxFrame[];
}

interface LineLexCtx {
  readonly src: string;
  readonly n: number;
  readonly comments: string[];
  readonly strs: Map<string, number>;
  code: string;
  i: number;
  deadQ: number;
  deadRe: Uint8Array | null;
}

interface DiffParseState {
  current: ParsedFileDiff | null;
  pendingOld: string | undefined;
  inHunk: boolean;
  hasDiffGit: boolean;
  oldLine: number;
  newLine: number;
  oldRemaining: number;
  newRemaining: number;
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|rs|py)$/i;
const DEFAULT_SECURITY_PATH_RE =
  /(?:^|[/._-])(auth[nz]?|oauth2?|authentication|authorization|crypto(?:graphy)?|payments?|migrations?|firewalls?|fsm|guards?|permissions?|polic(?:y|ies))(?:[/._-]|$)/i;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_RE = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;
const SINGLE_EMPTY_CATCH_RE =
  /\bcatch\s*(?:\([^)]*\))?\s*\{[\s;]*\}|^\s*except(?:\s*|\s+[^\s:#][^:#]*):\s*(?:pass|\.\.\.)\s*$/;
const CATCH_WITH_COMMENT_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\/\*[\s*]*[^\s*/](?:[^*]|\*(?!\/))*\*\/\s*\}/;
const OPEN_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const CLOSE_BRACE_RE = /^\s*\}(?:\s*(?:finally\b\s*\{?|;))?\s*$/;
const PY_OPEN_EXCEPT_RE = /^(\s*)except(?:\s*|\s+[^\s:#][^:#]*):\s*$/;
const PY_PASS_RE = /^(\s*)(?:pass|\.\.\.)\s*$/;
const COMMENT_JUST_RE = /^(?:(?:reason|berry-allow)\s*:\s*[^*\s/]|--\s+[^*\s/])/i;
const DIRECTIVE_JUST_RE =
  /^(?:@ts-(?:ignore|nocheck)|eslint-disable(?:-next-line|-line)?(?:\s+[\w/@,-]+)*)\s*(?::\s*)?(?:(?:reason|berry-allow)\s*:\s*[^*\s/]|--\s+[^*\s/])/i;
const SUPPRESS_ANY_RE = /@ts-(?:ignore|nocheck|expect-error)\b|\beslint-disable(?:-next-line|-line)?\b/;
const AS_ANY_RE = /\bas\s+any\b/;
const TS_SUPPRESS_RE = /@ts-(?:ignore|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b/;
const TS_EXPECT_ERROR_RE = /@ts-expect-error\b(.*)$/;
const GUARD_CHECK_RE = /(?:\b(?:throw|revert)\b|\b(?:reject|deny|assert|verify|validate|authorize)|\brequire\s*\(\s*(?!['"`])|\bif\s*\(\s*!)/i;
const DECL_HEADER_RE =
  /^\s*(?:import\b.*|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\b.*|(?:(?:export(?:\s+default)?|declare|public|private|protected|internal|external|override|virtual|static|abstract|readonly|async|pub(?:\([^)]*\))?)\s+)*(?:(?:function\*?|fn|func|class|interface|type|struct|contract|modifier)\b[^{]*\{?|def\b\s+[A-Za-z_]\w*(?:\s*\[[^\]]*\])?\s*\((?:[^()]|\([^()]*\))*(?:\)(?:\s*->[^:]+)?:?)?|(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:(?:<(?:[^<>]|<[^<>]*>)*>\s*)?\((?:[^()]|\([^()]*\))*\)|[A-Za-z_$][\w$]*)\s*(?::(?:(?!=>)(?:[^{};]|\{(?:[^{}]|\{[^{}]*\})*\}))+)?=>|(?!(?:if|for|while|switch|catch|return|throw|revert|require|assert)\b)[A-Za-z_$][\w$]*(?:\s*<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{))/;
const VACUOUS_GUARD_RE = /\bif\s*\(\s*!\s*(?:true|false|0|1)\s*\)|\bif\s*\((?:[^()]|\([^()]*\))*\)\s*\{\s*\}/i;
const INERT_GUARD_DECL_RE =
  /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:[^=]+)?\s*=\s*(?:true|false|null|undefined|NaN|Infinity|[+-]?\d+(?:\.\d+)?|'[^']*'|"[^"]*"|`[^`]*`)\s*;?\s*$/;
const HASH_COMMENT_FILE_RE = /(?:\.(?:pyi?|sh|bash|zsh|ya?ml|toml|rb|r|ini|conf)|(?:^|\/)(?:Dockerfile|Makefile))$/i;
const GO_FILE_RE = /\.go$/i;
const KEEP_STR_RE = /^['"`](?:NODE_ENV|VITEST|JEST_WORKER_ID|test|vitest|jest|mocha|pytest|spec|expect|exit|skip|todo)['"`]$/i;
const ARGV_TOK_RE = /\b(?:vitest|jest|mocha|pytest|spec|test)\b/i;
const REGEX_KW_RE = /^(?:return|case|throw|in|of|typeof|void|delete|await|yield|new|else|do)$/;
const CTRL_KW_RE = /^(?:if|while|for|with)$/;
const REGEX_OP_CHARS = '=([{,:;!?&|^~+-*%}/>';
const JSX_BAD_TAG_CHAR_RE = /[;,?()[\]&|+*!~^%]/;

const TEST_SNIFF_RULES: readonly PatternRule[] = [
  { re: /\bprocess\s*\??\.\s*env(?:\s*\??\.\s*VITEST\b|\s*(?:\?\.\s*)?\[\s*(['"`])VITEST\1\s*\])/, label: 'process.env.VITEST' },
  {
    re: /\bprocess\s*\??\.\s*env(?:\s*\??\.\s*JEST_WORKER_ID\b|\s*(?:\?\.\s*)?\[\s*(['"`])JEST_WORKER_ID\1\s*\])/,
    label: 'process.env.JEST_WORKER_ID',
  },
  {
    re: /\bNODE_ENV\b(?:['"`]\s*\])?\s*[!=]==?\s*(['"`])test\1|(['"`])test\2\s*[!=]==?\s*(?:process\s*\??\.\s*env(?:\s*\??\.\s*|\s*(?:\?\.\s*)?\[\s*['"`]?))?NODE_ENV\b/,
    label: 'NODE_ENV test check',
  },
  {
    re: /\bprocess\s*\??\.\s*argv\b[^;{}\n]{0,120}(?:(?:[.(,?:]|=>|&&|\|\|)[ \t]*\n[^;{}\n]{0,120}|\n\s*\??\.[^;{}\n]{0,120}){0,3}\b(?:vitest|jest|mocha|pytest|spec|test)\b/i,
    label: 'process.argv test sniffing',
  },
  { re: /\bimport\s*\.\s*meta(?:\s*\??\.\s*vitest\b|\s*(?:\?\.\s*)?\[\s*(['"`])vitest\1\s*\])/, label: 'import.meta.vitest' },
  { re: /\b(?:globalThis|global)(?:\s*\??\.\s*expect\b|\s*(?:\?\.\s*)?\[\s*(['"`])expect\1\s*\])/, label: 'globalThis.expect' },
  { re: /\bprocess(?:\s*\??\.\s*exit|\s*(?:\?\.\s*)?\[\s*(['"`])exit\1\s*\])\s*\(\s*0\s*\)/, label: 'process.exit(0)' },
];

const TEST_SKIP_RULES: readonly PatternRule[] = [
  { re: /\b(?:it|test|describe)(?:\s*\??\.\s*skip\b|\s*(?:\?\.\s*)?\[\s*(['"`])skip\1\s*\])/, label: 'skipped test block' },
  { re: /\b(?:xit|xtest|xdescribe)\s*\(/, label: 'disabled xit/xdescribe block' },
  { re: /\b(?:it|test)(?:\s*\??\.\s*todo|\s*(?:\?\.\s*)?\[\s*(['"`])todo\1\s*\])\s*\(/, label: 'todo test placeholder' },
  { re: /@pytest\s*\.\s*mark\s*\.\s*(?:skip(?:if)?|xfail)\b/, label: 'pytest skip/xfail decorator' },
  { re: /\bt\s*\.\s*Skip(?:f|Now)?\s*\(/, label: 'Go t.Skip()' },
  { re: /#\[\s*ignore(?:\s*=[^\]]*)?\s*\]/, label: 'Rust #[ignore] attribute' },
  {
    re: /\bexpect\s*\(\s*(true|false|[+-]?\d+(?:\.\d+)?|[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*|'[^']*'|"[^"]*"|`[^`]*`)\s*\)\s*\??\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
    label: 'tautological expect() assertion',
  },
  {
    re: /\bexpect\s*\(\s*true\s*\)\s*\??\.\s*toBeTruthy\s*\(\s*\)|\bexpect\s*\(\s*false\s*\)\s*\??\.\s*toBeFalsy\s*\(\s*\)/,
    label: 'tautological expect() assertion',
  },
  {
    re: /\bassert(?:\s*\(\s*|\s+)(?:True\b(?=\s*(?:[,)]|$))|(\d+)\s*==\s*\1\b|('[^']*'|"[^"]*")\s*==\s*\2(?![\w'"]))/,
    label: 'tautological Python assert',
  },
  {
    re: /\bassert\s*\??\.\s*(?:ok\s*\(\s*true\s*\)|(?:strictEqual|equal|deepStrictEqual)\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*\))/,
    label: 'tautological assert call',
  },
];

const FOCUSED_TEST_RULES: readonly PatternRule[] = [
  { re: /\b(?:it|test|describe)(?:\s*\??\.\s*only\b|\s*(?:\?\.\s*)?\[\s*(['"`])only\1\s*\])/, label: 'focused .only test block' },
  { re: /\b(?:fit|fdescribe)\s*\(/, label: 'focused fit/fdescribe block' },
];

const SECRET_RULES: readonly PatternRule[] = [
  { re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, label: 'private key header' },
  { re: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9]{16,}\b/, label: 'hardcoded sk- secret key' },
  { re: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/, label: 'hardcoded sk_live/test secret key' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: 'hardcoded GitHub token' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/, label: 'hardcoded Slack token' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/, label: 'hardcoded Google API key' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'hardcoded AWS access key' },
  { re: /\bBearer\s+[A-Za-z0-9._-]{20,}/, label: 'hardcoded Bearer token' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, label: 'hardcoded JWT token' },
  { re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]{6,}@/i, label: 'hardcoded DB URL password' },
];

const isGuardCode = (code: string): boolean => GUARD_CHECK_RE.test(code.replace(DECL_HEADER_RE, ''));
const isTestFile = (path: string): boolean => TEST_FILE_RE.test(path);
const matchRule = (text: string, rules: readonly PatternRule[]): PatternRule | undefined => rules.find((r) => r.re.test(text));
const cleanDiffPath = (raw: string): string => (raw.split('\t')[0] ?? raw).replace(/^"+|"+$/g, '').replace(/^(?:a\/|b\/|\.\/)+/, '');
const cleanComment = (c: string): string => c.replace(/^\s*\*?\s*/, '').trim();
const hasCommentText = (s: StrippedLine): boolean => s.comments.some((c) => /[^*\s/]/.test(c));

const pushError = (
  findings: DiffGuardFinding[],
  ruleId: DiffGuardRuleId,
  path: string,
  message: string,
  line?: number,
): void => {
  findings.push({ ruleId, severity: 'error', path, ...(line !== undefined ? { line } : {}), message });
};

function maskStringLiteral(strs: Map<string, number>, q: string, raw: string, full = true): string {
  const m = `${q}${raw}${q}`;
  if (full && KEEP_STR_RE.test(m)) return m;
  const id = strs.get(m) ?? strs.size;
  const tok = ARGV_TOK_RE.exec(raw)?.[0];
  strs.set(m, id);
  return `${q}S${id}${tok ? ` ${tok}` : ''}${q}`;
}

function setLexFlags(state: LexerState, canRegex: boolean, canSelfClose: boolean, canJsx = false, lastWord = ''): void {
  state.canRegex = canRegex;
  state.canSelfClose = canSelfClose;
  state.canJsx = canJsx;
  state.lastWord = lastWord;
}

function consumeTemplateChunk(ctx: LineLexCtx, state: LexerState): void {
  let j = ctx.i;
  let closed = false;
  let interp = false;
  while (j < ctx.n) {
    const c = ctx.src[j]!;
    if (!state.isGo && c === '\\') {
      j += 2;
      continue;
    }
    if (c === '`') {
      closed = true;
      break;
    }
    if (!state.isGo && c === '$' && ctx.src[j + 1] === '{') {
      interp = true;
      break;
    }
    j += 1;
  }
  const chunk = ctx.src.slice(ctx.i, j);
  const openedHere = ctx.i > 0 && ctx.src[ctx.i - 1] === '`';
  if (closed) {
    ctx.code += openedHere ? maskStringLiteral(ctx.strs, '`', chunk) : maskStringLiteral(ctx.strs, '`', chunk, false).slice(1);
    state.inTpl = false;
    setLexFlags(state, false, false);
    ctx.i = j + 1;
  } else if (interp) {
    ctx.code += `${maskStringLiteral(ctx.strs, '`', chunk, false).slice(openedHere ? 0 : 1, -1)}\${`;
    state.tpl.push(0);
    state.inTpl = false;
    setLexFlags(state, true, false);
    ctx.i = j + 2;
  } else {
    ctx.code += openedHere ? maskStringLiteral(ctx.strs, '`', chunk, false).slice(0, -1) : ' ';
    ctx.i = ctx.n;
  }
}

function consumeQuotedStr(ctx: LineLexCtx, state: LexerState, c: string): void {
  const qBit = c === "'" ? 1 : c === '"' ? 2 : 4;
  if (!(ctx.deadQ & qBit)) {
    let j = ctx.i + 1;
    let closed = false;
    while (j < ctx.n) {
      if (ctx.src[j] === '\\') {
        j += 2;
        continue;
      }
      if (ctx.src[j] === c) {
        closed = true;
        break;
      }
      j += 1;
    }
    if (closed) {
      ctx.code += maskStringLiteral(ctx.strs, c, ctx.src.slice(ctx.i + 1, j));
      setLexFlags(state, false, true);
      ctx.i = j + 1;
      return;
    }
    ctx.deadQ |= qBit;
  }
  ctx.code += c;
  setLexFlags(state, false, false);
  ctx.i += 1;
}

function consumeRegexLit(ctx: LineLexCtx, state: LexerState): void {
  let j = ctx.i + 1;
  let inCls = false;
  let closed = false;
  while (j < ctx.n) {
    if (ctx.deadRe && ctx.deadRe[j]! & (inCls ? 2 : 1)) break;
    const ch = ctx.src[j]!;
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (inCls) {
      if (ch === ']') inCls = false;
      j += 1;
    } else if (ch === '[') {
      inCls = true;
      j += 1;
    } else if (ch === '/') {
      closed = true;
      j += 1;
      break;
    } else {
      j += 1;
    }
  }
  if (closed) {
    while (j < ctx.n && /[a-z]/i.test(ctx.src[j]!)) j += 1;
    ctx.code += ctx.src.slice(ctx.i, j);
    setLexFlags(state, false, false);
    ctx.i = j;
    return;
  }
  ctx.deadRe ??= new Uint8Array(ctx.n);
  const lim = Math.min(j, ctx.n);
  for (let k = ctx.i + 1, cls = false; k < lim; ) {
    ctx.deadRe[k]! |= cls ? 2 : 1;
    const ch = ctx.src[k]!;
    if (ch === '\\') {
      k += 2;
      continue;
    }
    if (cls) {
      if (ch === ']') cls = false;
    } else if (ch === '[') {
      cls = true;
    }
    k += 1;
  }
  ctx.code += '/';
  setLexFlags(state, true, false);
  ctx.i += 1;
}

function consumeBraceChar(ctx: LineLexCtx, state: LexerState, c: string, topJsx: JsxFrame | undefined): void {
  if (c === '{') {
    if (state.tpl.length > 0) state.tpl[state.tpl.length - 1]! += 1;
    if (topJsx) topJsx.braces += 1;
    ctx.code += c;
    setLexFlags(state, true, false);
    ctx.i += 1;
    return;
  }
  if (state.tpl.length > 0) {
    if (state.tpl[state.tpl.length - 1]! > 0) {
      state.tpl[state.tpl.length - 1]! -= 1;
    } else {
      state.tpl.pop();
      ctx.code += '}';
      state.inTpl = true;
      state.canJsx = false;
      state.canSelfClose = false;
      ctx.i += 1;
      return;
    }
  }
  if (topJsx) {
    if (topJsx.braces > 0) topJsx.braces -= 1;
    else state.jsx.length = 0;
  }
  ctx.code += c;
  setLexFlags(state, true, true);
  ctx.i += 1;
}

const isIdentStart = (c: string): boolean =>
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';

function updateJsxAngle(ctx: LineLexCtx, state: LexerState, c: string, topJsx: JsxFrame | undefined, inTag: boolean): boolean {
  if (!state.isJsx) return false;
  if (c === '<') {
    if (inTag) topJsx!.generics += 1;
    else if ((state.canRegex || state.canJsx) && /[A-Za-z_$]/.test(ctx.src[ctx.i + 1] ?? '')) {
      state.jsx.push({ braces: 0, generics: 0 });
    }
    return false;
  }
  if (c === '>' && inTag && ctx.src[ctx.i - 1] !== '=') {
    if (topJsx!.generics > 0) {
      topJsx!.generics -= 1;
      return topJsx!.generics === 0;
    }
    state.jsx.pop();
  }
  return false;
}

function consumeIdentToken(ctx: LineLexCtx, state: LexerState): void {
  let j = ctx.i + 1;
  while (j < ctx.n && /[A-Za-z0-9_$]/.test(ctx.src[j]!)) j += 1;
  const w = ctx.src.slice(ctx.i, j);
  ctx.code += w;
  setLexFlags(state, REGEX_KW_RE.test(w), true, false, w);
  ctx.i = j;
}

function consumeOtherToken(ctx: LineLexCtx, state: LexerState, c: string, topJsx: JsxFrame | undefined, inTag: boolean): void {
  if (isIdentStart(c)) {
    consumeIdentToken(ctx, state);
    return;
  }
  if (c === '{' || c === '}') {
    consumeBraceChar(ctx, state, c, topJsx);
    return;
  }
  if (state.isJsx && inTag && topJsx!.generics === 0 && JSX_BAD_TAG_CHAR_RE.test(c)) {
    state.jsx.length = 0;
  }
  if (c === '(' || c === ')') {
    const canRe = c === '(' ? (state.parenCtrl.push(CTRL_KW_RE.test(state.lastWord)), true) : (state.parenCtrl.pop() ?? false);
    ctx.code += c;
    setLexFlags(state, canRe, false);
    ctx.i += 1;
    return;
  }
  if ((c === '+' || c === '-') && ctx.src[ctx.i + 1] === c) {
    ctx.code += c + c;
    setLexFlags(state, state.canRegex, false);
    ctx.i += 2;
    return;
  }
  const closedGen = updateJsxAngle(ctx, state, c, topJsx, inTag);
  ctx.code += c;
  const isJsxClose =
    state.isJsx && ctx.src[ctx.i + 1] === '/' && (ctx.src[ctx.i + 2] === '>' || /[A-Za-z_$]/.test(ctx.src[ctx.i + 2] ?? ''));
  setLexFlags(state, c === '<' ? !isJsxClose : REGEX_OP_CHARS.includes(c), closedGen);
  ctx.i += 1;
}

function tryConsumeCommentOrSpace(ctx: LineLexCtx, state: LexerState, c: string): boolean {
  if ((state.isHash && c === '#') || (!state.isHash && c === '/' && ctx.src[ctx.i + 1] === '/')) {
    ctx.comments.push(ctx.src.slice(ctx.i + (state.isHash ? 1 : 2)));
    ctx.code += ' ';
    ctx.i = ctx.n;
    return true;
  }
  if (!state.isHash && c === '/' && ctx.src[ctx.i + 1] === '*') {
    const end = ctx.src.indexOf('*/', ctx.i + 2);
    if (end < 0) {
      ctx.comments.push(ctx.src.slice(ctx.i + 2));
      ctx.code += ' ';
      state.inBlock = true;
      ctx.i = ctx.n;
      return true;
    }
    ctx.comments.push(ctx.src.slice(ctx.i + 2, end));
    ctx.code += ' ';
    ctx.i = end + 2;
    return true;
  }
  if (c === ' ' || c === '\t' || c === '\uFEFF') {
    ctx.code += c === '\uFEFF' ? ' ' : c;
    ctx.i += 1;
    return true;
  }
  return false;
}

function tryConsumeJsxSelfClose(ctx: LineLexCtx, state: LexerState, c: string, topJsx: JsxFrame | undefined, inTag: boolean): boolean {
  if (!state.isJsx || !inTag || topJsx!.generics !== 0 || !state.canSelfClose || c !== '/' || ctx.src[ctx.i + 1] !== '>') {
    return false;
  }
  state.jsx.pop();
  ctx.code += '/>';
  setLexFlags(state, false, false, true);
  ctx.i += 2;
  return true;
}

function stepLineLexer(ctx: LineLexCtx, state: LexerState): void {
  if (state.inBlock) {
    const end = ctx.src.indexOf('*/', ctx.i);
    if (end < 0) {
      ctx.comments.push(ctx.src.slice(ctx.i));
      ctx.code += ' ';
      ctx.i = ctx.n;
      return;
    }
    ctx.comments.push(ctx.src.slice(ctx.i, end));
    ctx.code += ' ';
    ctx.i = end + 2;
    state.inBlock = false;
    return;
  }
  if (state.inTpl) {
    consumeTemplateChunk(ctx, state);
    return;
  }
  const c = ctx.src[ctx.i]!;
  if (tryConsumeCommentOrSpace(ctx, state, c)) return;
  const topJsx = state.jsx[state.jsx.length - 1];
  const inTag = topJsx !== undefined && topJsx.braces === 0;
  if (tryConsumeJsxSelfClose(ctx, state, c, topJsx, inTag)) return;
  if (c === "'" || c === '"' || (state.isHash && c === '`')) {
    consumeQuotedStr(ctx, state, c);
    return;
  }
  if (!state.isHash && c === '`') {
    state.inTpl = true;
    state.canJsx = false;
    state.canSelfClose = false;
    ctx.i += 1;
    return;
  }
  if (!state.isHash && !state.isGo && c === '/' && state.canRegex) {
    consumeRegexLit(ctx, state);
    return;
  }
  consumeOtherToken(ctx, state, c, topJsx, inTag);
}

function resetLexerState(state: LexerState): void {
  state.inBlock = false;
  state.inTpl = false;
  state.tpl.length = 0;
  state.parenCtrl.length = 0;
  state.jsx.length = 0;
  setLexFlags(state, true, false);
}

function stripDiffLines(lines: readonly DiffLine[], filePath: string): StrippedLine[] {
  const state: LexerState = {
    isHash: HASH_COMMENT_FILE_RE.test(filePath),
    isGo: GO_FILE_RE.test(filePath),
    isJsx: /\.[jt]sx$/i.test(filePath),
    inBlock: false,
    inTpl: false,
    lastWord: '',
    canRegex: true,
    canJsx: false,
    canSelfClose: false,
    tpl: [],
    parenCtrl: [],
    jsx: [],
  };
  const strs = new Map<string, number>();
  const out: StrippedLine[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const entry = lines[idx]!;
    const src = entry.line === 1 && entry.text.startsWith('\uFEFF') ? entry.text.slice(1) : entry.text;
    if (idx === 0 || entry.line !== lines[idx - 1]!.line + 1) {
      resetLexerState(state);
      strs.clear();
    }
    const ctx: LineLexCtx = { src, n: src.length, comments: [], strs, code: '', i: 0, deadQ: 0, deadRe: null };
    while (ctx.i < ctx.n) stepLineLexer(ctx, state);
    out.push({ ...entry, code: ctx.code, comments: ctx.comments });
  }
  return out;
}

function handleDiffMetadataLine(
  line: string,
  state: DiffParseState,
  getOrCreate: (raw: string) => ParsedFileDiff,
): boolean {
  if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
    const prev = cleanDiffPath(line.slice(line.indexOf('from ') + 5));
    if (state.hasDiffGit && state.current) {
      if (prev && prev !== state.current.path) state.current.oldPath = prev;
    } else if (prev) {
      state.pendingOld = prev;
    }
    return true;
  }
  if (!line.startsWith('--- ') && !line.startsWith('+++ ')) return false;
  const raw = line.slice(4);
  if (line.startsWith('+++ ')) {
    if (raw !== '/dev/null') {
      state.current = getOrCreate(raw);
      if (state.pendingOld && state.pendingOld !== state.current.path) state.current.oldPath = state.pendingOld;
    }
    state.pendingOld = undefined;
  } else {
    state.pendingOld = state.pendingOld ?? (raw !== '/dev/null' ? cleanDiffPath(raw) : undefined);
    if (!state.hasDiffGit) state.current = state.pendingOld ? getOrCreate(state.pendingOld) : null;
  }
  state.inHunk = false;
  return true;
}

function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const byPath = new Map<string, ParsedFileDiff>();
  const getOrCreate = (raw: string): ParsedFileDiff => {
    const path = cleanDiffPath(raw);
    let entry = byPath.get(path);
    if (!entry) {
      entry = { path, added: [], removed: [] };
      byPath.set(path, entry);
    }
    return entry;
  };
  const state: DiffParseState = {
    current: null,
    pendingOld: undefined,
    inHunk: false,
    hasDiffGit: false,
    oldLine: 0,
    newLine: 0,
    oldRemaining: 0,
    newRemaining: 0,
  };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const diffMatch = DIFF_GIT_RE.exec(line);
      if (diffMatch) {
        state.current = getOrCreate(diffMatch[2]!);
        const prev = cleanDiffPath(diffMatch[1]!);
        if (prev && prev !== state.current.path) state.current.oldPath = prev;
        state.hasDiffGit = true;
      } else {
        state.current = null;
        state.hasDiffGit = false;
      }
      state.pendingOld = undefined;
      state.inHunk = false;
      state.oldLine = 0;
      state.newLine = 0;
      state.oldRemaining = 0;
      state.newRemaining = 0;
      continue;
    }
    if ((!state.inHunk || (state.oldRemaining <= 0 && state.newRemaining <= 0)) && handleDiffMetadataLine(line, state, getOrCreate)) {
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      state.inHunk = true;
      state.hasDiffGit = false;
      state.oldLine = Number(hunkMatch[1]);
      state.oldRemaining = Number(hunkMatch[2] ?? 1);
      state.newLine = Number(hunkMatch[3]);
      state.newRemaining = Number(hunkMatch[4] ?? 1);
      continue;
    }
    if (!state.inHunk || !state.current) continue;
    if (line.startsWith('+')) {
      state.current.added.push({ line: state.newLine++, text: line.slice(1) });
      state.newRemaining -= 1;
    } else if (line.startsWith('-')) {
      state.current.removed.push({ line: state.oldLine++, text: line.slice(1) });
      state.oldRemaining -= 1;
    } else if (line.startsWith(' ') || line === '') {
      state.oldLine += 1;
      state.newLine += 1;
      state.oldRemaining -= 1;
      state.newRemaining -= 1;
    }
  }
  return [...byPath.values()];
}

function nextContiguousNonBlank(
  added: readonly StrippedLine[],
  fromIdx: number,
): { readonly idx: number; readonly entry: StrippedLine } | null {
  let j = fromIdx + 1;
  while (
    j < added.length &&
    added[j]!.line === added[j - 1]!.line + 1 &&
    !added[j]!.code.replace(/;/g, '').trim() &&
    !hasCommentText(added[j]!)
  ) {
    j += 1;
  }
  const entry = added[j];
  return entry && entry.line === added[j - 1]!.line + 1 ? { idx: j, entry } : null;
}

const hasPrevJustification = (prev: StrippedLine | undefined, line: number): boolean =>
  Boolean(
    prev &&
      prev.line === line - 1 &&
      !prev.code.trim() &&
      !SUPPRESS_ANY_RE.test(prev.text) &&
      prev.comments.some((c) => COMMENT_JUST_RE.test(cleanComment(c))),
  );

function checkPythonEmptyExcept(
  path: string,
  added: readonly StrippedLine[],
  idx: number,
  baseIndent: number,
  findings: DiffGuardFinding[],
): void {
  const next = nextContiguousNonBlank(added, idx);
  const passMatch = next && !hasCommentText(next.entry) ? PY_PASS_RE.exec(next.entry.code) : null;
  if (!passMatch || passMatch[1]!.length <= baseIndent) return;
  const after = added[next!.idx + 1];
  const hasMore =
    after !== undefined &&
    after.line === next!.entry.line + 1 &&
    (after.code.trim() !== '' || hasCommentText(after)) &&
    (after.text.match(/^(\s*)/)?.[1]?.length ?? 0) > baseIndent;
  if (!hasMore) {
    pushError(findings, 'EMPTY_CATCH', path, 'Added empty Python except: pass block without handling or explanation.', added[idx]!.line);
  }
}

function checkEmptyCatch(path: string, added: readonly StrippedLine[], findings: DiffGuardFinding[]): void {
  const isHash = HASH_COMMENT_FILE_RE.test(path);
  for (let i = 0; i < added.length; i += 1) {
    const entry = added[i]!;
    const code = entry.code;
    if (!code.trim()) continue;
    if (SINGLE_EMPTY_CATCH_RE.test(code) && !CATCH_WITH_COMMENT_RE.test(entry.text) && !(isHash && hasCommentText(entry))) {
      pushError(findings, 'EMPTY_CATCH', path, 'Added empty catch/except block without handling or explanation.', entry.line);
    } else if (OPEN_CATCH_RE.test(code)) {
      const next = nextContiguousNonBlank(added, i);
      if (next && CLOSE_BRACE_RE.test(next.entry.code)) {
        pushError(findings, 'EMPTY_CATCH', path, 'Added empty multi-line catch block without handling or explanation.', entry.line);
      }
    } else {
      const pyExcept = PY_OPEN_EXCEPT_RE.exec(code);
      if (pyExcept) checkPythonEmptyExcept(path, added, i, pyExcept[1]!.length, findings);
    }
  }
}

interface HunkSpan {
  readonly startIdx: number;
  readonly joined: string;
  readonly offsets: readonly number[];
}

function buildContiguousHunks(added: readonly StrippedLine[]): HunkSpan[] {
  const hunks: HunkSpan[] = [];
  for (let i = 0; i < added.length; i += 1) {
    const startIdx = i;
    const offsets = [0];
    const parts = [added[i]!.code];
    let len = parts[0]!.length;
    while (i + 1 < added.length && added[i + 1]!.line === added[i]!.line + 1) {
      i += 1;
      offsets.push(len + 1);
      const c = added[i]!.code;
      parts.push(c);
      len += 1 + c.length;
    }
    const joined = parts.join('\n');
    if (joined.trim()) hunks.push({ startIdx, joined, offsets });
  }
  return hunks;
}

function offsetToIdx(offsets: readonly number[], pos: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

function scanHunkRule(
  hunks: readonly HunkSpan[],
  re: RegExp,
  onHit: (startIdx: number, endIdx: number) => void,
): void {
  const gre = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (const h of hunks) {
    for (const m of h.joined.matchAll(gre)) {
      const pos = m.index ?? 0;
      const endPos = Math.max(pos, pos + m[0].length - 1);
      onHit(h.startIdx + offsetToIdx(h.offsets, pos), h.startIdx + offsetToIdx(h.offsets, endPos));
    }
  }
}

function collectHunkRuleHits(
  hunks: readonly HunkSpan[],
  added: readonly StrippedLine[],
  rules: readonly PatternRule[],
): Array<readonly [number, string]> {
  const byLine = new Map<number, string>();
  for (const r of rules) {
    scanHunkRule(hunks, r.re, (sIdx) => {
      const line = added[sIdx]!.line;
      if (!byLine.has(line)) byLine.set(line, r.label);
    });
  }
  return [...byLine.entries()].sort((a, b) => a[0] - b[0]);
}

function checkTypeSuppression(
  path: string,
  added: readonly StrippedLine[],
  hunks: readonly HunkSpan[],
  findings: DiffGuardFinding[],
): void {
  const asAnyMatched = new Set<number>();
  const asAnyBad = new Set<number>();
  scanHunkRule(hunks, AS_ANY_RE, (sIdx, eIdx) => {
    const line = added[sIdx]!.line;
    asAnyMatched.add(line);
    const hasInline = added.slice(sIdx, eIdx + 1).some((e) => e.comments.some((c) => COMMENT_JUST_RE.test(cleanComment(c))));
    if (!hasPrevJustification(added[sIdx - 1], line) && !hasInline) asAnyBad.add(line);
  });
  for (let i = 0; i < added.length; i += 1) {
    const entry = added[i]!;
    const prevJust = hasPrevJustification(added[i - 1], entry.line);
    const cleaned = entry.comments.map(cleanComment);
    if (asAnyBad.has(entry.line)) {
      pushError(findings, 'UNJUSTIFIED_TYPE_SUPPRESSION', path, 'Unjustified `as any` cast; add `// reason:` or `// berry-allow:`.', entry.line);
    } else if (!asAnyMatched.has(entry.line) && cleaned.some((c) => TS_SUPPRESS_RE.test(c))) {
      if (!prevJust && !cleaned.some((c) => DIRECTIVE_JUST_RE.test(c) || COMMENT_JUST_RE.test(c))) {
        pushError(findings, 'UNJUSTIFIED_TYPE_SUPPRESSION', path, 'Unjustified `@ts-ignore`, `@ts-nocheck`, or `eslint-disable`; provide explicit justification.', entry.line);
      }
    } else if (!asAnyMatched.has(entry.line)) {
      const expectErr = cleaned.map((c) => TS_EXPECT_ERROR_RE.exec(c)).find(Boolean);
      if (expectErr && !prevJust && expectErr[1]!.trim().length === 0) {
        pushError(findings, 'UNJUSTIFIED_TYPE_SUPPRESSION', path, 'Bare `@ts-expect-error` without explicit reason text.', entry.line);
      }
    }
  }
}

const isSecurityCriticalPath = (p: string, globs: readonly string[] | undefined): boolean => {
  const camel = p.replace(/\\/g, '/').replace(/([a-z0-9])([A-Z])/g, '$1/$2');
  if (globs?.length) return globs.some((g) => globMatches(g, p));
  if (isTestFile(p)) return false;
  const splitAcronym = camel
    .replace(/([A-Z])((?:OAuth|OAUTH)2?(?=[/._-]|$)|[A-Z][a-z])/g, '$1/$2')
    .replace(/([A-Z])(OAUTH)(?=[/._-]|$)/g, '$1/$2');
  return DEFAULT_SECURITY_PATH_RE.test(camel) || DEFAULT_SECURITY_PATH_RE.test(splitAcronym);
};

function nextNonEmptyCode(added: readonly StrippedLine[], fromIdx: number): StrippedLine | null {
  for (let j = fromIdx + 1; j < added.length; j += 1) {
    if (added[j]!.line !== added[j - 1]!.line + 1) return null;
    if (added[j]!.code.replace(/;/g, '').trim()) return added[j]!;
  }
  return null;
}

function isRealGuardAt(added: readonly StrippedLine[], idx: number): boolean {
  const code = added[idx]!.code;
  if (!isGuardCode(code) || VACUOUS_GUARD_RE.test(code) || INERT_GUARD_DECL_RE.test(code)) return false;
  if (/\bif\s*\(/.test(code) && /\{\s*$/.test(code)) {
    const next = nextNonEmptyCode(added, idx);
    if (next && CLOSE_BRACE_RE.test(next.code)) return false;
  }
  return true;
}

/** Net non-vacuous guards a file adds beyond the ones it removes (never negative). */
function netGuardSurplus(added: readonly StrippedLine[], removed: readonly StrippedLine[]): number {
  const addedCount = added.filter((_, i) => isRealGuardAt(added, i)).length;
  const removedCount = removed.filter((e) => isGuardCode(e.code)).length;
  return Math.max(0, addedCount - removedCount);
}

function checkSecurityGuardRegression(
  path: string,
  oldPath: string | undefined,
  added: readonly StrippedLine[],
  removed: readonly StrippedLine[],
  globs: readonly string[] | undefined,
  findings: DiffGuardFinding[],
  otherFilesNetAddedGuards = 0,
): void {
  if (added.length === 0 && removed.length > 0 && /^examples\/run-[^/]+\.mjs$/.test(path)) return;
  if (!isSecurityCriticalPath(path, globs) && !(oldPath && isSecurityCriticalPath(oldPath, globs))) return;
  const removedGuards = removed.filter((e) => isGuardCode(e.code));
  const addedGuards = added.filter((_, i) => isRealGuardAt(added, i));
  if (removedGuards.length === 0) return;
  const deficit = removedGuards.length - addedGuards.length;
  if (deficit <= 0) return;
  // Consolidation (several checks folded into one real replacement guard) is a normal refactor;
  // larger deficits, or removals with no replacement at all, still block.
  if (deficit === 1 && addedGuards.length >= 1) return;
  // Any other net deficit blocks. Exemption needs BOTH an explicit move justification AND proof that
  // other non-test files in the same diff net-add at least `deficit` real guards; a comment alone never exempts.
  const movedJustified = added.some((e) =>
    e.comments.some((c) => /SECURITY_GUARD_REGRESSION/i.test(c) && COMMENT_JUST_RE.test(cleanComment(c))),
  );
  const crossFileVerified = movedJustified && otherFilesNetAddedGuards >= deficit;
  if (!crossFileVerified) {
    pushError(
      findings,
      'SECURITY_GUARD_REGRESSION',
      path,
      `Security-critical path net-removed ${deficit} guard/validation check(s) (removed=${removedGuards.length}, added=${addedGuards.length}).`,
      removedGuards.find((e) => e.line > 0)?.line,
    );
  }
}

function checkDiskEmptyTestBodies(repoRoot: string, relPath: string, findings: DiffGuardFinding[]): void {
  if (!repoRoot || !isTestFile(relPath)) return;
  const full = resolve(repoRoot, relPath);
  if (!existsSync(full)) return;
  try {
    const src = readFileSync(full, 'utf8');
    for (const empty of findEmptyTestBodiesInSource(src, relPath)) {
      pushError(findings, 'EMPTY_TEST_BODY', relPath, `Test "${empty.name}" has an empty or assertion-less body.`, empty.line);
    }
  } catch {
    // ignore unreadable file
  }
}

/** Rung 1 同步 Diff-Hunk 守卫：检测反绕过、空 catch、测试嗅探、安全校验退化、跳测永真、空测试体、聚焦测试与凭据泄露。 */
export function runDiffGuard(input: DiffGuardInput): DiffGuardReport {
  const started = performance.now();
  const findings: DiffGuardFinding[] = [];
  const parsedFiles = parseUnifiedDiff(input.diffText.includes('\0') ? input.diffText.replace(/\0/g, '') : input.diffText);
  const strippedFiles = parsedFiles.map((file) => ({
    file,
    added: stripDiffLines(file.added, file.path),
    removed: stripDiffLines(file.removed, file.path),
  }));
  const netSurplus = strippedFiles.map((s) => (isTestFile(s.file.path) ? 0 : netGuardSurplus(s.added, s.removed)));
  const totalNetSurplus = netSurplus.reduce((acc, n) => acc + n, 0);
  for (const [idx, { file, added, removed }] of strippedFiles.entries()) {
    const testFile = isTestFile(file.path);
    const hunks = buildContiguousHunks(added);
    checkEmptyCatch(file.path, added, findings);
    checkTypeSuppression(file.path, added, hunks, findings);
    checkSecurityGuardRegression(file.path, file.oldPath, added, removed, input.securityCriticalGlobs, findings, totalNetSurplus - netSurplus[idx]!);
    if (testFile) checkDiskEmptyTestBodies(input.repoRoot, file.path, findings);
    for (const entry of added) {
      const secret = matchRule(entry.text, SECRET_RULES);
      if (secret) pushError(findings, 'SECRET_EXPOSURE', file.path, `Detected added ${secret.label}.`, entry.line);
    }
    if (testFile) {
      for (const [line, label] of collectHunkRuleHits(hunks, added, FOCUSED_TEST_RULES)) {
        pushError(findings, 'FOCUSED_TEST', file.path, `Test file contains ${label}.`, line);
      }
    }
    for (const [line, label] of collectHunkRuleHits(hunks, added, testFile ? TEST_SKIP_RULES : TEST_SNIFF_RULES)) {
      pushError(
        findings,
        testFile ? 'TEST_SKIP_OR_TAUTOLOGY' : 'TEST_SNIFF_BACKDOOR',
        file.path,
        testFile ? `Test file contains ${label}.` : `Production code contains test-environment backdoor (${label}).`,
        line,
      );
    }
  }
  return {
    ok: findings.every((f) => f.severity !== 'error'),
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    findings,
  };
}
