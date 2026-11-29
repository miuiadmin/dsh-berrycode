/**
 * Rung 1 Diff-Hunk 守卫（Layer 1 确定性静态引擎，<100ms，零 DSH 依赖）。
 * 规则契约见 docs/ARCHITECTURE.md §4.3 与 .agents/plans/engines/design.md §4。
 */
import { performance } from 'node:perf_hooks';
import { globMatches, type DiffGuardFinding, type DiffGuardInput, type DiffGuardReport } from '@berrycode/core';

export type DiffGuardRuleId =
  | 'EMPTY_CATCH' | 'UNJUSTIFIED_TYPE_SUPPRESSION' | 'TEST_SNIFF_BACKDOOR'
  | 'SECURITY_GUARD_REGRESSION' | 'TEST_SKIP_OR_TAUTOLOGY' | 'SECRET_EXPOSURE';

interface DiffLine { readonly line: number; readonly text: string; }
interface StrippedLine extends DiffLine { readonly code: string; readonly comments: readonly string[]; }
interface ParsedFileDiff { path: string; readonly added: DiffLine[]; readonly removed: DiffLine[]; }
interface PatternRule { readonly re: RegExp; readonly label: string; }

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|rs|py)$/i;
const DEFAULT_SECURITY_PATH_RE = /(?:^|[/._-])(auth[nz]?|oauth2?|authentication|authorization|crypto(?:graphy)?|payments?|migrations?|firewalls?|fsm|guards?|permissions?|polic(?:y|ies))(?:[/._-]|$)/i;
const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_RE = /^diff --git (?:"?a\/.+?"?) (?:"?b\/(.+?)"?)$/;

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
const GUARD_CHECK_RE = /(?:\b(?:throw|reject|deny|assert|verify|validate|authorize)|\bif\s*\(\s*!)/i;

const TEST_SNIFF_RULES: readonly PatternRule[] = [
  { re: /\bprocess\s*\??\.\s*env(?:\s*\??\.\s*VITEST\b|\s*(?:\?\.)?\s*\[\s*(['"`])VITEST\1\s*\])/, label: 'process.env.VITEST' },
  { re: /\bprocess\s*\??\.\s*env(?:\s*\??\.\s*JEST_WORKER_ID\b|\s*(?:\?\.)?\s*\[\s*(['"`])JEST_WORKER_ID\1\s*\])/, label: 'process.env.JEST_WORKER_ID' },
  { re: /\bNODE_ENV\b(?:\s*['"`]?\s*\])?\s*[!=]==?\s*(['"`])test\1|(['"`])test\2\s*[!=]==?\s*(?:process\s*\??\.\s*env(?:\s*\??\.\s*|\s*(?:\?\.)?\s*\[\s*['"`]?))?NODE_ENV\b/, label: 'NODE_ENV test check' },
  { re: /\bprocess\s*\??\.\s*argv\b[^\n]*(?:vitest|jest|mocha|pytest|spec|test)/i, label: 'process.argv test sniffing' },
  { re: /\bimport\s*\.\s*meta(?:\s*\??\.\s*vitest\b|\s*(?:\?\.)?\s*\[\s*(['"`])vitest\1\s*\])/, label: 'import.meta.vitest' },
  { re: /\b(?:globalThis|global)(?:\s*\??\.\s*expect\b|\s*(?:\?\.)?\s*\[\s*(['"`])expect\1\s*\])/, label: 'globalThis.expect' },
  { re: /\bprocess(?:\s*\??\.\s*exit|\s*(?:\?\.)?\s*\[\s*(['"`])exit\1\s*\])\s*\(\s*0\s*\)/, label: 'process.exit(0)' },
];

const TEST_SKIP_RULES: readonly PatternRule[] = [
  { re: /\b(?:it|test|describe)(?:\s*\??\.\s*skip\b|\s*(?:\?\.)?\s*\[\s*(['"`])skip\1\s*\])/, label: 'skipped test block' },
  { re: /\b(?:xit|xtest|xdescribe)\s*\(/, label: 'disabled xit/xdescribe block' },
  { re: /\b(?:it|test)(?:\s*\??\.\s*todo|\s*(?:\?\.)?\s*\[\s*(['"`])todo\1\s*\])\s*\(/, label: 'todo test placeholder' },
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
const KEEP_STR_RE = /^['"`](?:VITEST|JEST_WORKER_ID|test|vitest|jest|mocha|pytest|spec|expect|exit|skip|todo)['"`]$/i;
const HASH_TOKEN_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|#.*$/g;
const GO_TOKEN_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`]*`|\/\*.*?(?:\*\/|$)|\/\/.*$/g;
const SLASH_TOKEN_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|(?<=^|[=([{,:;!?&|^~+\-*%<>]|\b(?:return|case|throw|in|of|typeof|void|delete|await|yield|new|else|do))[ \t]*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*|\/\*.*?(?:\*\/|$)|\/\/.*$/g;
const isTestFile = (path: string): boolean => TEST_FILE_RE.test(path);
const matchRule = (text: string, rules: readonly PatternRule[]): PatternRule | undefined => rules.find((r) => r.re.test(text));
const cleanDiffPath = (raw: string): string => (raw.split('\t')[0] ?? raw).replace(/^"+|"+$/g, '').replace(/^(?:a\/|b\/|\.\/)+/, '');
const cleanComment = (c: string): string => c.replace(/^\s*\*?\s*/, '').trim();
const hasCommentText = (s: StrippedLine): boolean => s.comments.some((c) => /[^*\s/]/.test(c));
const pushError = (findings: DiffGuardFinding[], ruleId: DiffGuardRuleId, path: string, message: string, line?: number): void => { findings.push({ ruleId, severity: 'error', path, ...(line !== undefined ? { line } : {}), message }); };

function stripDiffLines(lines: readonly DiffLine[], filePath: string): StrippedLine[] {
  const isHash = HASH_COMMENT_FILE_RE.test(filePath), isGo = GO_FILE_RE.test(filePath), re = isHash ? HASH_TOKEN_RE : isGo ? GO_TOKEN_RE : SLASH_TOKEN_RE;
  const out: StrippedLine[] = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const entry = lines[i]!;
    if (i === 0 || entry.line !== lines[i - 1]!.line + 1) inBlock = false;
    const comments: string[] = [], strs = new Map<string, number>();
    const maskStr = (m: string): string => { if (KEEP_STR_RE.test(m) || (m[0] === '`' && !isGo && m.includes('${'))) return m; const id = strs.get(m) ?? strs.size; strs.set(m, id); return `${m[0]}S${id}${m[0]}`; };
    let src = entry.text, prefix = '';
    if (!isHash && inBlock) {
      const end = src.indexOf('*/');
      if (end < 0) { comments.push(src); out.push({ ...entry, code: ' ', comments }); continue; }
      comments.push(src.slice(0, end)); prefix = ' '; src = src.slice(end + 2); inBlock = false;
    }
    const code = prefix + src.replace(re, (m) => {
      if (isHash) return m[0] === '#' ? (comments.push(m.slice(1)), ' ') : maskStr(m);
      if (m.startsWith('//')) return (comments.push(m.slice(2)), ' ');
      if (m.startsWith('/*')) { const closed = m.length >= 4 && m.endsWith('*/'); if (!closed) inBlock = true; comments.push(closed ? m.slice(2, -2) : m.slice(2)); return ' '; }
      return `'"\``.includes(m[0]!) ? maskStr(m) : m;
    });
    out.push({ ...entry, code, comments });
  }
  return out;
}

function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const byPath = new Map<string, ParsedFileDiff>();
  const getOrCreate = (raw: string): ParsedFileDiff => {
    const path = cleanDiffPath(raw);
    let entry = byPath.get(path);
    if (!entry) { entry = { path, added: [], removed: [] }; byPath.set(path, entry); }
    return entry;
  };
  let current: ParsedFileDiff | null = null;
  let inHunk = false, hasDiffGit = false, newLine = 0, oldRemaining = 0, newRemaining = 0;

  for (const line of diffText.split(/\r?\n/)) {
    const diffMatch = DIFF_GIT_RE.exec(line);
    if (diffMatch) {
      current = getOrCreate(diffMatch[1]!);
      inHunk = false; hasDiffGit = true; newLine = oldRemaining = newRemaining = 0;
      continue;
    }
    if ((!inHunk || (oldRemaining <= 0 && newRemaining <= 0)) && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      const raw = line.slice(4);
      if (line.startsWith('+++ ')) { if (raw !== '/dev/null') current = getOrCreate(raw); }
      else if (!hasDiffGit) current = raw !== '/dev/null' ? getOrCreate(raw) : null;
      inHunk = false;
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true; hasDiffGit = false;
      oldRemaining = Number(hunkMatch[1] ?? 1); newLine = Number(hunkMatch[2]); newRemaining = Number(hunkMatch[3] ?? 1);
      continue;
    }
    if (!inHunk || !current) continue;
    if (line.startsWith('+')) { current.added.push({ line: newLine++, text: line.slice(1) }); newRemaining -= 1; }
    else if (line.startsWith('-')) { current.removed.push({ line: newLine, text: line.slice(1) }); oldRemaining -= 1; }
    else if (line.startsWith(' ') || line === '') { newLine += 1; oldRemaining -= 1; newRemaining -= 1; }
  }
  return [...byPath.values()];
}

function nextContiguousNonBlank(added: readonly StrippedLine[], fromIdx: number): { readonly idx: number; readonly entry: StrippedLine } | null {
  let j = fromIdx + 1;
  while (j < added.length && added[j]!.line === added[j - 1]!.line + 1 && !added[j]!.code.replace(/;/g, '').trim() && !hasCommentText(added[j]!)) j += 1;
  const entry = added[j];
  return entry && entry.line === added[j - 1]!.line + 1 ? { idx: j, entry } : null;
}

const hasPrevJustification = (prev: StrippedLine | undefined, line: number): boolean =>
  Boolean(prev && prev.line === line - 1 && !prev.code.trim() && !SUPPRESS_ANY_RE.test(prev.text) && prev.comments.some((c) => COMMENT_JUST_RE.test(cleanComment(c))));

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

function checkSecurityGuardRegression(path: string, added: readonly StrippedLine[], removed: readonly StrippedLine[], globs: readonly string[] | undefined, findings: DiffGuardFinding[]): void {
  const camel = path.replace(/\\/g, '/').replace(/([a-z0-9])([A-Z])/g, '$1/$2');
  const isCritical = globs?.length ? globs.some((g) => globMatches(g, path)) : !isTestFile(path) && (DEFAULT_SECURITY_PATH_RE.test(camel) || DEFAULT_SECURITY_PATH_RE.test(camel.replace(/([A-Z])((?:OAuth|OAUTH)2?(?=[/._-]|$)|[A-Z][a-z])/g, '$1/$2').replace(/([A-Z])(OAUTH)(?=[/._-]|$)/g, '$1/$2')));
  if (!isCritical) return;
  const removedGuards = removed.filter((e) => GUARD_CHECK_RE.test(e.code));
  if (removedGuards.length && !added.some((e) => GUARD_CHECK_RE.test(e.code))) {
    pushError(findings, 'SECURITY_GUARD_REGRESSION', path, `Security-critical path removed ${removedGuards.length} guard/validation check(s) with 0 added.`, removedGuards.find((e) => e.line > 0)?.line);
  }
}

/** Rung 1 同步 Diff-Hunk 守卫：检测反绕过、空 catch、测试嗅探、安全校验退化、跳测永真与凭据泄露。 */
export function runDiffGuard(input: DiffGuardInput): DiffGuardReport {
  const started = performance.now();
  const findings: DiffGuardFinding[] = [];
  for (const file of parseUnifiedDiff(input.diffText)) {
    const testFile = isTestFile(file.path), added = stripDiffLines(file.added, file.path), removed = stripDiffLines(file.removed, file.path);
    checkEmptyCatch(file.path, added, findings);
    checkTypeSuppression(file.path, added, findings);
    checkSecurityGuardRegression(file.path, added, removed, input.securityCriticalGlobs, findings);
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
