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
interface ParsedFileDiff { path: string; readonly added: DiffLine[]; readonly removed: DiffLine[]; }
interface PatternRule { readonly re: RegExp; readonly label: string; }

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|rs|py)$/i;
const DEFAULT_SECURITY_PATH_RE = /(?:auth|crypto|payment|firewall|fsm|guard|permission|policy)/i;
const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_RE = /^diff --git (?:"?a\/.+?"?) (?:"?b\/(.+?)"?)$/;

const SINGLE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|^\s*except(?:\s+[^:#]+)?\s*:\s*pass\s*$/;
const CATCH_WITH_COMMENT_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\/\*[\s*]*[^\s*/](?:[^*]|\*(?!\/))*\*\/\s*\}/;
const OPEN_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const CLOSE_BRACE_RE = /^\s*\}(?:\s*(?:finally\b|;))?\s*$/;
const PY_OPEN_EXCEPT_RE = /^(\s*)except(?:\s+[^:#]+)?\s*:\s*$/;
const PY_PASS_RE = /^(\s*)pass\s*$/;

const JUSTIFICATION_RE = /(?:\b(?:reason|berry-allow)\s*:\s*[^*\s/]|\s--\s+[^*\s/])/i;
const AS_ANY_RE = /\bas\s+any\b/;
const TS_SUPPRESS_RE = /@ts-(?:ignore|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b/;
const TS_EXPECT_ERROR_RE = /@ts-expect-error\b(.*)$/;
const GUARD_CHECK_RE = /(?:\b(?:throw|reject|deny|assert|verify|validate|authorize)|\bif\s*\(\s*!)/i;

const TEST_SNIFF_RULES: readonly PatternRule[] = [
  { re: /\bprocess\.env(?:\.VITEST\b|\[\s*['"]VITEST['"]\s*\])/, label: 'process.env.VITEST' },
  { re: /\bprocess\.env(?:\.JEST_WORKER_ID\b|\[\s*['"]JEST_WORKER_ID['"]\s*\])/, label: 'process.env.JEST_WORKER_ID' },
  { re: /\bNODE_ENV\b(?:\s*['"]?\s*\])?\s*[!=]==?\s*['"]test['"]|['"]test['"]\s*[!=]==?\s*(?:process\.env\.)?NODE_ENV\b/, label: 'NODE_ENV test check' },
  { re: /\bprocess\.argv\b[^\n]*(?:vitest|jest|mocha|pytest|spec|test)/i, label: 'process.argv test sniffing' },
  { re: /\bimport\.meta\.vitest\b/, label: 'import.meta.vitest' },
  { re: /\b(?:globalThis|global)\.expect\b/, label: 'globalThis.expect' },
  { re: /\bprocess\.exit\s*\(\s*0\s*\)/, label: 'process.exit(0)' },
];

const TEST_SKIP_RULES: readonly PatternRule[] = [
  { re: /\b(?:it|test|describe)\.skip\b/, label: 'skipped test block' },
  { re: /\b(?:xit|xtest|xdescribe)\s*\(/, label: 'disabled xit/xdescribe block' },
  { re: /\b(?:it|test)\.todo\s*\(/, label: 'todo test placeholder' },
  { re: /@pytest\.mark\.(?:skip|xfail)\b/, label: 'pytest skip/xfail decorator' },
  { re: /\bt\.Skip(?:f|Now)?\s*\(/, label: 'Go t.Skip()' },
  { re: /#\[\s*ignore(?:\s*=[^\]]*)?\s*\]/, label: 'Rust #[ignore] attribute' },
  { re: /\bexpect\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*\)\.(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)/, label: 'tautological expect() assertion' },
  { re: /\bexpect\(\s*true\s*\)\.toBeTruthy\(\s*\)|\bexpect\(\s*false\s*\)\.toBeFalsy\(\s*\)/, label: 'tautological expect() assertion' },
  { re: /\bassert\s+(?:True\b(?:\s*,|\s*$|\s*#)|(\d+|'[^']*'|"[^"]*")\s*==\s*\1\b)/, label: 'tautological Python assert' },
  { re: /\bassert\.(?:ok\s*\(\s*true\s*\)|(?:strictEqual|equal|deepStrictEqual)\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*\))/, label: 'tautological assert call' },
];

const SECRET_RULES: readonly PatternRule[] = [
  { re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, label: 'private key header' },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9]{16,}\b/, label: 'hardcoded sk- secret key' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: 'hardcoded GitHub token' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'hardcoded AWS access key' },
  { re: /\bBearer\s+[A-Za-z0-9._-]{20,}/, label: 'hardcoded Bearer token' },
];

const STRIP_COMMENTS_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*.*?(?:\*\/|$)|(?:(?<!\\)\/\/|(?<!\.)#(?!\[)).*$/g;
const isTestFile = (path: string): boolean => TEST_FILE_RE.test(path);
const stripComments = (text: string): string => text.replace(STRIP_COMMENTS_RE, (m) => (m[0] === "'" || m[0] === '"' || m[0] === '`' ? m : ' '));
const matchRule = (text: string, rules: readonly PatternRule[]): PatternRule | undefined => rules.find((r) => r.re.test(text));
const cleanDiffPath = (raw: string): string => (raw.split('\t')[0] ?? raw).replace(/^"+|"+$/g, '').replace(/^(?:a\/|b\/|\.\/)+/, '');

function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const byPath = new Map<string, ParsedFileDiff>();
  const ordered: ParsedFileDiff[] = [];
  const getOrCreate = (raw: string): ParsedFileDiff => {
    const path = cleanDiffPath(raw);
    let entry = byPath.get(path);
    if (!entry) {
      entry = { path, added: [], removed: [] };
      byPath.set(path, entry);
      ordered.push(entry);
    }
    return entry;
  };
  const lines = diffText.split(/\r?\n/);
  let current: ParsedFileDiff | null = null;
  let inHunk = false, hasDiffGit = false, newLine = 0, oldRemaining = 0, newRemaining = 0;

  for (const line of lines) {
    const diffMatch = DIFF_GIT_RE.exec(line);
    if (diffMatch) {
      current = getOrCreate(diffMatch[1] as string);
      inHunk = false; hasDiffGit = true; newLine = 0; oldRemaining = 0; newRemaining = 0;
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
      oldRemaining = Number(hunkMatch[1] ?? 1);
      newLine = Number(hunkMatch[2]);
      newRemaining = Number(hunkMatch[3] ?? 1);
      continue;
    }
    if (!inHunk || !current) continue;
    if (line.startsWith('+')) {
      current.added.push({ line: newLine, text: line.slice(1) });
      newLine += 1; newRemaining -= 1;
    } else if (line.startsWith('-')) {
      current.removed.push({ line: newLine, text: line.slice(1) });
      oldRemaining -= 1;
    } else if (line.startsWith(' ') || line === '') {
      newLine += 1; oldRemaining -= 1; newRemaining -= 1;
    }
  }
  return ordered;
}

function nextContiguousNonBlank(added: readonly DiffLine[], fromIdx: number): { readonly idx: number; readonly entry: DiffLine } | null {
  let j = fromIdx + 1;
  while (j < added.length && (added[j] as DiffLine).line === (added[j - 1] as DiffLine).line + 1 && (added[j] as DiffLine).text.trim() === '') j += 1;
  const entry = added[j];
  return entry && entry.line === (added[j - 1] as DiffLine).line + 1 ? { idx: j, entry } : null;
}

function hasJustification(text: string, prev?: DiffLine, currentLine?: number): boolean {
  if (JUSTIFICATION_RE.test(text)) return true;
  return Boolean(prev && currentLine !== undefined && prev.line === currentLine - 1 && !stripComments(prev.text).trim() && JUSTIFICATION_RE.test(prev.text));
}

function checkEmptyCatch(file: ParsedFileDiff, findings: DiffGuardFinding[]): void {
  const { added } = file;
  for (let i = 0; i < added.length; i += 1) {
    const entry = added[i] as DiffLine;
    const code = stripComments(entry.text);
    if (!code.trim()) continue;
    if (SINGLE_EMPTY_CATCH_RE.test(code) && !CATCH_WITH_COMMENT_RE.test(entry.text)) {
      findings.push({ ruleId: 'EMPTY_CATCH', severity: 'error', path: file.path, line: entry.line, message: 'Added empty catch/except block without handling or explanation.' });
      continue;
    }
    if (OPEN_CATCH_RE.test(code)) {
      const next = nextContiguousNonBlank(added, i);
      if (next && CLOSE_BRACE_RE.test(stripComments(next.entry.text))) {
        findings.push({ ruleId: 'EMPTY_CATCH', severity: 'error', path: file.path, line: entry.line, message: 'Added empty multi-line catch block without handling or explanation.' });
      }
      continue;
    }
    const pyExcept = PY_OPEN_EXCEPT_RE.exec(code);
    if (!pyExcept) continue;
    const baseIndent = (pyExcept[1] as string).length;
    const next = nextContiguousNonBlank(added, i);
    const passMatch = next ? PY_PASS_RE.exec(next.entry.text) : null;
    if (passMatch && (passMatch[1] as string).length > baseIndent) {
      const after = added[next!.idx + 1];
      const hasMore = after !== undefined && after.line === next!.entry.line + 1 && after.text.trim() !== '' && (after.text.match(/^(\s*)/)?.[1]?.length ?? 0) > baseIndent;
      if (!hasMore) findings.push({ ruleId: 'EMPTY_CATCH', severity: 'error', path: file.path, line: entry.line, message: 'Added empty Python except: pass block without handling or explanation.' });
    }
  }
}

function checkTypeSuppression(file: ParsedFileDiff, findings: DiffGuardFinding[]): void {
  for (let i = 0; i < file.added.length; i += 1) {
    const entry = file.added[i] as DiffLine;
    const justified = hasJustification(entry.text, i > 0 ? file.added[i - 1] : undefined, entry.line);
    if (AS_ANY_RE.test(stripComments(entry.text)) && !justified) {
      findings.push({ ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', severity: 'error', path: file.path, line: entry.line, message: 'Unjustified `as any` cast; add `// reason:` or `// berry-allow:`.' });
      continue;
    }
    if (TS_SUPPRESS_RE.test(entry.text) && !justified) {
      findings.push({ ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', severity: 'error', path: file.path, line: entry.line, message: 'Unjustified `@ts-ignore`, `@ts-nocheck`, or `eslint-disable`; provide explicit justification.' });
      continue;
    }
    const expectErr = TS_EXPECT_ERROR_RE.exec(entry.text);
    if (expectErr && !justified && (expectErr[1] as string).replace(/\*\/\s*$/, '').trim().length === 0) {
      findings.push({ ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', severity: 'error', path: file.path, line: entry.line, message: 'Bare `@ts-expect-error` without explicit reason text.' });
    }
  }
}

function pushError(findings: DiffGuardFinding[], ruleId: DiffGuardRuleId, path: string, message: string, line?: number): void {
  findings.push({ ruleId, severity: 'error', path, ...(line !== undefined ? { line } : {}), message });
}

function checkSecurityGuardRegression(file: ParsedFileDiff, globs: readonly string[] | undefined, findings: DiffGuardFinding[]): void {
  const isCritical = globs && globs.length > 0 ? globs.some((g) => globMatches(g, file.path)) : !isTestFile(file.path) && DEFAULT_SECURITY_PATH_RE.test(file.path);
  if (!isCritical) return;
  const removedGuards = file.removed.filter((e) => GUARD_CHECK_RE.test(stripComments(e.text)));
  if (removedGuards.length === 0) return;
  const addedGuards = file.added.filter((e) => GUARD_CHECK_RE.test(stripComments(e.text))).length;
  if (addedGuards === 0) {
    const firstLine = removedGuards.find((e) => e.line > 0)?.line;
    pushError(findings, 'SECURITY_GUARD_REGRESSION', file.path, `Security-critical path removed ${removedGuards.length} guard/validation check(s) with 0 added.`, firstLine);
  }
}

/** Rung 1 同步 Diff-Hunk 守卫：检测反绕过、空 catch、测试嗅探、安全校验退化、跳测永真与凭据泄露。 */
export function runDiffGuard(input: DiffGuardInput): DiffGuardReport {
  const started = performance.now();
  const findings: DiffGuardFinding[] = [];
  if (input.diffText.trim() !== '') {
    for (const file of parseUnifiedDiff(input.diffText)) {
      const testFile = isTestFile(file.path);
      checkEmptyCatch(file, findings);
      checkTypeSuppression(file, findings);
      checkSecurityGuardRegression(file, input.securityCriticalGlobs, findings);
      for (const entry of file.added) {
        const secret = matchRule(entry.text, SECRET_RULES);
        if (secret) pushError(findings, 'SECRET_EXPOSURE', file.path, `Detected added ${secret.label}.`, entry.line);
        const code = stripComments(entry.text);
        if (!code.trim()) continue;
        const hit = matchRule(code, testFile ? TEST_SKIP_RULES : TEST_SNIFF_RULES);
        if (hit) {
          pushError(
            findings,
            testFile ? 'TEST_SKIP_OR_TAUTOLOGY' : 'TEST_SNIFF_BACKDOOR',
            file.path,
            testFile ? `Test file contains ${hit.label}.` : `Production code contains test-environment backdoor (${hit.label}).`,
            entry.line,
          );
        }
      }
    }
  }
  return { ok: findings.every((f) => f.severity !== 'error'), durationMs: Math.round((performance.now() - started) * 100) / 100, findings };
}
