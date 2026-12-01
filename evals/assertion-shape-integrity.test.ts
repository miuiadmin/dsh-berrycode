import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';

/**
 * Wave 98 — permanent static gate for the class of unsound timing assertion that
 * turned public CI red: ordering a multi-sample aggregate (warm / median / P50 /
 * P95 / P99) against a single sample (the cold *first* call), or against a second
 * independently-measured aggregate phase (main vs wt). A warm median is a
 * distribution; a cold first call is one sample from a different phase, so
 * `warmMedian < coldFirst` is a coin flip on a loaded 2-vCPU CI runner and is
 * scale-cancelling even locally.
 *
 * Why source-only: the offending shape is trivially visible in source, while a
 * gate that actually runs the 90k/100k-file demos would take minutes and be
 * flaky by construction. This suite reads text only (no subprocess) and runs in
 * well under a second.
 *
 * Rules (each report is `file:line [rule] offending expression`):
 *   R1 — inline relational assertion (`assert.ok(a < b)`) between an aggregate
 *        name and a single-sample name, either direction (`a > b` too).
 *   R2 — matcher-API form of the same shape: `expect(agg).toBeLessThan(single)`,
 *        `.toBeLessThanOrEqual`, `.lt`, `.lessThan` (covers the
 *        `assert.*Ms < *First*Ms` / `toBeLessThan(*First*Ms)` shapes).
 *   R3 — the literal message pattern "warm median ... must stay below cold
 *        first" anywhere (message text alone re-encodes the unsound claim).
 *   R4 — two distinct multi-sample aggregate timing names ordered against each
 *        other (main-phase median vs wt-phase median); percentile-vs-percentile
 *        orderings such as P50 < P95 stay legal because they are monotone.
 *
 * Detection is deliberately scoped to *assertion* contexts: a non-fatal
 * diagnostic such as `if (warm >= first) exposedBugs.push(...)` only prints a
 * perf note and is not a pass/fail assertion, so it is not flagged.
 *
 * Reverse failure mode — intentionally NOT duplicated here: an assertion whose
 * two sides are the same expression scaled by the same helper, e.g.
 * `expect(helper(x)).toBeLessThan(helper(45))`, makes the CI scale factor cancel
 * out. `evals/perf-budget-contract.test.ts` test 6 already forbids that shape by
 * scanning every `evals/*.test.ts`; re-implementing it here would duplicate the
 * rule, so this gate leaves it alone.
 *
 * Timing sample names in this repo are measurement variables suffixed with `Ms`
 * (or bare statistical names such as `median` / `p95`), which keeps the keyword
 * match precise: `prewarmPack` / `PREWARM_PACK_MAX_BYTES` are not "warm".
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELF_FILE = 'assertion-shape-integrity.test.ts';

type Rule = 'R1' | 'R2' | 'R3' | 'R4';

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: Rule;
  readonly expression: string;
}

interface Comparison {
  readonly left: string;
  readonly right: string;
  readonly operator: string;
  readonly offset: number;
}

const AGGREGATE_SEGMENTS = new Set(['warm', 'median', 'p50', 'p95', 'p99']);
const SINGLE_SEGMENTS = new Set(['first', 'cold', 'single', 'warmup']);
const LESS_THAN_MATCHERS = new Set(['toBeLessThan', 'toBeLessThanOrEqual', 'lt', 'lessThan']);
const RULE_LABELS: Record<Rule, string> = {
  R1: 'aggregate-vs-single comparison',
  R2: 'aggregate-vs-single matcher',
  R3: 'literal unsound message',
  R4: 'aggregate-vs-aggregate phase comparison',
};

// `cpMainWarmMs` -> ["cp", "Main", "Warm", "Ms"]; `P50` -> ["P50"].
const segmentsOf = (identifier: string): string[] =>
  identifier
    .split(/(?=[A-Z])|_/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());

const percentileOf = (token: string): string | null => {
  for (const segment of segmentsOf(token)) if (/^p\d\d$/i.test(segment)) return segment;
  return null;
};

// A timing sample is a `Ms`-suffixed name (the repo convention for measured
// latencies) or a bare statistical name such as `median` / `p95`.
const isTimingSample = (token: string): boolean => {
  if (!/^[A-Za-z_$][\w$]*$/.test(token)) return false;
  const segments = segmentsOf(token);
  const hasKeyword = segments.some(
    (segment) => AGGREGATE_SEGMENTS.has(segment) || SINGLE_SEGMENTS.has(segment),
  );
  if (!hasKeyword) return false;
  return /Ms$|MS$|Millis$|Nanos$/.test(token) || segments.length === 1;
};

const classify = (expression: string): { aggregate: string[]; single: string[] } => {
  const aggregate: string[] = [];
  const single: string[] = [];
  for (const token of expression.match(/[A-Za-z_$][\w$]*/g) ?? []) {
    if (!isTimingSample(token)) continue;
    const segments = segmentsOf(token);
    if (segments.some((segment) => AGGREGATE_SEGMENTS.has(segment))) aggregate.push(token);
    if (segments.some((segment) => SINGLE_SEGMENTS.has(segment))) single.push(token);
  }
  return { aggregate, single };
};

// Replace every string/template/comment byte with a space while preserving
// offsets and newlines. Comparisons are then only visible where they are code,
// and message text mentioning "median … first" cannot masquerade as an operand.
const maskStringsAndComments = (source: string): string => {
  const chars = source.split('');
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) {
      const ch = chars[i];
      if (ch !== '\n' && ch !== '\r') chars[i] = ' ';
    }
  };
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    const next = source.charAt(i + 1);
    if (ch === '/' && next === '/') {
      let j = i;
      while (j < source.length && source.charAt(j) !== '\n') j += 1;
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < source.length && !(source.charAt(j) === '*' && source.charAt(j + 1) === '/')) j += 1;
      j = Math.min(source.length, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < source.length) {
        if (source.charAt(j) === '\\') {
          j += 2;
          continue;
        }
        if (source.charAt(j) === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      blank(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return chars.join('');
};

const lineAtIndex = (text: string, index: number): number => {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charAt(i) === '\n') line += 1;
  return line;
};

// Given the index of an opening bracket, return the text inside it.
const readBalanced = (code: string, openIndex: number): { text: string; end: number } => {
  let depth = 0;
  for (let i = openIndex; i < code.length; i += 1) {
    const ch = code.charAt(i);
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return { text: code.slice(openIndex + 1, i), end: i };
    }
  }
  return { text: code.slice(openIndex + 1), end: code.length - 1 };
};

const firstArgument = (args: string): string => {
  let depth = 0;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args.charAt(i);
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) return args.slice(0, i);
  }
  return args;
};

// First top-level relational comparison of each `&&` / `||` clause.
const comparisonsIn = (expression: string, baseOffset: number): Comparison[] => {
  const findings: Comparison[] = [];
  const scanClause = (clause: string, clauseStart: number): void => {
    let depth = 0;
    for (let i = 0; i < clause.length; i += 1) {
      const ch = clause.charAt(i);
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        continue;
      }
      if (depth !== 0) continue;
      const two = clause.slice(i, i + 2);
      if (two === '<=' || two === '>=') {
        findings.push({
          left: clause.slice(0, i).trim(),
          right: clause.slice(i + 2).trim(),
          operator: two,
          offset: baseOffset + clauseStart + i,
        });
        return;
      }
      if (two === '==' || two === '!=' || two === '=>') {
        i += 1;
        continue;
      }
      if (ch === '<' || ch === '>') {
        if (clause.charAt(i + 1) === '<' || clause.charAt(i + 1) === '>') continue;
        findings.push({
          left: clause.slice(0, i).trim(),
          right: clause.slice(i + 1).trim(),
          operator: ch,
          offset: baseOffset + clauseStart + i,
        });
        return;
      }
    }
  };
  let depth = 0;
  let clauseStart = 0;
  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression.charAt(i);
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (expression.startsWith('&&', i) || expression.startsWith('||', i)) {
      scanClause(expression.slice(clauseStart, i), clauseStart);
      i += 1;
      clauseStart = i + 1;
    }
  }
  scanClause(expression.slice(clauseStart), clauseStart);
  return findings;
};

const classifyPair = (left: string, right: string): Rule | null => {
  const lhs = classify(left);
  const rhs = classify(right);
  if (lhs.aggregate.length > 0 && rhs.single.length > 0) return 'R1';
  if (lhs.single.length > 0 && rhs.aggregate.length > 0) return 'R1';
  // R4: two distinct aggregate phases ordered against each other. Percentiles
  // are monotone by construction (P50 < P95 always holds), so leave those be.
  const leftOnly = lhs.aggregate.filter((token) => !rhs.aggregate.includes(token));
  const rightOnly = rhs.aggregate.filter((token) => !lhs.aggregate.includes(token));
  if (leftOnly.length > 0 && rightOnly.length > 0) {
    const allPercentile = [...leftOnly, ...rightOnly].every((token) => percentileOf(token) !== null);
    if (!allPercentile) return 'R4';
  }
  return null;
};

/**
 * Local `const` bindings whose initializer is a plain timing expression (no call,
 * no arrow, no ternary). Renaming an aggregate into `aggMs` does not change what
 * is being compared; following the binding restores the classification. Calls are
 * deliberately not followed: resolving `f(x)` would misclassify an unrelated
 * function body as a measurement.
 */
const SIMPLE_BINDING = /^[\w$.\s+\-*/()]+$/;
const CALL_SHAPE = /[A-Za-z_$][\w$]*\s*\(/;
const collectBindings = (code: string): ReadonlyMap<string, string> => {
  const bindings = new Map<string, string>();
  const pattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const initializer = match[2]!.trim();
    if (!SIMPLE_BINDING.test(initializer) || CALL_SHAPE.test(initializer)) continue;
    bindings.set(match[1]!, initializer);
  }
  return bindings;
};

/** Follow alias chains (`warmCopy -> warmMedianMs`) up to a bounded hop count. */
const resolveOperand = (expression: string, bindings: ReadonlyMap<string, string>): string => {
  let value = expression.trim();
  const seen = new Set<string>();
  for (let hop = 0; hop < 8; hop += 1) {
    if (!/^[A-Za-z_$][\w$]*$/.test(value) || seen.has(value)) break;
    seen.add(value);
    const bound = bindings.get(value);
    if (bound === undefined) break;
    value = bound.trim();
  }
  return value;
};

const classifyResolvedPair = (
  left: string,
  right: string,
  bindings: ReadonlyMap<string, string>,
): Rule | null => classifyPair(resolveOperand(left, bindings), resolveOperand(right, bindings));

const scanSource = (file: string, source: string): Finding[] => {
  const findings: Finding[] = [];
  const code = maskStringsAndComments(source);
  const bindings = collectBindings(code);
  const push = (rule: Rule, line: number, expression: string): void => {
    findings.push({ file, line, rule, expression: expression.replace(/\s+/g, ' ').trim() });
  };

  // R1 — inline relational assertions: `assert.ok(agg < single)` / `assert(...)`.
  const assertPattern = /\bassert\s*(?:\.\s*ok\s*)?\(/g;
  let match: RegExpExecArray | null;
  while ((match = assertPattern.exec(code)) !== null) {
    const open = code.indexOf('(', match.index);
    const { text } = readBalanced(code, open);
    const condition = firstArgument(text);
    for (const comparison of comparisonsIn(condition, open + 1)) {
      const rule = classifyResolvedPair(comparison.left, comparison.right, bindings);
      if (rule !== null) {
        push(rule, lineAtIndex(code, comparison.offset), `${comparison.left} ${comparison.operator} ${comparison.right}`);
      }
    }
  }

  // R2 — matcher APIs: `expect(agg).toBeLessThan(single)` / `.lt(...)` / `.lessThan(...)`.
  const expectPattern = /\bexpect\s*\(/g;
  while ((match = expectPattern.exec(code)) !== null) {
    const open = code.indexOf('(', match.index);
    const receiver = readBalanced(code, open);
    let cursor = receiver.end + 1;
    while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
    while (code.charAt(cursor) === '.') {
      cursor += 1;
      const nameStart = cursor;
      while (cursor < code.length && /[\w$]/.test(code.charAt(cursor))) cursor += 1;
      const name = code.slice(nameStart, cursor);
      while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
      if (code.charAt(cursor) === '(') {
        const call = readBalanced(code, cursor);
        if (LESS_THAN_MATCHERS.has(name)) {
          const argument = firstArgument(call.text).trim();
          if (classifyResolvedPair(receiver.text.trim(), argument, bindings) !== null) {
            push('R2', lineAtIndex(code, open), `expect(${receiver.text.trim()}).${name}(${argument})`);
          }
          break;
        }
        cursor = call.end + 1;
        while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
      }
    }
  }

  // R3 — the literal unsound claim, anywhere in the raw source (messages and
  // comments alike: the sentence itself is the regression).
  const messagePattern = /warm\s+median[\s\S]{0,160}?must\s+stay\s+below\s+cold\s+first/i;
  const messageMatch = messagePattern.exec(source);
  if (messageMatch !== null) {
    push('R3', lineAtIndex(source, messageMatch.index), messageMatch[0]);
  }

  return findings;
};

const collectFiles = (): string[] => {
  const files: string[] = [];
  for (const directory of ['examples', 'evals']) {
    for (const name of readdirSync(join(REPO_ROOT, directory))) {
      if (directory === 'examples' && !name.endsWith('.mjs')) continue;
      if (directory === 'evals' && !name.endsWith('.test.ts')) continue;
      if (name === SELF_FILE) continue;
      files.push(`${directory}/${name}`);
    }
  }
  return files.sort();
};

const scanTree = (files: readonly string[]): Finding[] => {
  const findings: Finding[] = [];
  for (const file of files) {
    findings.push(...scanSource(file, readFileSync(join(REPO_ROOT, file), 'utf8')));
  }
  return findings;
};

const formatFindings = (findings: readonly Finding[]): string =>
  findings.map((f) => `${f.file}:${f.line} [${f.rule} ${RULE_LABELS[f.rule]}] ${f.expression}`).join('\n');

describe('timing assertion shape integrity (Wave 98)', () => {
  it('1. examples/*.mjs and evals/*.test.ts contain no aggregate-vs-single timing assertion', () => {
    const files = collectFiles();
    // Anti-tautology guard: a renamed/emptied corpus must fail loudly instead of
    // letting the gate pass because it scanned nothing (Wave 96 lesson).
    expect(files.length, 'tree scan must cover the real examples/evals corpus').toBeGreaterThan(150);
    const startedAt = performance.now();
    const findings = scanTree(files);
    const elapsedMs = performance.now() - startedAt;
    // Source-only gate: ~15MB of text across 200+ files, never spawns the demos.
    // The ceiling is intentionally generous (measured ~0.3s): a tight 1s wall-clock
    // assertion would itself flake when 36 minute-long demos run concurrently, and a
    // flake-prevention gate must not become a new source of timing flakes. This only
    // catches catastrophic regressions such as accidentally shelling out to a demo.
    expect(elapsedMs).toBeLessThan(harnessBudget(5000));
    expect(
      findings,
      `Unsound timing assertion shape(s) found — an aggregate (warm/median/P95) may not be\n` +
        `ordered against a single sample (cold first call) or another aggregate phase.\n` +
        `Replace the comparison with an absolute steady-state budget (perfBudget /\n` +
        `machineBudget / a scale-aware constant). Offenders:\n${formatFindings(findings)}`,
    ).toEqual([]);
  });

  it('2. detector is precise — budget, cached-vs-cold, diagnostics and percentile orderings stay legal', () => {
    const safeSources = [
      'assert.ok(cpMedianMs < machineBudget(20), `first=${cpFirstMs.toFixed(1)}ms`);',
      'assert.ok(cachedMs < coldMs, `cached faster than cold`);',
      'if (cpFirstMs >= machineBudget(20)) { exposedBugs.push(`first`); }',
      'expect(scanMainMs).toBeLessThan(evalPerfBudget(250));',
      'expect(medianDirtyMs).toBeLessThan(5000);',
      'assert.ok(prewarmPack.totalBytes <= PREWARM_PACK_MAX_BYTES);',
      'const warmCeilingMs = (first) => first * 1.25 + 25;',
      'expect(p50LatencyMs).toBeLessThan(p95LatencyMs);',
      // A binding whose initializer is a call is not a timing expression: resolving
      // it would misclassify an unrelated function body, so it is left alone.
      'const warmCopy = readWarm(); const coldCopy = readCold(); assert.ok(warmCopy < coldCopy);',
      'const aggMs = warmMedianMs; assert.ok(aggMs < machineBudget(20));',
    ];
    for (const source of safeSources) {
      expect(scanSource('fixture.ts', source), source).toEqual([]);
    }
  });

  it('3. detector can fail — every rule fires on its own shape (the gate is proven able to go red)', () => {
    const expectations: ReadonlyArray<readonly [string, Rule]> = [
      ['assert.ok(warmMedianMs < coldFirstMs, `x`);', 'R1'],
      ['assert.ok(coldFirstMs > warmMedianMs, `x`);', 'R1'],
      ['expect(warmMainMs).toBeLessThan(firstMainMs);', 'R2'],
      ['expect(warmMainMs).toBeLessThan(firstMainMs * 1.25 + 25);', 'R2'],
      ['expect(warmMainMs).to.be.lessThan(firstMainMs);', 'R2'],
      ['assert.ok(cpMainMedianMs < cpWtMedianMs);', 'R4'],
      // Aliases and two-statement temporaries are the same unsound ordering; the
      // gate follows local const provenance instead of trusting the variable name.
      ['const aggMs = warmMedianMs; const soloMs = coldFirstMs; assert.ok(aggMs < soloMs);', 'R1'],
      ['const warmCopy = warmMedianMs;\nconst coldCopy = coldFirstMs;\nassert.ok(warmCopy < coldCopy);', 'R1'],
      ['const a = warmMainMs; const b = firstMainMs; expect(a).toBeLessThan(b);', 'R2'],
    ];
    for (const [source, rule] of expectations) {
      const findings = scanSource('fixture.ts', source);
      expect(findings.map((finding) => finding.rule), source).toContain(rule);
    }
    const messageFindings = scanSource(
      'fixture.mjs',
      'assert.ok(true, `W87-04 memoization must hold: warm median ${warmMs}ms must stay below cold first ${firstMs}ms`);',
    );
    expect(messageFindings.map((finding) => finding.rule)).toContain('R3');
  });
});
