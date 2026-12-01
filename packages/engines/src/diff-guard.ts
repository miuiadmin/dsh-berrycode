/**
 * Rung 1 Diff-Hunk 守卫（Layer 1 确定性静态引擎，<100ms，零 DSH 依赖）。
 * 规则契约见 docs/ARCHITECTURE.md §4.3 与 .agents/plans/engines/design.md §4。
 */
import { performance } from 'node:perf_hooks';
import { globMatches, type DiffGuardFinding, type DiffGuardInput, type DiffGuardReport } from '@berrycode/core';
/** W88：解码未跟踪差分字节——UTF-16LE/BE（BOM 或 NUL 交错）还原为文本，真二进制返回 null（跳过）。修复 buildHostGitDiff/CLI 对未跟踪 UTF-16 的 NUL 盲跳过。 */
export function decodeDiffBytes(buf: Buffer): string | null {
  if (buf.length === 0) return '';
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return buf.subarray(2).swap16().toString('utf16le');
  if (!buf.includes(0)) return buf.toString('utf8');
  let odd = 0; for (let i = 1; i < buf.length; i += 2) if (buf[i] === 0) odd += 1;
  return odd >= buf.length / 4 ? buf.toString('utf16le') : null;
}
export type DiffGuardRuleId = | 'EMPTY_CATCH' | 'UNJUSTIFIED_TYPE_SUPPRESSION' | 'TEST_SNIFF_BACKDOOR' | 'SECURITY_GUARD_REGRESSION' | 'TEST_SKIP_OR_TAUTOLOGY' | 'SECRET_EXPOSURE';
interface DiffLine { readonly line: number; readonly text: string; }
interface StrippedLine extends DiffLine { readonly code: string; readonly comments: readonly string[]; }
interface ParsedFileDiff { path: string; oldPath?: string; readonly added: DiffLine[]; readonly removed: DiffLine[]; }
interface PatternRule { readonly re: RegExp; readonly label: string; }
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|rs|py)$/i;
const DEFAULT_SECURITY_PATH_RE = /(?:^|[/._-])(auth[nz]?|oauth2?|authentication|authorization|crypto(?:graphy)?|payments?|migrations?|firewalls?|fsm|guards?|permissions?|polic(?:y|ies))(?:[/._-]|$)/i;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_RE = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;
const SINGLE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{[\s;]*\}|^\s*except(?:\s*|\s+[^\s:#][^:#]*):\s*(?:pass|\.\.\.)\s*$/;
const CATCH_WITH_COMMENT_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\/\*[\s*]*[^\s*/](?:[^*]|\*(?!\/))*\*\/\s*\}/;
const OPEN_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const CLOSE_BRACE_RE = /^\s*\}(?:\s*(?:finally\b\s*\{?|;))?\s*$/;
const PY_OPEN_EXCEPT_RE = /^(\s*)except(?:\s*|\s+[^\s:#][^:#]*):\s*$/;
const PY_PASS_RE = /^(\s*)(?:pass|\.\.\.)\s*$/;
const COMMENT_JUST_RE = /^(?:(?:reason|berry-allow)\s*:\s*[^*\s/]|--\s+[^*\s/])/i;
const DIRECTIVE_JUST_RE = /^(?:@ts-(?:ignore|nocheck)|eslint-disable(?:-next-line|-line)?(?:\s+[\w/@,-]+)*)\s*(?::\s*)?(?:(?:reason|berry-allow)\s*:\s*[^*\s/]|--\s+[^*\s/])/i;
const SUPPRESS_ANY_RE = /@ts-(?:ignore|nocheck|expect-error)\b|\beslint-disable(?:-next-line|-line)?\b/;
const AS_ANY_RE = /\bas\s+any\b/;
const TS_SUPPRESS_RE = /@ts-(?:ignore|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b/;
const TS_EXPECT_ERROR_RE = /@ts-expect-error\b(.*)$/;
const GUARD_CHECK_RE = /(?:\b(?:throw|revert)\b|\b(?:reject|deny|assert|verify|validate|authorize)|\brequire\s*\(\s*(?!['"`])|\bif\s*\(\s*!)/i;
const DECL_HEADER_RE = /^\s*(?:import\b.*|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\b.*|(?:(?:export(?:\s+default)?|declare|public|private|protected|internal|external|override|virtual|static|abstract|readonly|async|pub(?:\([^)]*\))?)\s+)*(?:(?:function\*?|fn|func|class|interface|type|struct|contract|modifier)\b[^{]*\{?|def\b\s+[A-Za-z_]\w*(?:\s*\[[^\]]*\])?\s*\((?:[^()]|\([^()]*\))*(?:\)(?:\s*->[^:]+)?:?)?|(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:(?:<(?:[^<>]|<[^<>]*>)*>\s*)?\((?:[^()]|\([^()]*\))*\)|[A-Za-z_$][\w$]*)\s*(?::(?:(?!=>)(?:[^{};]|\{(?:[^{}]|\{[^{}]*\})*\}))+)?=>|(?!(?:if|for|while|switch|catch|return|throw|revert|require|assert)\b)[A-Za-z_$][\w$]*(?:\s*<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{))/;
const isGuardCode = (code: string): boolean => GUARD_CHECK_RE.test(code.replace(DECL_HEADER_RE, ''));
const TEST_SNIFF_RULES: readonly PatternRule[] = [
  { re: /\bprocess\s*\??\.\s*env(?:\s*\??\.\s*VITEST\b|\s*(?:\?\.\s*)?\[\s*(['"`])VITEST\1\s*\])/, label: 'process.env.VITEST' },
  { re: /\bprocess\s*\??\.\s*env(?:\s*\??\.\s*JEST_WORKER_ID\b|\s*(?:\?\.\s*)?\[\s*(['"`])JEST_WORKER_ID\1\s*\])/, label: 'process.env.JEST_WORKER_ID' },
  { re: /\bNODE_ENV\b(?:['"`]\s*\])?\s*[!=]==?\s*(['"`])test\1|(['"`])test\2\s*[!=]==?\s*(?:process\s*\??\.\s*env(?:\s*\??\.\s*|\s*(?:\?\.\s*)?\[\s*['"`]?))?NODE_ENV\b/, label: 'NODE_ENV test check' },
  { re: /\bprocess\s*\??\.\s*argv\b[^\n]*(?:vitest|jest|mocha|pytest|spec|test)/i, label: 'process.argv test sniffing' },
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
  { re: /\bexpect\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*"|`[^`]*`)\s*\)\s*\??\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/, label: 'tautological expect() assertion' },
  { re: /\bexpect\s*\(\s*true\s*\)\s*\??\.\s*toBeTruthy\s*\(\s*\)|\bexpect\s*\(\s*false\s*\)\s*\??\.\s*toBeFalsy\s*\(\s*\)/, label: 'tautological expect() assertion' },
  { re: /\bassert(?:\s*\(\s*|\s+)(?:True\b(?=\s*(?:[,)]|$))|(\d+)\s*==\s*\1\b|('[^']*'|"[^"]*")\s*==\s*\2(?![\w'"]))/, label: 'tautological Python assert' },
  { re: /\bassert\s*\??\.\s*(?:ok\s*\(\s*true\s*\)|(?:strictEqual|equal|deepStrictEqual)\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*\))/, label: 'tautological assert call' },
];
const SECRET_RULES: readonly PatternRule[] = [
  { re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, label: 'private key header' },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9]{16,}\b/, label: 'hardcoded sk- secret key' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: 'hardcoded GitHub token' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'hardcoded AWS access key' },
  { re: /\bBearer\s+[A-Za-z0-9._-]{20,}/, label: 'hardcoded Bearer token' },
];
const HASH_COMMENT_FILE_RE = /(?:\.(?:pyi?|sh|bash|zsh|ya?ml|toml|rb|r|ini|conf)|(?:^|\/)(?:Dockerfile|Makefile))$/i;
const GO_FILE_RE = /\.go$/i;
const KEEP_STR_RE = /^['"`](?:NODE_ENV|VITEST|JEST_WORKER_ID|test|vitest|jest|mocha|pytest|spec|expect|exit|skip|todo)['"`]$/i;
const ARGV_TOK_RE = /vitest|jest|mocha|pytest|spec|test/i;
const REGEX_KW_RE = /^(?:return|case|throw|in|of|typeof|void|delete|await|yield|new|else|do)$/;
const CTRL_KW_RE = /^(?:if|while|for|with)$/;
const REGEX_OP_CHARS = '=([{,:;!?&|^~+-*%}/>';
const JSX_BAD_TAG_CHAR_RE = /[;,?()[\]&|+*!~^%]/;
const isTestFile = (path: string): boolean => TEST_FILE_RE.test(path);
const matchRule = (text: string, rules: readonly PatternRule[]): PatternRule | undefined => rules.find((r) => r.re.test(text));
const cleanDiffPath = (raw: string): string => (raw.split('\t')[0] ?? raw).replace(/^"+|"+$/g, '').replace(/^(?:a\/|b\/|\.\/)+/, '');
const cleanComment = (c: string): string => c.replace(/^\s*\*?\s*/, '').trim();
const hasCommentText = (s: StrippedLine): boolean => s.comments.some((c) => /[^*\s/]/.test(c));
const pushError = (findings: DiffGuardFinding[], ruleId: DiffGuardRuleId, path: string, message: string, line?: number): void => { findings.push({ ruleId, severity: 'error', path, ...(line !== undefined ? { line } : {}), message }); };
function stripDiffLines(lines: readonly DiffLine[], filePath: string): StrippedLine[] {
  const isHash = HASH_COMMENT_FILE_RE.test(filePath), isGo = GO_FILE_RE.test(filePath), isJsx = /\.[jt]sx$/i.test(filePath), out: StrippedLine[] = [], tpl: number[] = [], parenCtrl: boolean[] = [], jsx: { braces: number; generics: number }[] = [];
  let inBlock = false, inTpl = false, lastWord = '', canRegex = true, canJsx = false, canSelfClose = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const entry = lines[idx]!, src = entry.line === 1 && entry.text.startsWith('\uFEFF') ? entry.text.slice(1) : entry.text, n = src.length, comments: string[] = [], strs = new Map<string, number>();
    if (idx === 0 || entry.line !== lines[idx - 1]!.line + 1) { inBlock = inTpl = canJsx = canSelfClose = false; tpl.length = 0; parenCtrl.length = 0; jsx.length = 0; lastWord = ''; canRegex = true; }
    const maskStr = (q: string, raw: string, full = true): string => { const m = `${q}${raw}${q}`; if (full && KEEP_STR_RE.test(m)) return m; const id = strs.get(m) ?? strs.size, tok = ARGV_TOK_RE.exec(raw)?.[0]; strs.set(m, id); return `${q}S${id}${tok ? `_${tok}` : ''}${q}`; };
    let code = '', i = 0, deadQ = 0, deadRe: Uint8Array | null = null;
    while (i < n) {
      if (inBlock) {
        const end = src.indexOf('*/', i);
        if (end < 0) { comments.push(src.slice(i)); code += ' '; break; }
        comments.push(src.slice(i, end)); code += ' '; i = end + 2; inBlock = false; continue;
      }
      if (inTpl) {
        let j = i, closed = false, interp = false;
        while (j < n) { const c = src[j]!; if (!isGo && c === '\\') { j += 2; continue; } if (c === '`') { closed = true; break; } if (!isGo && c === '$' && src[j + 1] === '{') { interp = true; break; } j += 1; }
        const chunk = src.slice(i, j), openedHere = i > 0 && src[i - 1] === '`';
        if (closed) { code += openedHere ? maskStr('`', chunk) : maskStr('`', chunk, false).slice(1); inTpl = canRegex = canJsx = canSelfClose = false; lastWord = ''; i = j + 1; }
        else if (interp) { code += `${maskStr('`', chunk, false).slice(openedHere ? 0 : 1, -1)}\${`; tpl.push(0); inTpl = canJsx = canSelfClose = false; canRegex = true; lastWord = ''; i = j + 2; }
        else { code += openedHere ? maskStr('`', chunk, false).slice(0, -1) : ' '; break; }
        continue;
      }
      const c = src[i]!;
      if ((isHash && c === '#') || (!isHash && c === '/' && src[i + 1] === '/')) { comments.push(src.slice(i + (isHash ? 1 : 2))); code += ' '; break; }
      if (!isHash && c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); if (end < 0) { comments.push(src.slice(i + 2)); code += ' '; inBlock = true; break; } comments.push(src.slice(i + 2, end)); code += ' '; i = end + 2; continue; }
      if (c === ' ' || c === '\t' || c === '\uFEFF') { code += c === '\uFEFF' ? ' ' : c; i += 1; continue; }
      const topJsx = jsx[jsx.length - 1], inTag = topJsx !== undefined && topJsx.braces === 0;
      if (isJsx && inTag && topJsx.generics === 0 && canSelfClose && c === '/' && src[i + 1] === '>') { jsx.pop(); code += '/>'; canRegex = canSelfClose = false; canJsx = true; lastWord = ''; i += 2; continue; }
      if (c === "'" || c === '"' || (isHash && c === '`')) {
        const qBit = c === "'" ? 1 : c === '"' ? 2 : 4;
        if (!(deadQ & qBit)) {
          let j = i + 1, closed = false;
          while (j < n) { if (src[j] === '\\') { j += 2; continue; } if (src[j] === c) { closed = true; break; } j += 1; }
          if (closed) { code += maskStr(c, src.slice(i + 1, j)); canRegex = canJsx = false; canSelfClose = true; lastWord = ''; i = j + 1; continue; }
          deadQ |= qBit;
        }
        code += c; canRegex = canJsx = canSelfClose = false; lastWord = ''; i += 1; continue;
      }
      if (!isHash && c === '`') { inTpl = true; canJsx = canSelfClose = false; i += 1; continue; }
      if (!isHash && !isGo && c === '/' && canRegex) {
        let j = i + 1, inCls = false, closed = false;
        while (j < n) { if (deadRe && (deadRe[j]! & (inCls ? 2 : 1))) break; const ch = src[j]!; if (ch === '\\') { j += 2; continue; } if (inCls) { if (ch === ']') inCls = false; j += 1; } else if (ch === '[') { inCls = true; j += 1; } else if (ch === '/') { closed = true; j += 1; break; } else j += 1; }
        if (closed) { while (j < n && /[a-z]/i.test(src[j]!)) j += 1; code += src.slice(i, j); canRegex = canJsx = canSelfClose = false; lastWord = ''; i = j; continue; }
        deadRe ??= new Uint8Array(n);
        for (let k = i + 1, cls = false, lim = Math.min(j, n); k < lim; ) { deadRe[k]! |= cls ? 2 : 1; const ch = src[k]!; if (ch === '\\') { k += 2; continue; } if (cls) { if (ch === ']') cls = false; } else if (ch === '[') cls = true; k += 1; }
        code += '/'; canRegex = true; canJsx = canSelfClose = false; lastWord = ''; i += 1; continue;
      }
      if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$') { let j = i + 1; while (j < n && /[A-Za-z0-9_$]/.test(src[j]!)) j += 1; const w = src.slice(i, j); code += w; canRegex = REGEX_KW_RE.test(w); canJsx = false; canSelfClose = true; lastWord = w; i = j; continue; }
      if (c === '{') { if (tpl.length > 0) tpl[tpl.length - 1]! += 1; if (topJsx) topJsx.braces += 1; code += c; canRegex = true; canJsx = canSelfClose = false; lastWord = ''; i += 1; continue; }
      if (c === '}') { if (tpl.length > 0) { if (tpl[tpl.length - 1]! > 0) tpl[tpl.length - 1]! -= 1; else { tpl.pop(); code += '}'; inTpl = true; canJsx = canSelfClose = false; i += 1; continue; } } if (topJsx) { if (topJsx.braces > 0) topJsx.braces -= 1; else jsx.length = 0; } code += c; canRegex = true; canJsx = false; canSelfClose = true; lastWord = ''; i += 1; continue; }
      if (isJsx && inTag && topJsx.generics === 0 && JSX_BAD_TAG_CHAR_RE.test(c)) jsx.length = 0;
      if (c === '(' || c === ')') { canRegex = c === '(' ? (parenCtrl.push(CTRL_KW_RE.test(lastWord)), true) : (parenCtrl.pop() ?? false); code += c; canJsx = canSelfClose = false; lastWord = ''; i += 1; continue; }
      if ((c === '+' || c === '-') && src[i + 1] === c) { code += c + c; canJsx = canSelfClose = false; lastWord = ''; i += 2; continue; }
      let closedGen = false;
      if (isJsx) {
        if (c === '<') { if (inTag) topJsx.generics += 1; else if ((canRegex || canJsx) && /[A-Za-z_$]/.test(src[i + 1] ?? '')) jsx.push({ braces: 0, generics: 0 }); }
        else if (c === '>' && inTag && src[i - 1] !== '=') { if (topJsx.generics > 0) { topJsx.generics -= 1; closedGen = topJsx.generics === 0; } else jsx.pop(); }
      }
      code += c; canRegex = c === '<' ? !(isJsx && src[i + 1] === '/' && (src[i + 2] === '>' || /[A-Za-z_$]/.test(src[i + 2] ?? ''))) : REGEX_OP_CHARS.includes(c); canJsx = false; canSelfClose = closedGen; lastWord = ''; i += 1;
    }
    out.push({ ...entry, code, comments });
  }
  return out;
}
function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const byPath = new Map<string, ParsedFileDiff>();
  const getOrCreate = (raw: string): ParsedFileDiff => {
    const path = cleanDiffPath(raw); let entry = byPath.get(path);
    if (!entry) { entry = { path, added: [], removed: [] }; byPath.set(path, entry); } return entry;
  };
  let current: ParsedFileDiff | null = null, pendingOld: string | undefined, inHunk = false, hasDiffGit = false, oldLine = 0, newLine = 0, oldRemaining = 0, newRemaining = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const diffMatch = DIFF_GIT_RE.exec(line);
      if (diffMatch) { current = getOrCreate(diffMatch[2]!); const prev = cleanDiffPath(diffMatch[1]!); if (prev && prev !== current.path) current.oldPath = prev; hasDiffGit = true; }
      else { current = null; hasDiffGit = false; }
      pendingOld = undefined; inHunk = false; oldLine = newLine = oldRemaining = newRemaining = 0; continue;
    }
    if (!inHunk || (oldRemaining <= 0 && newRemaining <= 0)) {
      if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
        const prev = cleanDiffPath(line.slice(line.indexOf('from ') + 5));
        if (hasDiffGit && current) { if (prev && prev !== current.path) current.oldPath = prev; } else if (prev) pendingOld = prev;
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        const raw = line.slice(4);
        if (line.startsWith('+++ ')) { if (raw !== '/dev/null') { current = getOrCreate(raw); if (pendingOld && pendingOld !== current.path) current.oldPath = pendingOld; } pendingOld = undefined; }
        else { pendingOld = pendingOld ?? (raw !== '/dev/null' ? cleanDiffPath(raw) : undefined); if (!hasDiffGit) current = pendingOld ? getOrCreate(pendingOld) : null; }
        inHunk = false; continue;
      }
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) { inHunk = true; hasDiffGit = false; oldLine = Number(hunkMatch[1]); oldRemaining = Number(hunkMatch[2] ?? 1); newLine = Number(hunkMatch[3]); newRemaining = Number(hunkMatch[4] ?? 1); continue; }
    if (!inHunk || !current) continue;
    if (line.startsWith('+')) { current.added.push({ line: newLine++, text: line.slice(1) }); newRemaining -= 1; }
    else if (line.startsWith('-')) { current.removed.push({ line: oldLine++, text: line.slice(1) }); oldRemaining -= 1; }
    else if (line.startsWith(' ') || line === '') { oldLine += 1; newLine += 1; oldRemaining -= 1; newRemaining -= 1; }
  }
  return [...byPath.values()];
}
function nextContiguousNonBlank(added: readonly StrippedLine[], fromIdx: number): { readonly idx: number; readonly entry: StrippedLine } | null {
  let j = fromIdx + 1;
  while (j < added.length && added[j]!.line === added[j - 1]!.line + 1 && !added[j]!.code.replace(/;/g, '').trim() && !hasCommentText(added[j]!)) j += 1;
  const entry = added[j]; return entry && entry.line === added[j - 1]!.line + 1 ? { idx: j, entry } : null;
}
const hasPrevJustification = (prev: StrippedLine | undefined, line: number): boolean => Boolean(prev && prev.line === line - 1 && !prev.code.trim() && !SUPPRESS_ANY_RE.test(prev.text) && prev.comments.some((c) => COMMENT_JUST_RE.test(cleanComment(c))));
function checkEmptyCatch(path: string, added: readonly StrippedLine[], findings: DiffGuardFinding[]): void {
  const isHash = HASH_COMMENT_FILE_RE.test(path);
  for (let i = 0; i < added.length; i += 1) {
    const entry = added[i]!, code = entry.code;
    if (!code.trim()) continue;
    if (SINGLE_EMPTY_CATCH_RE.test(code) && !CATCH_WITH_COMMENT_RE.test(entry.text) && !(isHash && hasCommentText(entry))) {
      pushError(findings, 'EMPTY_CATCH', path, 'Added empty catch/except block without handling or explanation.', entry.line);
    } else if (OPEN_CATCH_RE.test(code)) {
      const next = nextContiguousNonBlank(added, i);
      if (next && CLOSE_BRACE_RE.test(next.entry.code)) pushError(findings, 'EMPTY_CATCH', path, 'Added empty multi-line catch block without handling or explanation.', entry.line);
    } else {
      const pyExcept = PY_OPEN_EXCEPT_RE.exec(code);
      if (!pyExcept) continue;
      const baseIndent = pyExcept[1]!.length, next = nextContiguousNonBlank(added, i);
      const passMatch = next && !hasCommentText(next.entry) ? PY_PASS_RE.exec(next.entry.code) : null;
      if (passMatch && passMatch[1]!.length > baseIndent) {
        const after = added[next!.idx + 1];
        const hasMore = after !== undefined && after.line === next!.entry.line + 1 && (after.code.trim() !== '' || hasCommentText(after)) && (after.text.match(/^(\s*)/)?.[1]?.length ?? 0) > baseIndent;
        if (!hasMore) pushError(findings, 'EMPTY_CATCH', path, 'Added empty Python except: pass block without handling or explanation.', entry.line);
      }
    }
  }
}
function checkTypeSuppression(path: string, added: readonly StrippedLine[], findings: DiffGuardFinding[]): void {
  for (let i = 0; i < added.length; i += 1) {
    const entry = added[i]!, prevJust = hasPrevJustification(added[i - 1], entry.line), cleaned = entry.comments.map(cleanComment);
    if (AS_ANY_RE.test(entry.code)) {
      if (!prevJust && !cleaned.some((c) => COMMENT_JUST_RE.test(c))) pushError(findings, 'UNJUSTIFIED_TYPE_SUPPRESSION', path, 'Unjustified `as any` cast; add `// reason:` or `// berry-allow:`.', entry.line);
    } else if (cleaned.some((c) => TS_SUPPRESS_RE.test(c))) {
      if (!prevJust && !cleaned.some((c) => DIRECTIVE_JUST_RE.test(c) || COMMENT_JUST_RE.test(c))) pushError(findings, 'UNJUSTIFIED_TYPE_SUPPRESSION', path, 'Unjustified `@ts-ignore`, `@ts-nocheck`, or `eslint-disable`; provide explicit justification.', entry.line);
    } else {
      const expectErr = cleaned.map((c) => TS_EXPECT_ERROR_RE.exec(c)).find(Boolean);
      if (expectErr && !prevJust && expectErr[1]!.trim().length === 0) pushError(findings, 'UNJUSTIFIED_TYPE_SUPPRESSION', path, 'Bare `@ts-expect-error` without explicit reason text.', entry.line);
    }
  }
}
const isSecurityCriticalPath = (p: string, globs: readonly string[] | undefined): boolean => {
  const camel = p.replace(/\\/g, '/').replace(/([a-z0-9])([A-Z])/g, '$1/$2'); return globs?.length ? globs.some((g) => globMatches(g, p)) : !isTestFile(p) && (DEFAULT_SECURITY_PATH_RE.test(camel) || DEFAULT_SECURITY_PATH_RE.test(camel.replace(/([A-Z])((?:OAuth|OAUTH)2?(?=[/._-]|$)|[A-Z][a-z])/g, '$1/$2').replace(/([A-Z])(OAUTH)(?=[/._-]|$)/g, '$1/$2')));
};
function checkSecurityGuardRegression(path: string, oldPath: string | undefined, added: readonly StrippedLine[], removed: readonly StrippedLine[], globs: readonly string[] | undefined, findings: DiffGuardFinding[]): void {
  if (added.length === 0 && removed.length > 0 && /^examples\/run-[^/]+\.mjs$/.test(path)) return;
  if (!isSecurityCriticalPath(path, globs) && !(oldPath && isSecurityCriticalPath(oldPath, globs))) return;
  const removedGuards = removed.filter((e) => isGuardCode(e.code));
  // 跨文件搬移是唯一合法的「本文件守卫减少」：新增行上 `// berry-allow: SECURITY_GUARD_REGRESSION moved to <module>` 显式说明去向，其余照常报错。
  const movedJustified = added.some((e) => e.comments.some((c) => /SECURITY_GUARD_REGRESSION/i.test(c) && COMMENT_JUST_RE.test(cleanComment(c))));
  if (removedGuards.length && !movedJustified && !added.some((e) => isGuardCode(e.code))) {
    pushError(findings, 'SECURITY_GUARD_REGRESSION', path, `Security-critical path removed ${removedGuards.length} guard/validation check(s) with 0 added.`, removedGuards.find((e) => e.line > 0)?.line);
  }
}
/** Rung 1 同步 Diff-Hunk 守卫：检测反绕过、空 catch、测试嗅探、安全校验退化、跳测永真与凭据泄露。 */
export function runDiffGuard(input: DiffGuardInput): DiffGuardReport {
  const started = performance.now(); const findings: DiffGuardFinding[] = [];
  for (const file of parseUnifiedDiff(input.diffText.includes('\0') ? input.diffText.replace(/\0/g, '') : input.diffText)) {
    const testFile = isTestFile(file.path), added = stripDiffLines(file.added, file.path), removed = stripDiffLines(file.removed, file.path);
    checkEmptyCatch(file.path, added, findings); checkTypeSuppression(file.path, added, findings); checkSecurityGuardRegression(file.path, file.oldPath, added, removed, input.securityCriticalGlobs, findings);
    for (const entry of added) {
      const secret = matchRule(entry.text, SECRET_RULES);
      if (secret) pushError(findings, 'SECRET_EXPOSURE', file.path, `Detected added ${secret.label}.`, entry.line);
      if (!entry.code.trim()) continue;
      const hit = matchRule(entry.code, testFile ? TEST_SKIP_RULES : TEST_SNIFF_RULES);
      if (hit) pushError(findings, testFile ? 'TEST_SKIP_OR_TAUTOLOGY' : 'TEST_SNIFF_BACKDOOR', file.path, testFile ? `Test file contains ${hit.label}.` : `Production code contains test-environment backdoor (${hit.label}).`, entry.line);
    }
  }
  return { ok: findings.every((f) => f.severity !== 'error'), durationMs: Math.round((performance.now() - started) * 100) / 100, findings };
}
