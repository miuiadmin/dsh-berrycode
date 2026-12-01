/**
 * Permanent Wave-95 marker-parity gate (producibility judgement redesigned in
 * Wave 96).
 *
 * Wave 95 was a one-off audit that caught examples whose eval still asserted a
 * marker the demo no longer printed (e.g. #59 / #64).  This test turns that
 * audit into a fast, deterministic CI assertion:
 *
 *   For every eval that binds `DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-*.mjs')`,
 *   every positive output assertion in the eval must still be producible by the
 *   demo source.  "Producible" is deliberately strict - there is no fuzzy
 *   fallback, because a fuzzy rule lets any literal match almost anything and
 *   turns the gate into a false sense of security:
 *
 *     (a) EXACT - the literal occurs as a contiguous substring of the demo
 *         source, after unescaping the demo source's own escapes (comments are
 *         included: this is a source-level audit, not an execution audit); or
 *     (b) TEMPLATE - the literal is an in-order concatenation of the static
 *         chunks of ONE demo-source template, where every chunk of length 3 or
 *         more appears contiguously, and every interpolated gap is
 *         independently justified by an argument passed at a call site, a
 *         variable assignment whose string value supplies the gap, a numeric
 *         value, or a genuinely dynamic expression (member access, call,
 *         arithmetic, ...) whose value cannot be known from the source; or
 *     (c) CONCAT - same as (b) but for a single string concatenation
 *         expression (`'a' + x + 'b'`) in the demo source; or
 *     (d) ALLOWLIST - the literal is one of the small set of reviewed,
 *         engine-emitted dynamic markers listed below, each with a reason.
 *
 * Stage headers are NOT allowlisted.  The demo helper
 * `stage(n, title)` and its `[Stage ${n}] ${title}` print template are
 * recognised together: the composed `[Stage n] title` literal is checked
 * against the actual call-site arguments, so renaming the stage title is real
 * drift.  The same call-site composition covers other literal-argument print
 * helpers (e.g. `tierBanner(label)`); their composed output is treated as
 * contiguous-producible rather than being allowlisted.
 *
 * Only source files are read.  There is no subprocess, no git, no network and
 * no demo execution, so the whole gate runs in well under two seconds.
 *
 * If this test fails, the actionable interpretation is:
 *   - restore the demo's printed marker (preferred), or
 *   - update the eval to assert the marker the demo actually prints.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EVALS_DIR = join(REPO_ROOT, 'evals');
const EXAMPLES_DIR = join(REPO_ROOT, 'examples');

const MIN_LITERAL_LENGTH = 6;
const MIN_STATIC_CHUNK = 3;

const OUTPUT_EXPR =
  'out|stdout|stderr|err|res\\.stdout|res\\.stderr|result\\.stdout|result\\.stderr';

/**
 * Reviewed dynamic markers.  These strings are emitted by the engine or an
 * invoked CLI and are only echoed through a template gap, so no source-only
 * rule can see them.  Keep this list small: anything static belongs in the
 * demo source.
 *
 * Keys are whitespace-normalised literals (see `normalize`).
 */
const REVIEWED_DYNAMIC_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  ['R1_CREDENTIAL', 'engine credential-redaction code, emitted at runtime'],
  ['GUARD_BLOCKED', 'engine guard-blocked decision code, emitted at runtime'],
  ['CONTROL_PLANE_TAMPERED', 'engine control-plane-tampered code, emitted at runtime'],
  ['FIREWALL_BLOCKED', 'engine firewall-blocked decision code, emitted at runtime'],
  ['ZERO_TESTS_EXECUTED', 'engine zero-tests oracle code, emitted at runtime'],
  ['chainValid=true', 'engine event-chain validity flag rendered from a boolean'],
  ['| BerryCode check (git): PASS', 'CLI stdout echoed verbatim through a template gap'],
  ['检查 8 篇 / 告警 0 条', 'check-docs stdout echoed verbatim through a template gap'],
  ['arch-manifest@packages/shared/src/money.mjs:1 Layer shared forbids import "../../gateway/src/router.mjs"', 'engine architecture-manifest detail echoed verbatim through a template gap'],
  ['[L1 Reuse Catalog] | packages/shared/src/money.mjs: formatCents', 'engine reuse-catalog output echoed verbatim through a template gap'],
]);


// ---------------------------------------------------------------------------
// Small source scanners
// ---------------------------------------------------------------------------

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function unescapeLiteral(raw: string): string {
  return raw.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([nrt0\\'"`/]))/g,
    (_match, braced: string | undefined, u4: string | undefined, x2: string | undefined, simple: string | undefined) => {
      if (braced !== undefined) return String.fromCodePoint(Number.parseInt(braced, 16));
      if (u4 !== undefined) return String.fromCharCode(Number.parseInt(u4, 16));
      if (x2 !== undefined) return String.fromCharCode(Number.parseInt(x2, 16));
      switch (simple) {
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case '0':
          return '\0';
        default:
          return simple ?? '';
      }
    },
  );
}

interface QuotedValue {
  readonly value: string;
  readonly end: number;
  readonly quote: "'" | '"' | '`';
  readonly hasInterpolation: boolean;
}

interface TemplateValue {
  readonly start: number;
  readonly end: number;
  readonly chunks: readonly string[];
  readonly exprs: readonly string[];
}

function skipLineComment(src: string, start: number): number {
  let i = start + 2;
  while (i < src.length && src[i] !== '\n') i += 1;
  return i;
}

function skipBlockComment(src: string, start: number): number {
  let i = start + 2;
  while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
  return Math.min(src.length, i + 2);
}

function skipQuoted(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    if (c === '\n') return i;
    i += 1;
  }
  return i;
}

function skipExpression(src: string, start: number): number {
  let i = start;
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === '`') {
      i = scanTemplate(src, i).end;
      continue;
    }
    if (c === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === '}') {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return i;
}

function scanTemplate(src: string, start: number): TemplateValue {
  const chunks: string[] = [];
  const exprs: string[] = [];
  let chunk = '';
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      chunk += src.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === '`') {
      chunks.push(chunk);
      return { start, end: i + 1, chunks, exprs };
    }
    if (c === '$' && src[i + 1] === '{') {
      chunks.push(chunk);
      chunk = '';
      const end = skipExpression(src, i + 2);
      exprs.push(src.slice(i + 2, end - 1));
      i = end;
      continue;
    }
    chunk += c;
    i += 1;
  }
  chunks.push(chunk);
  return { start, end: i, chunks, exprs };
}

function readQuoted(src: string, start: number): QuotedValue | null {
  const quote = src[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  if (quote === '`') {
    const template = scanTemplate(src, start);
    return {
      value: template.chunks.join('\u0000'),
      end: template.end,
      quote,
      hasInterpolation: template.exprs.length > 0,
    };
  }
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === quote) {
      return { value: src.slice(start + 1, i), end: i + 1, quote, hasInterpolation: false };
    }
    if (c === '\n') return null;
    i += 1;
  }
  return null;
}

function extractTemplates(src: string): TemplateValue[] {
  const templates: TemplateValue[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === '`') {
      const template = scanTemplate(src, i);
      templates.push(template);
      i = template.end;
      continue;
    }
    i += 1;
  }
  return templates;
}

function collectStringValues(src: string): string[] {
  const values: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quoted = readQuoted(src, i);
      if (quoted !== null) {
        if (!quoted.hasInterpolation) values.push(unescapeLiteral(quoted.value));
        for (const chunk of quoted.quote === '`' ? scanTemplate(src, i).chunks : []) {
          values.push(unescapeLiteral(chunk));
        }
        i = quoted.end;
        continue;
      }
    }
    i += 1;
  }
  return values;
}

/**
 * Find the index just after the matching closing bracket, skipping strings,
 * templates and comments.  `open` and `close` must be a bracket pair.
 */
function findMatchingBracket(src: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === '`') {
      i = scanTemplate(src, i).end;
      continue;
    }
    if (c === open) {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === close) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return i;
}

function splitTopLevel(src: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === '`') {
      i = scanTemplate(src, i).end;
      continue;
    }
    if (c === '[' || c === '(' || c === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ']' || c === ')' || c === '}') {
      depth -= 1;
      i += 1;
      continue;
    }
    if (c === ',' && depth === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(src.slice(start));
  return parts;
}

// ---------------------------------------------------------------------------
// Extraction of eval expectations
// ---------------------------------------------------------------------------

type ExpectationKind = 'toContain' | 'includes' | 'marker-array' | 'toMatch';

interface Expectation {
  readonly literal: string;
  readonly kind: ExpectationKind;
  readonly line: number;
}

function lineAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src[i] === '\n') line += 1;
  }
  return line;
}

function looksLikeObviousPathOrFlag(literal: string): boolean {
  const trimmed = literal.trim();
  if (trimmed.startsWith('--')) return true;
  if (trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('/')) return true;
  if (trimmed.includes(' ')) return false;
  if (trimmed.includes(':') || trimmed.includes('=')) return false;
  // A bare path token (e.g. refs/berrycode/crash/) or bare filename (policy.ts).
  if (/^[\w.@+-]+(?:\/[\w.@+-]+)+\/?$/.test(trimmed)) return true;
  if (/^[\w.@+-]+\.(?:[cm]?[jt]s|json|md|txt|ya?ml)$/.test(trimmed)) return true;
  return false;
}

function looksLikeMarkerText(literal: string): boolean {
  if (/[:=]/.test(literal)) return true;
  if (/\d/.test(literal)) return true;
  // ALL_CAPS enum/token markers such as R1_CREDENTIAL or GUARD_BLOCKED.
  if (/[A-Z][A-Z0-9_]{3,}/.test(literal)) return true;
  return false;
}

function looksLikeMarkerRegexRun(literal: string): boolean {
  if (/[:=]/.test(literal)) return true;
  if (/\d/.test(literal)) return true;
  return literal.length >= 20;
}

interface ExtractOptions {
  readonly outputExpr: string;
}

function extractExpectations(evalText: string, options: ExtractOptions): Expectation[] {
  const out: Expectation[] = [];
  const seen = new Set<string>();
  const push = (literal: string, kind: ExpectationKind, index: number): void => {
    if (literal.length < MIN_LITERAL_LENGTH) return;
    if (/^[\d.,\s%+\-/()]+$/.test(literal)) return;
    if (looksLikeObviousPathOrFlag(literal)) return;
    const key = `${kind}\u0000${literal}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ literal, kind, line: lineAt(evalText, index) });
  };

  const expr = options.outputExpr;

  // expect(out).toContain('literal')  /  expect(res.stdout).toContain(`literal`)
  {
    const re = new RegExp(
      `expect\\(\\s*(?:${expr})\\s*\\)\\s*(\\.not\\s*)?\\.toContain\\(\\s*`,
      'g',
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(evalText)) !== null) {
      if (match[1] !== undefined) continue;
      const quoted = readQuoted(evalText, re.lastIndex);
      if (quoted === null || quoted.hasInterpolation) continue;
      push(unescapeLiteral(quoted.value), 'toContain', re.lastIndex);
    }
  }

  // expect(out.includes('literal')).toBe(true)  (also toBeTruthy)
  {
    const re = new RegExp(
      `expect\\(\\s*(?:${expr})\\s*\\.\\s*includes\\(\\s*`,
      'g',
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(evalText)) !== null) {
      const quoted = readQuoted(evalText, re.lastIndex);
      if (quoted === null || quoted.hasInterpolation) continue;
      const after = evalText.slice(quoted.end, quoted.end + 400);
      const negative = /^\s*\)\s*\)\s*\.\s*not\b/.test(after) || /\.toBe\(\s*false\s*\)/.test(after);
      if (negative) continue;
      const positive = /\.toBe\(\s*true\s*\)/.test(after) || /\.toBeTruthy\(\)/.test(after);
      if (!positive) continue;
      push(unescapeLiteral(quoted.value), 'includes', re.lastIndex);
    }
  }

  // for (const marker of [ '...', '...' ]) { ... expect(out).toContain(marker); }
  {
    const re = /for\s*\(\s*const\s+([A-Za-z_$][\w$]*)\s+of\s+\[/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(evalText)) !== null) {
      const name = match[1];
      if (name === undefined) continue;
      const arrayOpen = evalText.indexOf('[', match.index);
      if (arrayOpen < 0) continue;
      const arrayEnd = findMatchingBracket(evalText, arrayOpen, '[', ']');
      if (arrayEnd <= arrayOpen) continue;
      const afterArray = evalText.slice(arrayEnd, arrayEnd + 120);
      if (!/^\s*\)\s*\{/.test(afterArray)) continue;
      const bodyOpen = arrayEnd + afterArray.indexOf('{');
      const bodyEnd = findMatchingBracket(evalText, bodyOpen, '{', '}');
      const body = evalText.slice(bodyOpen, bodyEnd);
      const expectRe = new RegExp(
        `expect\\(\\s*(?:${expr})\\s*\\)\\s*\\.toContain\\(\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\)`,
      );
      if (!expectRe.test(body)) continue;
      const arraySource = evalText.slice(arrayOpen + 1, arrayEnd - 1);
      let elementOffset = arrayOpen + 1;
      for (const raw of splitTopLevel(arraySource)) {
        const element = raw.trim();
        if (element === '') continue;
        const found = evalText.indexOf(element, elementOffset);
        const elementIndex = found >= 0 ? found : elementOffset;
        elementOffset = elementIndex + element.length;
        const quoted = readQuoted(element, 0);
        if (quoted === null || quoted.hasInterpolation) continue;
        push(unescapeLiteral(quoted.value), 'marker-array', elementIndex);
      }
    }
  }

  // expect(out).toMatch(/regex literal/) -> check the longest static run.
  {
    const re = new RegExp(
      `expect\\(\\s*(?:${expr})\\s*\\)\\s*(\\.not\\s*)?\\.toMatch\\(\\s*\\/`,
      'g',
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(evalText)) !== null) {
      if (match[1] !== undefined) continue;
      const start = re.lastIndex;
      const literal = readRegexLiteral(evalText, start);
      if (literal === null) continue;
      const runs = regexLiteralRuns(literal.pattern)
        .filter((run) => run.length >= MIN_LITERAL_LENGTH && looksLikeMarkerRegexRun(run))
        .sort((a, b) => b.length - a.length);
      const longest = runs[0];
      if (longest !== undefined) push(longest, 'toMatch', match.index);
    }
  }

  return out;
}

interface RegexLiteral {
  readonly pattern: string;
  readonly end: number;
}

function readRegexLiteral(src: string, start: number): RegexLiteral | null {
  let i = start;
  let inClass = false;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '[') {
      inClass = true;
      i += 1;
      continue;
    }
    if (c === ']') {
      inClass = false;
      i += 1;
      continue;
    }
    if (c === '/' && !inClass) {
      return { pattern: src.slice(start, i), end: i + 1 };
    }
    if (c === '\n') return null;
    i += 1;
  }
  return null;
}

function regexLiteralRuns(pattern: string): string[] {
  const runs: string[] = [];
  let current = '';
  let inClass = false;
  const flush = (): void => {
    const normalized = normalize(unescapeLiteral(current));
    if (normalized !== '') runs.push(normalized);
    current = '';
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) break;
      if (next === 'd' || next === 'D' || next === 'w' || next === 'W' || next === 's' || next === 'S' || next === 'b' || next === 'B') {
        flush();
        i += 1;
        continue;
      }
      if (next === 'x') {
        flush();
        i += 3;
        continue;
      }
      if (next === 'u') {
        flush();
        i += 5;
        continue;
      }
      if (/[0-9]/.test(next)) {
        flush();
        i += 1;
        continue;
      }
      if (!inClass) current += next;
      i += 1;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      flush();
      inClass = true;
      continue;
    }
    if (c === '^' || c === '$' || c === '.' || c === '*' || c === '+' || c === '?' || c === '(' || c === ')' || c === '{' || c === '}' || c === '|') {
      flush();
      continue;
    }
    current += c;
  }
  flush();
  return runs;
}

// ---------------------------------------------------------------------------
// Demo source model
// ---------------------------------------------------------------------------

interface TemplateInfo {
  readonly start: number;
  readonly end: number;
  /** Whitespace-normalised, unescaped static chunks. */
  readonly chunks: readonly string[];
  /** Raw `${...}` expression text, index-aligned with the gaps between chunks. */
  readonly exprs: readonly string[];
}

interface ConcatOperand {
  readonly kind: 'text' | 'expr';
  readonly text: string;
}

interface ConcatExpr {
  readonly parts: readonly ConcatOperand[];
}

interface StagePattern {
  readonly num: string;
  readonly chunks: readonly string[];
  readonly exprs: readonly string[];
}

interface AnalysisSource {
  /** Whitespace-normalised demo source, raw and with its own escapes unescaped. */
  readonly normTexts: readonly string[];
  /** Whitespace-normalised, unescaped string values that appear in the demo. */
  readonly stringValues: ReadonlySet<string>;
  readonly templates: readonly TemplateInfo[];
  readonly concats: readonly ConcatExpr[];
  /** `[Stage N] TITLE` strings composed from the demo's stage helper call sites. */
  readonly composedMarkers: ReadonlySet<string>;
  /** `[Stage N] TITLE` templates whose interpolations are supplied at runtime. */
  readonly stagePatterns: readonly StagePattern[];
  /** String values passed for a function parameter at a call site. */
  readonly paramValues: ReadonlyMap<string, ReadonlySet<string>>;
  /** String values assigned directly to a variable. */
  readonly assignmentValues: ReadonlyMap<string, ReadonlySet<string>>;
}

function addValue(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (set === undefined) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function literalArgumentValue(raw: string): string | null {
  const text = raw.trim();
  if (text === '') return null;
  const quoted = readQuoted(text, 0);
  if (quoted !== null) {
    if (quoted.hasInterpolation || quoted.end !== text.length) return null;
    return normalize(unescapeLiteral(quoted.value));
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return normalize(text);
  return null;
}

interface FunctionBinding {
  readonly name: string;
  readonly params: readonly string[];
  readonly declStart: number;
  readonly declEnd: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

function parseParams(rawParams: string): string[] {
  if (rawParams.trim() === '') return [];
  return rawParams
    .split(',')
    .map((param) => param.trim().replace(/^\.\.\./, '').split(/[=:]/)[0]?.trim() ?? '')
    .filter((param) => param !== '');
}

/** End (exclusive) of a block or expression body that starts at `start`. */
function scanBodyEnd(src: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === '`') {
      i = scanTemplate(src, i).end;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && (c === ';' || c === ',')) return i;
    i += 1;
  }
  return i;
}

function collectFunctionBindings(src: string): FunctionBinding[] {
  const bindings: FunctionBinding[] = [];
  const push = (name: string, rawParams: string, declStart: number, afterArrow: number): void => {
    let bodyStart = skipWhitespaceAndComments(src, afterArrow);
    let bodyEnd: number;
    if (src[bodyStart] === '{') {
      bodyEnd = findMatchingBracket(src, bodyStart, '{', '}') - 1;
      bodyStart += 1;
    } else {
      bodyEnd = scanBodyEnd(src, bodyStart);
    }
    bindings.push({
      name,
      params: parseParams(rawParams),
      declStart,
      declEnd: afterArrow,
      bodyStart,
      bodyEnd: Math.max(bodyStart, bodyEnd),
    });
  };

  {
    const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(src)) !== null) {
      const name = match[1];
      if (name === undefined) continue;
      push(name, match[2] ?? match[3] ?? '', match.index, re.lastIndex);
    }
  }
  {
    const re = /(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(src)) !== null) {
      const name = match[1];
      if (name === undefined) continue;
      push(name, match[2] ?? '', match.index, src.indexOf('{', re.lastIndex - 1));
    }
  }
  return bindings;
}

function collectParamValues(src: string, bindings: readonly FunctionBinding[]): Map<string, Set<string>> {
  const values = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const callRe = new RegExp(`\\b${binding.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
    let match: RegExpExecArray | null;
    while ((match = callRe.exec(src)) !== null) {
      if (match.index >= binding.declStart && match.index <= binding.declEnd) continue;
      const open = src.indexOf('(', match.index);
      if (open < 0) continue;
      const close = findMatchingBracket(src, open, '(', ')');
      if (close <= open) continue;
      const args = splitTopLevel(src.slice(open + 1, close - 1));
      for (let index = 0; index < args.length; index += 1) {
        const param = binding.params[index];
        if (param === undefined) continue;
        const value = literalArgumentValue(args[index] ?? '');
        if (value !== null) addValue(values, param, value);
      }
    }
  }
  return values;
}

function collectAssignmentValues(src: string): Map<string, Set<string>> {
  const values = new Map<string, Set<string>>();
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    const name = match[1];
    if (name === undefined) continue;
    const value = literalArgumentValue(src.slice(re.lastIndex, re.lastIndex + 400).split(/[;\n,]/)[0] ?? '');
    if (value !== null) addValue(values, name, value);
  }
  return values;
}

function isStageHeaderTemplate(template: TemplateInfo): boolean {
  const first = template.chunks[0];
  const second = template.chunks[1];
  if (first === undefined || second === undefined) return false;
  return first.includes('[Stage ') && second.startsWith(']');
}

/**
 * Resolve a call-site argument to its literal string value.  Accepts plain
 * strings/numbers, single-use constants, and template literals whose
 * interpolations are themselves resolvable (e.g. `${FUZZ_CASES}` where
 * `const FUZZ_CASES = 200`).
 */
function resolveComposableArgument(
  raw: string,
  assignments: ReadonlyMap<string, ReadonlySet<string>>,
): string | null {
  const text = raw.trim();
  if (text === '') return null;
  const direct = literalArgumentValue(text);
  if (direct !== null) return direct;
  if (IDENTIFIER.test(text)) {
    const values = assignments.get(text);
    if (values === undefined || values.size !== 1) return null;
    return [...values][0] ?? null;
  }
  if (text.startsWith('`')) {
    const template = scanTemplate(text, 0);
    if (template.end !== text.length) return null;
    let composed = normalize(unescapeLiteral(template.chunks[0] ?? ''));
    for (let index = 0; index < template.exprs.length; index += 1) {
      const value = resolveComposableArgument(template.exprs[index] ?? '', assignments);
      if (value === null) return null;
      composed += value + normalize(unescapeLiteral(template.chunks[index + 1] ?? ''));
    }
    return normalize(composed);
  }
  return null;
}

/**
 * Compose the concrete output of demo print helpers (e.g.
 * `stage = (num, title) => console.log(`[Stage ${num}] ${title}`)` and
 * `tierBanner = (label) => console.log(`[${label}]`)`) from their call sites.
 * A composed marker is treated as contiguous-producible; because the argument
 * values are read from the call site, renaming the stage title is real drift.
 */
function composePrintHelperMarkers(
  src: string,
  bindings: readonly FunctionBinding[],
  assignments: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const markers = new Set<string>();
  // Domain demos import `stage` from `examples/lib/domain-harness.mjs` instead of
  // defining it locally. The print template is owned by the shared harness, so
  // compose it from the same call sites here (the helper's own source lives in
  // the lib, not in the demo file).
  if (/from\s+'\.\/lib\/[a-z0-9-]+\.mjs'/.test(src) && /\bstage\s*,/.test(src)) {
    const stageCall = /\bstage\(\s*(\d+)\s*,\s*(['"`])([\s\S]*?)\2\s*\)/g;
    let stageMatch: RegExpExecArray | null;
    while ((stageMatch = stageCall.exec(src)) !== null) {
      const num = stageMatch[1];
      const title = stageMatch[3];
      if (num === undefined || title === undefined) continue;
      markers.add(normalize(`[Stage ${num}] ${unescapeLiteral(title)}`));
    }
  }
  for (const binding of bindings) {
    if (binding.params.length === 0 || binding.bodyEnd <= binding.bodyStart) continue;
    const body = src.slice(binding.bodyStart, binding.bodyEnd);
    const template = extractTemplates(body).find(
      (candidate) =>
        candidate.exprs.length > 0 &&
        candidate.exprs.every((exprText) => {
          const name = exprText.trim();
          return IDENTIFIER.test(name) && binding.params.includes(name);
        }),
    );
    if (template === undefined) continue;
    const callRe = new RegExp(`\\b${binding.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
    let call: RegExpExecArray | null;
    while ((call = callRe.exec(src)) !== null) {
      if (call.index >= binding.declStart && call.index <= binding.bodyEnd) continue;
      const open = src.indexOf('(', call.index);
      if (open < 0) continue;
      const close = findMatchingBracket(src, open, '(', ')');
      if (close <= open) continue;
      const args = splitTopLevel(src.slice(open + 1, close - 1));
      const values = new Map<string, string>();
      let resolved = true;
      for (const exprText of template.exprs) {
        const name = exprText.trim();
        const paramIndex = binding.params.indexOf(name);
        const value = paramIndex < 0 ? null : resolveComposableArgument(args[paramIndex] ?? '', assignments);
        if (value === null) {
          resolved = false;
          break;
        }
        values.set(name, value);
      }
      if (!resolved) continue;
      let composed = normalize(unescapeLiteral(template.chunks[0] ?? ''));
      for (let index = 0; index < template.exprs.length; index += 1) {
        const name = template.exprs[index]?.trim() ?? '';
        composed += (values.get(name) ?? '') + normalize(unescapeLiteral(template.chunks[index + 1] ?? ''));
      }
      markers.add(normalize(composed));
    }
  }
  return markers;
}

/**
 * Parse `'a' + x + 'b'` style concatenation chains that start with a string
 * literal.  Deliberately conservative: a chain must begin with static text and
 * contain at least one `+`.
 */
function collectConcats(src: string): ConcatExpr[] {
  const concats: ConcatExpr[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const first = readQuoted(src, i);
      if (first === null) {
        i += 1;
        continue;
      }
      const parts: ConcatOperand[] = [];
      if (first.hasInterpolation) {
        parts.push({ kind: 'expr', text: src.slice(i, first.end) });
      } else {
        parts.push({ kind: 'text', text: normalize(unescapeLiteral(first.value)) });
      }
      let cursor = first.end;
      let chained = false;
      while (true) {
        const before = cursor;
        cursor = skipWhitespaceAndComments(src, cursor);
        if (src[cursor] !== '+') {
          cursor = before;
          break;
        }
        chained = true;
        cursor = skipWhitespaceAndComments(src, cursor + 1);
        const end = scanConcatOperandEnd(src, cursor);
        const operand = src.slice(cursor, end).trim();
        if (operand === '') break;
        const quoted = readQuoted(operand, 0);
        if (quoted !== null && quoted.end === operand.length && !quoted.hasInterpolation) {
          parts.push({ kind: 'text', text: normalize(unescapeLiteral(quoted.value)) });
        } else {
          parts.push({ kind: 'expr', text: operand });
        }
        cursor = end;
      }
      if (chained && parts.length >= 2 && parts.some((part) => part.kind === 'text')) {
        concats.push({ parts });
      }
      i = Math.max(cursor, first.end);
      continue;
    }
    i += 1;
  }
  return concats;
}

function skipWhitespaceAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === undefined) break;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    break;
  }
  return i;
}

function scanConcatOperandEnd(src: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(src, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === '`') {
      i = scanTemplate(src, i).end;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0) {
      if (c === '+' || c === ',' || c === ';' || c === '?' || c === ':' || c === '=') return i;
      if (c === '&' && next === '&') return i;
      if (c === '|' && next === '|') return i;
      if (c === '?' && next === '?') return i;
    }
    i += 1;
  }
  return i;
}

function concatToTemplate(concat: ConcatExpr): TemplateInfo {
  const chunks: string[] = [''];
  const exprs: string[] = [];
  for (const part of concat.parts) {
    if (part.kind === 'text') {
      chunks[chunks.length - 1] = (chunks[chunks.length - 1] ?? '') + part.text;
    } else {
      exprs.push(part.text);
      chunks.push('');
    }
  }
  return { start: 0, end: 0, chunks, exprs };
}

function collectStagePatterns(src: string): StagePattern[] {
  const patterns: StagePattern[] = [];
  const re = /\bstage\(\s*(\d+)\s*,\s*`/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    const num = match[1];
    if (num === undefined) continue;
    const open = src.indexOf('`', match.index);
    if (open < 0) continue;
    const template = scanTemplate(src, open);
    if (template.end <= open) continue;
    const chunks = template.chunks.map((chunk) => normalize(unescapeLiteral(chunk)));
    if (chunks.length === 0) continue;
    patterns.push({ num, chunks, exprs: template.exprs.map((exprText) => exprText.trim()) });
  }
  return patterns;
}

function makeAnalysisSource(src: string): AnalysisSource {
  const templates = extractTemplates(src).map((template) => ({
    start: template.start,
    end: template.end,
    chunks: template.chunks.map((chunk) => normalize(unescapeLiteral(chunk))),
    exprs: template.exprs.map((exprText) => exprText.trim()),
  }));
  const bindings = collectFunctionBindings(src);
  const assignmentValues = collectAssignmentValues(src);
  return {
    normTexts: [normalize(src), normalize(unescapeLiteral(src))],
    stringValues: new Set(collectStringValues(src).map((value) => normalize(value))),
    templates,
    concats: collectConcats(src),
    composedMarkers: composePrintHelperMarkers(src, bindings, assignmentValues),
    stagePatterns: collectStagePatterns(src),
    paramValues: collectParamValues(src, bindings),
    assignmentValues,
  };
}

// ---------------------------------------------------------------------------
// "Can this demo source still produce this literal?"
// ---------------------------------------------------------------------------

/**
 * Align a literal against one template.  Every non-empty static chunk must
 * appear contiguously and in order (the first and last may be clipped because
 * the eval assertion may be a prefix/suffix fragment).  Returns the text
 * captured by each `${...}` gap, or null when the chunks do not line up.
 */
function alignTemplate(
  chunks: readonly string[],
  exprs: readonly string[],
  literal: string,
  isGapAcceptable?: (gap: string, exprIndex: number) => boolean,
): string[] | null {
  const nonEmpty: number[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (chunk !== undefined && chunk.length > 0) nonEmpty.push(index);
  }
  if (nonEmpty.length === 0) return null;
  const lastChunkIndex = nonEmpty[nonEmpty.length - 1] ?? 0;

  interface Candidate {
    readonly at: number;
    readonly matched: number;
  }

  const place = (positionInList: number, litPos: number, gaps: string[], isFirst: boolean, anchor: number): string[] | null => {
    if (positionInList >= nonEmpty.length) {
      if (anchor < MIN_STATIC_CHUNK) return null;
      if (litPos > literal.length) return null;
      const remainder = literal.slice(litPos);
      if (lastChunkIndex < exprs.length) {
        if (isGapAcceptable !== undefined && !isGapAcceptable(remainder, lastChunkIndex)) return null;
        const nextGaps = [...gaps];
        nextGaps[lastChunkIndex] = remainder;
        return nextGaps;
      }
      return remainder === '' ? gaps : null;
    }
    const chunkIndex = nonEmpty[positionInList];
    if (chunkIndex === undefined) return null;
    const chunk = chunks[chunkIndex] ?? '';

    const advance: Candidate[] = [];
    const terminal: Candidate[] = [];
    const addFull = (at: number, matched: number): void => {
      if (matched <= 0) return;
      advance.push({ at, matched });
      terminal.push({ at, matched });
    };
    const addTerminalPrefix = (at: number, matched: number): void => {
      if (matched <= 0) return;
      terminal.push({ at, matched });
    };

    if (isFirst) {
      // The literal may begin inside this static chunk (a suffix fragment).
      if (literal.startsWith(chunk)) addFull(0, chunk.length);
      for (let startIndex = 1; startIndex < chunk.length; startIndex += 1) {
        const suffix = chunk.slice(startIndex);
        if (suffix.length >= MIN_STATIC_CHUNK && literal.startsWith(suffix)) {
          addFull(0, suffix.length);
          break;
        }
      }
      // ... or it may begin with a leading dynamic gap before a full chunk.
      if (chunkIndex > 0) {
        let at = literal.indexOf(chunk, 0);
        while (at !== -1) {
          addFull(at, chunk.length);
          at = literal.indexOf(chunk, at + 1);
        }
      }
    } else {
      let at = literal.indexOf(chunk, litPos);
      while (at !== -1) {
        addFull(at, chunk.length);
        at = literal.indexOf(chunk, at + 1);
      }
    }

    // A prefix fragment may also end inside any static chunk.  When text is
    // skipped before `at`, it must belong to an interpolation gap, so the very
    // first chunk of a template cannot be reached this way.
    for (let at = litPos; at < literal.length; at += 1) {
      if (chunkIndex === 0 && at !== litPos) continue;
      const tail = literal.slice(at);
      if (tail.length < MIN_STATIC_CHUNK || tail.length >= chunk.length) continue;
      if (chunk.startsWith(tail)) addTerminalPrefix(at, tail.length);
    }

    const applyGap = (nextGaps: string[], at: number): boolean => {
      if (chunkIndex > 0) {
        const gapIndex = chunkIndex - 1;
        if (gapIndex >= 0 && gapIndex < exprs.length) {
          const gap = literal.slice(litPos, at);
          if (isGapAcceptable !== undefined && !isGapAcceptable(gap, gapIndex)) return false;
          nextGaps[gapIndex] = gap;
        }
      }
      return true;
    };

    for (const candidate of advance) {
      const nextGaps = [...gaps];
      if (!applyGap(nextGaps, candidate.at)) continue;
      const next = place(positionInList + 1, candidate.at + candidate.matched, nextGaps, false, Math.max(anchor, candidate.matched));
      if (next !== null) return next;
    }

    for (const candidate of terminal) {
      if (Math.max(anchor, candidate.matched) < MIN_STATIC_CHUNK) continue;
      const nextGaps = [...gaps];
      if (!applyGap(nextGaps, candidate.at)) continue;
      const remainder = literal.slice(candidate.at + candidate.matched);
      if (chunkIndex < exprs.length) {
        if (isGapAcceptable !== undefined && !isGapAcceptable(remainder, chunkIndex)) continue;
        nextGaps[chunkIndex] = remainder;
      } else if (remainder !== '') {
        continue;
      }
      return nextGaps;
    }
    return null;
  };

  for (let startList = 0; startList < nonEmpty.length; startList += 1) {
    const result = place(startList, 0, exprs.map(() => ''), true, 0);
    if (result !== null) return result;
  }
  return null;
}

/**
 * A gap is justified only when the demo can actually supply it:
 *   - empty;
 *   - numeric/punctuation-only (counts, percentages, byte sizes, ...);
 *   - an exact string value that appears in the demo (call-site argument or
 *     variable assignment);
 *   - the template expression is a bound parameter / literal-assigned variable
 *     and the gap matches one of its call-site / assignment values;
 *   - the template expression is genuinely dynamic (member access, call,
 *     arithmetic, ...): its value cannot be recovered from source alone.
 */
function gapJustified(gap: string, expr: string, source: AnalysisSource): boolean {
  if (gap === '') return true;
  if (/^[\s\d.,%+\-/()]+$/.test(gap)) return true;
  if (source.stringValues.has(gap)) return true;
  const text = expr.trim();
  const quoted = readQuoted(text, 0);
  if (quoted !== null && quoted.end === text.length && !quoted.hasInterpolation) {
    return normalize(unescapeLiteral(quoted.value)) === gap;
  }
  if (IDENTIFIER.test(text)) {
    const paramValues = source.paramValues.get(text);
    const assignmentValues = source.assignmentValues.get(text);
    if (paramValues !== undefined || assignmentValues !== undefined) {
      return (paramValues?.has(gap) ?? false) || (assignmentValues?.has(gap) ?? false);
    }
    // A computed local/global (e.g. `const rel = join(dir, name)`) is dynamic.
    return true;
  }
  return true;
}

interface TemplateAttempt {
  readonly aligned: boolean;
  readonly gapFailure: string | null;
}

function attemptTemplate(
  template: TemplateInfo,
  literal: string,
  source: AnalysisSource,
): TemplateAttempt {
  if (isStageHeaderTemplate(template)) {
    // Stage headers are judged by call-site composition, never by gap fuzz.
    return { aligned: false, gapFailure: null };
  }
  const justified = alignTemplate(
    template.chunks,
    template.exprs,
    literal,
    (gap, exprIndex) => gapJustified(gap, template.exprs[exprIndex] ?? '', source),
  );
  if (justified !== null) return { aligned: true, gapFailure: null };
  const raw = alignTemplate(template.chunks, template.exprs, literal);
  if (raw === null) return { aligned: false, gapFailure: null };
  for (let index = 0; index < raw.length; index += 1) {
    const gap = raw[index] ?? '';
    const expr = template.exprs[index] ?? '';
    if (!gapJustified(gap, expr, source)) {
      return {
        aligned: true,
        gapFailure: `gap ${JSON.stringify(gap)} from \${${expr}} is not supplied by any call-site argument or assignment`,
      };
    }
  }
  return { aligned: false, gapFailure: null };
}

function exactInSource(source: AnalysisSource, literal: string): boolean {
  return source.normTexts.some((text) => text.includes(literal));
}

function stageComposed(source: AnalysisSource, literal: string): boolean {
  for (const marker of source.composedMarkers) {
    if (marker.includes(literal)) return true;
  }
  const header = /^\[Stage (\d+)\] /.exec(literal);
  if (header === null) return false;
  for (const pattern of source.stagePatterns) {
    if (pattern.num !== header[1]) continue;
    const chunks = [...pattern.chunks];
    chunks[0] = `[Stage ${pattern.num}] ${chunks[0] ?? ''}`;
    if (
      alignTemplate(chunks, pattern.exprs, literal, (gap, exprIndex) =>
        gapJustified(gap, pattern.exprs[exprIndex] ?? '', source),
      ) !== null
    ) {
      return true;
    }
  }
  return false;
}

interface ProduceVerdict {
  readonly producible: boolean;
  readonly rule: 'exact' | 'stage-composition' | 'template' | 'concat' | 'allowlist' | 'none';
  readonly failures: readonly string[];
}

function judgeProducible(pair: Pair, literal: string): ProduceVerdict {
  const source = pair.demo;
  const failures: string[] = [];

  if (exactInSource(source, literal)) return { producible: true, rule: 'exact', failures };

  if (stageComposed(source, literal)) return { producible: true, rule: 'stage-composition', failures };
  failures.push('stage-composition: no stage(N, TITLE) call site composes this marker');

  const templateFailures = new Set<string>();
  let sawAlignedTemplate = false;
  for (const template of source.templates) {
    const attempt = attemptTemplate(template, literal, source);
    if (attempt.aligned && attempt.gapFailure === null) {
      return { producible: true, rule: 'template', failures };
    }
    if (attempt.aligned && attempt.gapFailure !== null) {
      sawAlignedTemplate = true;
      if (templateFailures.size < 3) templateFailures.add(attempt.gapFailure);
    }
  }
  if (sawAlignedTemplate) {
    for (const failure of templateFailures) failures.push(`template: ${failure}`);
  } else {
    failures.push('template: no demo template whose chunks of length >= 3 appear contiguously in order');
  }

  let sawConcat = false;
  for (const concat of source.concats) {
    const attempt = attemptTemplate(concatToTemplate(concat), literal, source);
    if (attempt.aligned && attempt.gapFailure === null) {
      return { producible: true, rule: 'concat', failures };
    }
    if (attempt.aligned && attempt.gapFailure !== null) {
      sawConcat = true;
      if (!failures.some((failure) => failure.startsWith('concat: gap'))) {
        failures.push(`concat: ${attempt.gapFailure}`);
      }
    }
  }
  if (!sawConcat) failures.push('concat: no demo string-concatenation expression with contiguous static parts');

  const allowReason = REVIEWED_DYNAMIC_ALLOWLIST.get(literal);
  if (allowReason !== undefined) return { producible: true, rule: 'allowlist', failures };
  failures.push('allowlist: literal is not a reviewed dynamic marker');

  return { producible: false, rule: 'none', failures };
}

// ---------------------------------------------------------------------------
// Pair enumeration
// ---------------------------------------------------------------------------

interface Pair {
  readonly evalFile: string;
  readonly demoRel: string;
  readonly evalText: string;
  readonly demo: AnalysisSource;
}

interface Drift {
  readonly evalFile: string;
  readonly demoRel: string;
  readonly literal: string;
  readonly kind: ExpectationKind;
  readonly line: number;
  readonly failures: readonly string[];
}

interface PairCollection {
  readonly pairs: readonly Pair[];
  readonly missingDemos: readonly string[];
}

function collectPairs(): PairCollection {
  const pairs: Pair[] = [];
  const missingDemos: string[] = [];
  const evalFiles = readdirSync(EVALS_DIR)
    .filter((file) => file.endsWith('.test.ts'))
    .sort();
  for (const evalFile of evalFiles) {
    const evalText = readFileSync(join(EVALS_DIR, evalFile), 'utf8');
    const match = /DEMO_SCRIPT\s*=\s*resolve\(REPO_ROOT,\s*'([^']+)'\)/.exec(evalText);
    if (match === null) continue;
    const demoRel = match[1];
    if (demoRel === undefined) continue;
    // Ignore documentation/glob mentions such as `examples/run-*.mjs`.
    if (/[*?]/.test(demoRel)) continue;
    const demoPath = join(REPO_ROOT, demoRel);
    if (!existsSync(demoPath)) {
      missingDemos.push(`${evalFile} -> ${demoRel}`);
      continue;
    }
    const demoText = readFileSync(demoPath, 'utf8');
    // A demo that delegates its output to a shared harness still "produces" every
    // marker the harness prints.  Fold only the explicitly imported local harness
    // into the analysis source (the domain harness is already handled through its
    // exported `stage` helper) so eval assertions against shared output stay
    // checkable instead of being reported as unproducible drift.
    const scaleHarness = /from\s+'\.\/lib\/scale-ladder\.mjs'/.test(demoText)
      ? readFileSync(join(dirname(demoPath), 'lib', 'scale-ladder.mjs'), 'utf8')
      : '';
    pairs.push({
      evalFile,
      demoRel,
      evalText,
      demo: makeAnalysisSource(scaleHarness === '' ? demoText : `${demoText}\n${scaleHarness}`),
    });
  }
  return { pairs, missingDemos };
}

// ---------------------------------------------------------------------------
// Summary <-> eval wrapper graph
// ---------------------------------------------------------------------------

/** True when the demo has a `console.*` call whose argument text contains a `Summary :` line. */
function printsSummaryLine(demoText: string): boolean {
  const re = /console\s*\.\s*(?:log|error|warn|info|debug)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(demoText)) !== null) {
    const callOpen = demoText.indexOf('(', match.index);
    if (callOpen < 0) continue;
    const callEnd = findMatchingBracket(demoText, callOpen, '(', ')');
    const callText = demoText.slice(callOpen, callEnd);
    for (const value of collectStringValues(callText)) {
      if (/Summary\s+:/.test(value)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

interface Analysis {
  readonly pairs: readonly Pair[];
  readonly missingDemos: readonly string[];
  readonly expectations: ReadonlyMap<string, readonly Expectation[]>; // eval file -> expectations
  readonly drifts: readonly Drift[];
}

let cachedAnalysis: Analysis | undefined;

function analyze(): Analysis {
  if (cachedAnalysis !== undefined) return cachedAnalysis;
  const { pairs, missingDemos } = collectPairs();
  const expectations = new Map<string, Expectation[]>();
  const drifts: Drift[] = [];
  for (const pair of pairs) {
    const extracted = extractExpectations(pair.evalText, { outputExpr: OUTPUT_EXPR });
    expectations.set(pair.evalFile, extracted);
    for (const expectation of extracted) {
      const literal = normalize(expectation.literal);
      const verdict = judgeProducible(pair, literal);
      if (verdict.producible) continue;
      const markerLike =
        expectation.kind === 'toMatch'
          ? looksLikeMarkerRegexRun(expectation.literal)
          : looksLikeMarkerText(expectation.literal);
      if (!markerLike) continue;
      drifts.push({
        evalFile: pair.evalFile,
        demoRel: pair.demoRel,
        literal: expectation.literal,
        kind: expectation.kind,
        line: expectation.line,
        failures: verdict.failures,
      });
    }
  }
  cachedAnalysis = { pairs, missingDemos, expectations, drifts };
  return cachedAnalysis;
}

function formatDrifts(drifts: readonly Drift[]): string {
  const lines: string[] = [
    '',
    `Demo/eval marker parity DRIFT detected (${drifts.length} assertion${drifts.length === 1 ? '' : 's'}):`,
    'Each item is asserted by the eval but is not producible by the demo source under the strict rules:',
    '  (a) exact substring, (b) one template with contiguous chunks + justified gaps,',
    '  (c) one string-concatenation expression, (d) reviewed dynamic allowlist.',
    '',
  ];
  for (const drift of drifts) {
    lines.push(`  - ${drift.demoRel}  (asserted by ${drift.evalFile}:${drift.line}, ${drift.kind})`);
    lines.push(`      literal: ${JSON.stringify(drift.literal)}`);
    for (const failure of drift.failures) lines.push(`      rule failed: ${failure}`);
  }
  lines.push('');
  lines.push('Fix the demo (preferred) or the eval; do not delete the parity check.');
  return lines.join('\n');
}

describe('demo/eval marker parity', () => {
  it('every eval-asserted demo marker is still producible by its demo source', () => {
    const { pairs, missingDemos, expectations, drifts } = analyze();

    // Guard against silent extraction regressions without hard-coding the size of
    // today's (deliberately shrinking) demo catalog: every demo that prints a
    // `Summary :` line must be paired (test 2 enforces that), so the pair count is
    // compared against that live count instead of a stale constant.
    const summaryDemos = readdirSync(EXAMPLES_DIR)
      .filter((file) => /^run-.*\.mjs$/.test(file))
      .filter((file) => printsSummaryLine(readFileSync(join(EXAMPLES_DIR, file), 'utf8')));
    expect(
      pairs.length,
      `Expected a demo/eval pair for every Summary-printing demo; found ${pairs.length} pairs for ${summaryDemos.length} demos`,
    ).toBeGreaterThanOrEqual(summaryDemos.length);
    const expectationCount = [...expectations.values()].reduce((sum, list) => sum + list.length, 0);
    expect(
      expectationCount,
      `Expected to extract demo-output expectations from the eval wrappers; found ${expectationCount} for ${pairs.length} pairs`,
    ).toBeGreaterThanOrEqual(pairs.length * 5);

    expect(missingDemos, `Eval wrappers pointing at missing demo scripts:\n${missingDemos.join('\n')}`).toEqual([]);
    expect(drifts, formatDrifts(drifts)).toEqual([]);
  });

  it('keeps the Summary-line <-> eval-wrapper graph bidirectional', () => {
    const { pairs } = analyze();
    const linked = new Set(pairs.map((pair) => pair.demoRel));
    const demos = readdirSync(EXAMPLES_DIR)
      .filter((file) => /^run-.*\.mjs$/.test(file))
      .sort();
    const missingEvalForSummaryDemo: string[] = [];
    for (const demo of demos) {
      const demoRel = `examples/${demo}`;
      if (!printsSummaryLine(readFileSync(join(EXAMPLES_DIR, demo), 'utf8'))) continue;
      if (!linked.has(demoRel)) missingEvalForSummaryDemo.push(demoRel);
    }
    expect(
      missingEvalForSummaryDemo,
      [
        'Every examples/run-*.mjs that prints a `Summary : ...` line must be covered by an eval wrapper',
        '(`DEMO_SCRIPT = resolve(REPO_ROOT, ...)`), so marker parity is actually enforced for it.',
        'Demos without a Summary line are intentionally ignored unless they already have an eval.',
        '',
        `Missing eval wrapper for: ${missingEvalForSummaryDemo.join(', ')}`,
      ].join('\n'),
    ).toEqual([]);
  });
});
