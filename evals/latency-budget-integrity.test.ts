/**
 * Wave 99b — permanent static gate against RAW ABSOLUTE LATENCY REDLINES.
 *
 * Why this gate exists: the same defect family has turned public CI/Release red four
 * times. A demo or eval hard-codes a wall-clock ceiling measured on a developer
 * machine (`assert.ok(medianDirtyMs < 1500)`, `expect(elapsedSec).toBeLessThan(175)`,
 * `assert.ok(cliMegaMs < 30_000)`) and orders a *subprocess / real IO* measurement
 * against that number. On a 2-vCPU GitHub runner the same work is 5–10x slower, so
 * the assertion fails while the code is fine. The repair is not "raise the number"
 * (that turns a red line into decoration) but "route the ceiling through the one
 * machine-adaptive budget module", `examples/perf-budget.mjs`:
 * `perfBudget` / `machineBudget` / `harnessBudget` are 1x locally and widen only on
 * CI. See .agents/notes/implemented/2026-11-30-e2e-perf-budget-machine-adaptive.md.
 *
 * This suite is the static guard for that family. It reads text only: no subprocess,
 * no git, no temp dirs, ~0.3s for the whole 200+ file corpus.
 *
 * Rules (each report is `file:line [rule] offending expression`):
 *   L1 — inline relational guard: `assert.ok(<latency> < 120)`, `assert(<latency> <= 120)`,
 *        and the same redline written backwards (`assert.ok(120 > <latency>)`) — the
 *        direction is resolved to (measured, ceiling) so it cannot be used to evade.
 *   L2 — matcher guard: `expect(<latency>).toBeLessThan(120)`,
 *        `.toBeLessThanOrEqual(120)`, `.lt(120)`. A negated chain
 *        (`expect(x).not.toBeLessThan(5)`) is not a redline and stays legal.
 *   L3 — `const <NAME>_MAX_MS = 150;` whose identifier is then used DIRECTLY as an
 *        operand of such a guard (i.e. the raw literal reaches the comparison
 *        without passing through a budget helper).
 *
 * A ceiling counts as "raw" when the compiler folds it: `120`, `1.0`, `30_000`, or a
 * literal-only product such as `30 * 1000`. Identifiers are never accepted, so the
 * obvious rewriting of an absolute ceiling cannot slip past the gate.
 *
 * Scope: `examples/*.mjs` and `evals/*.test.ts` only (top level, non-recursive).
 * `packages/**` is production code, where a hard-coded millisecond ceiling is a
 * deliberate contract rather than a flaky CI redline, so it is out of scope.
 *
 * What is deliberately NOT flagged (all four are real shapes in the corpus):
 *   1. Budget-wrapped comparisons — if either side is a call to `perfBudget`,
 *      `machineBudget`, `evalPerfBudget`, `evalMachineBudget` or `harnessBudget`,
 *      the ceiling is already machine-adaptive. Note the repo convention keeps the
 *      baseline literal in a raw constant and derives
 *      `const xBudgetMs = machineBudget(X_MAX_MS)` from it: that derived name is not
 *      a bare literal operand, so L3 stays quiet, exactly as intended.
 *   2. Counts and byte caps — `expect(rows.length).toBeLessThanOrEqual(5_000)`,
 *      `expect(scanBytes).toBeLessThanOrEqual(260)`, `assert.ok(dirty.length >= 3)`.
 *      A count/byte ceiling does not scale with machine speed, so it is a sound
 *      absolute bound. Detected structurally: the operand's value comes from
 *      `.length` / `.size` / `byteLength`, or its terminal identifier ends with
 *      Bytes / ByteLength / Count / Cnt / Lines / Files / Entries / Rows / Chars.
 *   3. Timeouts / `testTimeout` — `harnessBudget(...)` arguments, `{ timeout: n }`
 *      options and the third argument of `it(name, fn, n)` are not relational
 *      comparisons, so they never parse as a guard. A safety-net timeout is not a
 *      performance assertion and must not be tightened here.
 *   4. Non-assertion diagnostics — `console.log(...)`, message strings (messages are
 *      masked out before parsing, so `"< 3s"` inside a template literal cannot
 *      masquerade as an operand) and soft `if (x >= machineBudget(n)) exposedBugs.push(...)`
 *      notes. Only pass/fail guards are gated: a diagnostic that merely prints a
 *      perf anomaly cannot redden CI.
 *
 * Deliberately NOT carved out, and why: pure in-process CPU micro-benchmarks
 * (`expect(p50Ms).toBeLessThan(1.0)` in the hook-latency suites). We considered the
 * "prefer no finding over a false positive" escape hatch for that class, but:
 *   (a) the repo's own contract puts single-process micro-benches on the same
 *       machine-adaptive path — `machineScale` exists for exactly "T0 热路径、
 *       pre-execute hook、recall、index 扫描", so wrapping them is the established
 *       repair, not a workaround;
 *   (b) they are the most flake-prone entries in the tree (a 1.0ms absolute ceiling
 *       has no headroom at all on a 2-vCPU runner), so carving them out would reopen
 *       the worse half of the disease;
 *   (c) "pure in-process CPU" is not reliably decidable from source here: the eval
 *       parses the number out of a *different* file's stdout (`Number(/...(\\d+)ms/.exec(out))`),
 *       so the measuring process and the measured work are different programs. Any
 *       name-based carve-out would be arbitrary and one comment away from being gamed.
 * The gate therefore treats the shape itself as the invariant: a bare numeric
 * ceiling ordered against a latency-ish measurement in a pass/fail guard is the bug.
 *
 * Anti-tautology: the corpus must still contain more than 150 scan targets (plus a
 * per-directory floor), so an emptied, renamed or moved tree fails loudly instead of
 * passing because it scanned nothing (the Wave 96 lesson).
 *
 * Overlap with the two sibling gates is intentional and non-conflicting:
 * `evals/assertion-shape-integrity.test.ts` owns aggregate-vs-single ordering,
 * `evals/perf-budget-contract.test.ts` owns the helper contract and the
 * "never wrap the measured value" shape, and this gate owns raw-literal ceilings.
 * A comparison can satisfy all three at once (`expect(x).toBeLessThan(evalPerfBudget(500))`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Single source of truth for the accepted, machine-adaptive budget helpers. */
const BUDGET_HELPERS = [
  'perfBudget',
  'machineBudget',
  'evalPerfBudget',
  'evalMachineBudget',
  'harnessBudget',
] as const;

/**
 * The latency-ish vocabulary from the contract: a millisecond-suffixed name,
 * Duration / Elapsed / Latency, or the statistical names used for timing samples.
 * `Scan` / `Dirty` / `Cost` are included because this repo names its scan and
 * dirty-reconcile measurements that way (`scanIndexClean`, `medianDirtyMs`).
 */
const LATENCY_HINT = /(?:Ms\b|Duration|Elapsed|median|Latency|Scan|Dirty|Cost)/i;

/** Counts and byte caps: an operand whose value is a cardinality, not a duration. */
const COUNT_SHAPE =
  /(?:\.\s*(?:length|size|byteLength)\s*$)|(?:\b[A-Za-z_$][\w$]*(?:Bytes|ByteLength|Count|Cnt|Lines|Files|Entries|Rows|Chars)\s*$)|(?:^(?:num|total|count|lines|files|entries|rows|bytes)[A-Z_])/i;

type Rule = 'L1' | 'L2' | 'L3';

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: Rule;
  readonly expression: string;
}

interface Comparison {
  /** The measured side (assert: left operand, matcher: the `expect(...)` subject). */
  readonly measured: string;
  /** The ceiling side (assert: right operand, matcher: matcher argument). */
  readonly ceiling: string;
  readonly rendered: string;
  readonly offset: number;
  readonly kind: 'assert' | 'matcher';
}

const RULE_LABELS: Record<Rule, string> = {
  L1: 'raw literal assert guard',
  L2: 'raw literal matcher guard',
  L3: 'raw MAX_MS constant operand',
};

const BARE_NUMBER = /^[+-]?(?:0x[0-9a-f]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)$/i;

/** Strip redundant outer parentheses without touching operator precedence. */
const stripOuterParens = (text: string): string => {
  let value = text.trim();
  while (value.startsWith('(') && value.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < value.length; i += 1) {
      const ch = value.charAt(i);
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0 && i < value.length - 1) {
          wraps = false;
          break;
        }
      }
    }
    if (!wraps) break;
    value = value.slice(1, -1).trim();
  }
  return value;
};

/** Split `cond ? a : b` at top level; returns null when the text is not a ternary. */
const splitTopLevelTernary = (text: string): readonly [string, string, string] | null => {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (depth === 0 && ch === '?') {
      if (text.charAt(i + 1) === '?' || text.charAt(i + 1) === '.') {
        if (text.charAt(i + 1) === '?') i += 1;
        continue;
      }
      let inner = 0;
      let nested = 0;
      for (let j = i + 1; j < text.length; j += 1) {
        const c = text.charAt(j);
        if (c === '(' || c === '[' || c === '{') inner += 1;
        else if (c === ')' || c === ']' || c === '}') inner -= 1;
        else if (inner === 0 && c === '?') nested += 1;
        else if (inner === 0 && c === ':') {
          if (nested === 0) return [text.slice(0, i), text.slice(i + 1, j), text.slice(j + 1).trim()];
          nested -= 1;
        }
      }
      return null;
    }
  }
  return null;
};

/**
 * A ceiling is "raw" when it is a literal the compiler folds — `120`, `30_000`,
 * `1.0`, or a literal-only product such as `30 * 1000`. A conditional whose every
 * arm is raw (`CI ? 3000 : 1500`) is raw too: the gate must not be evadable by
 * splitting the redline across a ternary. Identifiers are not allowed, so
 * `machineBudget(120)` and `2 * statusMs + 600` are both excluded.
 * Supporting literal arithmetic closes the obvious evasion of writing the same
 * absolute ceiling as `30 * 1000`; it is documented rather than silent.
 */
const isRawCeiling = (text: string): boolean => {
  const value = stripOuterParens(text);
  if (value === '') return false;
  const ternary = splitTopLevelTernary(value);
  if (ternary !== null) return isRawCeiling(ternary[1]) && isRawCeiling(ternary[2]);
  if (BARE_NUMBER.test(value)) return true;
  return /^[\s\d_.()+\-*/]+$/.test(value) && /\d/.test(value);
};

const usesBudgetHelper = (text: string): boolean =>
  BUDGET_HELPERS.some((helper) => new RegExp(`\\b${helper}\\s*\\(`).test(text));

const isLatencyish = (text: string): boolean => LATENCY_HINT.test(text) && !COUNT_SHAPE.test(text);

/**
 * Replace every string / template / comment byte with a space while preserving
 * offsets and newlines, so comparisons are only visible where they are code.
 * A message such as `` `must be < 3000ms` `` can then never be read as an operand.
 */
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

/** Given the index of an opening bracket, return the text inside it. */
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

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Find the pass/fail guards shape by shape.
 *
 * `assert.ok(a < b)` / `assert(a <= b)`: every `&&` / `||` clause of the condition
 * contributes at most one relational comparison (the first one at depth 0). Only
 * the `<` / `<=` direction is a redline — `>=` on a lower bound (`assert.ok(x >= 1)`)
 * is not the flaky shape and stays legal.
 *
 * `expect(x).toBeLessThan(120)`: the subject is the first argument of `expect(...)`
 * (so an explicit message argument is ignored) and the ceiling is the matcher call's
 * first argument.
 */
const comparisonsIn = (code: string): Comparison[] => {
  const found: Comparison[] = [];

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
      if (two === '==' || two === '!=' || two === '=>') {
        i += 1;
        continue;
      }
      if (ch === '<' && two === '<<') {
        i += 1;
        continue;
      }
      const operator = two === '<=' ? '<=' : two === '>=' ? '>=' : ch === '<' ? '<' : ch === '>' ? '>' : null;
      if (operator === null) continue;
      const left = clause.slice(0, i).trim();
      const right = clause.slice(i + operator.length).trim();
      // `120 > elapsedMs` is the same redline written backwards; resolve both
      // directions to (measured, ceiling) so the direction cannot be used to evade.
      const descending = operator === '>' || operator === '>=';
      found.push({
        measured: descending ? right : left,
        ceiling: descending ? left : right,
        rendered: `${left} ${operator} ${right}`,
        offset: clauseStart + i,
        kind: 'assert',
      });
      return;
    }
  };

  const assertPattern = /\bassert\s*(?:\.\s*(?:ok|strict)\s*)?\(/g;
  let match: RegExpExecArray | null;
  while ((match = assertPattern.exec(code)) !== null) {
    const open = code.indexOf('(', match.index);
    const call = readBalanced(code, open);
    const condition = firstArgument(call.text);
    let depth = 0;
    let clauseStart = 0;
    for (let i = 0; i < condition.length; i += 1) {
      const ch = condition.charAt(i);
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        continue;
      }
      if (depth !== 0) continue;
      if (condition.startsWith('&&', i) || condition.startsWith('||', i)) {
        scanClause(condition.slice(clauseStart, i), open + 1 + clauseStart);
        i += 1;
        clauseStart = i + 1;
      }
    }
    scanClause(condition.slice(clauseStart), open + 1 + clauseStart);
  }

  // A hard-fail `if` guard (`if (x > 1200) throw ...`, `process.exit(...)`,
  // `return`) is a real pass/fail redline, not a diagnostic. Both orientations
  // count: `x > 1200` and `1200 < x` order the same measurement against the same
  // raw ceiling. Soft diagnostics (push/log/console) stay untouched.
  const HARD_FAIL = /^\s*(?:throw\b|return\b|process\.exit\s*\()/;
  const hardFailConsequent = (after: number): boolean => {
    let cursor = after;
    while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
    if (code.charAt(cursor) === '{') return HARD_FAIL.test(readBalanced(code, cursor).text);
    return HARD_FAIL.test(code.slice(cursor, cursor + 80));
  };
  const scanGuardClause = (clause: string, clauseStart: number): void => {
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
      if (two === '==' || two === '!=' || two === '=>') {
        i += 1;
        continue;
      }
      if (ch === '<' && two === '<<') {
        i += 1;
        continue;
      }
      const operator = two === '<=' ? '<=' : two === '>=' ? '>=' : ch === '<' ? '<' : ch === '>' ? '>' : null;
      if (operator === null) continue;
      const left = clause.slice(0, i).trim();
      const right = clause.slice(i + operator.length).trim();
      for (const [measured, ceiling] of [
        [left, right],
        [right, left],
      ] as const) {
        found.push({
          measured,
          ceiling,
          rendered: `${left} ${operator} ${right}`,
          offset: clauseStart + i,
          kind: 'assert',
        });
      }
      return;
    }
  };
  const guardPattern = /\bif\s*\(/g;
  while ((match = guardPattern.exec(code)) !== null) {
    const open = code.indexOf('(', match.index);
    const call = readBalanced(code, open);
    if (!hardFailConsequent(call.end + 1)) continue;
    const condition = call.text;
    let depth = 0;
    let clauseStart = 0;
    for (let i = 0; i < condition.length; i += 1) {
      const ch = condition.charAt(i);
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        continue;
      }
      if (depth !== 0) continue;
      if (condition.startsWith('&&', i) || condition.startsWith('||', i)) {
        scanGuardClause(condition.slice(clauseStart, i), open + 1 + clauseStart);
        i += 1;
        clauseStart = i + 1;
      }
    }
    scanGuardClause(condition.slice(clauseStart), open + 1 + clauseStart);
  }

  const matcherPattern = /\bexpect\s*\(/g;
  while ((match = matcherPattern.exec(code)) !== null) {
    const open = code.indexOf('(', match.index);
    const receiver = readBalanced(code, open);
    const subject = firstArgument(receiver.text).trim();
    let cursor = receiver.end + 1;
    while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
    let negated = false;
    while (code.charAt(cursor) === '.') {
      cursor += 1;
      const nameStart = cursor;
      while (cursor < code.length && /[\w$]/.test(code.charAt(cursor))) cursor += 1;
      const name = code.slice(nameStart, cursor);
      while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
      if (name === 'not' || name === 'never') negated = true;
      if (code.charAt(cursor) !== '(') {
        // `expect(x).resolves.toBeLessThan(...)` — keep walking the chain.
        if (code.charAt(cursor) === '.') continue;
        break;
      }
      const call = readBalanced(code, cursor);
      const argument = firstArgument(call.text).trim();
      if (name === 'toBeLessThan' || name === 'toBeLessThanOrEqual' || name === 'lt') {
        if (!negated) {
          found.push({
            measured: subject,
            ceiling: argument,
            rendered: `expect(${subject}).${name}(${argument})`,
            offset: open,
            kind: 'matcher',
          });
        }
        break;
      }
      cursor = call.end + 1;
      while (cursor < code.length && /\s/.test(code.charAt(cursor))) cursor += 1;
    }
  }

  return found;
};

/** `const NAME = 150;` where NAME looks like a millisecond ceiling constant. */
const rawCeilingConstants = (code: string): Map<string, { line: number; value: string }> => {
  const constants = new Map<string, { line: number; value: string }>();
  const pattern = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([+-]?(?:\d[\d_]*(?:\.\d+)?|\.\d+))\s*;/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const name = match[1]!;
    // The ceiling vocabulary is not just MAX: a FLOOR/LIMIT/CEIL/CAP/BUDGET
    // millisecond constant is the same raw redline and must not evade L3.
    if (!/(?:^|_)(?:MAX|LIMIT|FLOOR|CEIL(?:ING)?|CAP|BUDGET)_?MS$|(?:Max|Limit|Floor|Ceil(?:ing)?|Cap|Budget)Ms$/i.test(name)) continue;
    constants.set(name, { line: lineAtIndex(code, match.index), value: match[2]! });
  }
  return constants;
};

const references = (text: string, identifier: string): boolean =>
  new RegExp(`(?<![\\w$.])${identifier.replace(/\$/g, '\\$')}(?![\\w$])`).test(text);

const scanSource = (file: string, source: string): Finding[] => {
  const findings: Finding[] = [];
  const code = maskStringsAndComments(source);
  const push = (rule: Rule, line: number, expression: string): void => {
    findings.push({ file, line, rule, expression: normalize(expression) });
  };

  const comparisons = comparisonsIn(code);

  for (const comparison of comparisons) {
    const { measured, ceiling } = comparison;
    if (usesBudgetHelper(measured) || usesBudgetHelper(ceiling)) continue;
    if (!isRawCeiling(ceiling)) continue;
    if (!isLatencyish(measured)) continue;
    push(
      comparison.kind === 'assert' ? 'L1' : 'L2',
      lineAtIndex(code, comparison.offset),
      comparison.rendered,
    );
  }

  // L3 — a raw `*_MAX_MS` literal that reaches a guard without a budget helper.
  for (const [name, info] of rawCeilingConstants(code)) {
    const seen = new Set<string>();
    for (const comparison of comparisons) {
      for (const [operand, other] of [
        [comparison.measured, comparison.ceiling],
        [comparison.ceiling, comparison.measured],
      ] as const) {
        if (!references(operand, name)) continue;
        if (usesBudgetHelper(operand) || usesBudgetHelper(other)) continue;
        if (!isLatencyish(other) && !LATENCY_HINT.test(name)) continue;
        const line = lineAtIndex(code, comparison.offset);
        const key = `${name}:${line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        push('L3', info.line, `${name} = ${info.value} (used raw as a guard operand at line ${line})`);
      }
    }
  }

  return findings;
};

const collectFiles = (): string[] => {
  const files: string[] = [];
  for (const directory of ['examples', 'evals']) {
    for (const name of readdirSync(join(REPO_ROOT, directory))) {
      if (directory === 'examples' && !name.endsWith('.mjs')) continue;
      if (directory === 'evals' && !name.endsWith('.test.ts')) continue;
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

describe('latency budget integrity (Wave 99b)', () => {
  it('1. no raw absolute latency redline in examples/*.mjs or evals/*.test.ts', () => {
    const files = collectFiles();
    // Anti-tautology guard: a renamed or emptied corpus must fail loudly rather than
    // let the gate pass because it scanned nothing (Wave 96 lesson). The floors leave
    // room for churn but not for a whole tree disappearing; the exact split is measured
    // live by evals/helpers/demo-catalog.ts, never copied here.
    expect(files.length, 'tree scan must cover the real examples/evals corpus').toBeGreaterThan(100);
    expect(
      files.filter((file) => file.startsWith('examples/')).length,
      'examples/*.mjs corpus disappeared or was renamed',
    ).toBeGreaterThanOrEqual(20);
    expect(
      files.filter((file) => file.startsWith('evals/')).length,
      'evals/*.test.ts corpus disappeared or was renamed',
    ).toBeGreaterThanOrEqual(90);

    const startedAt = performance.now();
    const findings = scanTree(files);
    const elapsedMs = performance.now() - startedAt;
    // Source-only gate. The ceiling is a safety net, not a performance assertion:
    // it goes through harnessBudget so a slow/shared runner cannot redden it (this
    // file is part of the corpus, so it must satisfy its own rule).
    expect(elapsedMs, 'source-only scan must stay fast — no subprocess').toBeLessThan(
      harnessBudget(2000),
    );

    expect(
      findings,
      `Raw absolute latency redline(s) found — a pass/fail guard orders a measured\n` +
        `duration against a bare number instead of a machine-adaptive budget.\n` +
        `Keep the baseline literal in a named constant, then compare against\n` +
        `machineBudget(...) / perfBudget(...) / evalPerfBudget(...) / evalMachineBudget(...)\n` +
        `(examples/perf-budget.mjs). Offenders:\n${formatFindings(findings)}`,
    ).toEqual([]);
  });

  it('2. detector fires on every guarded shape (L1 inline, L2 matcher, L3 raw MAX_MS)', () => {
    const positives: ReadonlyArray<readonly [string, Rule]> = [
      ['assert.ok(medianDirtyMs < 1500);', 'L1'],
      ['assert(scanMainMs <= 120);', 'L1'],
      ['assert.ok(\n  cpMedianMs < 500,\n  `must stay under 500ms`,\n);', 'L1'],
      ['assert.ok(wtMs < 40 && dirtyPaths >= 1);', 'L1'],
      ['expect(cliMegaMs).toBeLessThan(30_000);', 'L2'],
      ['expect(report.durationMs, `slow: ${report.durationMs}`).toBeLessThanOrEqual(350);', 'L2'],
      ['expect(p99Ms).lt(5);', 'L2'],
      ['const SCAN_MAX_MS = 150;\nassert.ok(scanMs < SCAN_MAX_MS);', 'L3'],
      ['const DIRTY_MEDIAN_MAX_MS = 5000;\nexpect(medianDirtyMs).toBeLessThan(DIRTY_MEDIAN_MAX_MS);', 'L3'],
      // A floor/limit-named constant is the same raw redline as a MAX constant.
      ['const LATENCY_FLOOR_MS = 1500;\nassert.ok(medianDirtyMs < LATENCY_FLOOR_MS);', 'L3'],
      ['const BUDGET_LIMIT_MS = 1200;\nexpect(scanMs).toBeLessThanOrEqual(BUDGET_LIMIT_MS);', 'L3'],
      // Every arm of a conditional ceiling is raw: the redline cannot hide in a ternary.
      ['assert.ok(medianDirtyMs < (process.env.CI ? 3000 : 1500));', 'L1'],
      ['expect(scanMs).toBeLessThan(ci ? 900 : 500);', 'L2'],
      // A hard-fail `if` is a pass/fail redline, in either written direction.
      ["if (medianDirtyMs > 1200) throw new Error('latency redline');", 'L1'],
      ['if (1200 < scanMs) process.exit(1);', 'L1'],
      ['if (scanMs >= 900) { throw new Error(`slow`); }', 'L1'],
      // Same redline written backwards, and a ceiling spelled as literal arithmetic:
      // both must still be caught, otherwise the gate is one rewrite away from blind.
      ['assert.ok(120 > scanMainMs);', 'L1'],
      ['assert.ok(30 * 1000 > cliMegaMs);', 'L1'],
      ['expect(guardMs).toBeLessThan(30 * 1000);', 'L2'],
      ['assert.ok(medianDirtyMs < 1.5e3);', 'L1'],
    ];
    for (const [source, rule] of positives) {
      const findings = scanSource('fixture.test.ts', source);
      expect(
        findings.map((finding) => finding.rule),
        `must flag ${rule}: ${source}`,
      ).toContain(rule);
      expect(findings.every((finding) => finding.file === 'fixture.test.ts' && finding.line >= 1)).toBe(
        true,
      );
    }
    // Multi-line assert reports the operator's own line, not the `assert.ok(` line.
    expect(scanSource('fixture.mjs', 'assert.ok(\n  cpMedianMs < 500,\n  `msg`,\n);')[0]?.line).toBe(2);
  });

  it('3. detector is precise — helpers, counts, byte caps, timeouts, diagnostics and messages stay legal', () => {
    const safeSources = [
      // Budget-wrapped ceilings, in both repo conventions.
      'assert.ok(cpMedianMs < machineBudget(40), `first=${cpFirstMs}ms`);',
      'expect(scanMainMs).toBeLessThan(evalMachineBudget(500));',
      'expect(scanWtMs).toBeLessThan(evalPerfBudget(250));',
      'expect(elapsedMs).toBeLessThan(harnessBudget(45000));',
      'const LIMIT_MS = perfBudget(3000);',
      // Raw baseline constant, but the value reaching the guard is budget-wrapped.
      'const SCAN_INDEX_CLEAN_MAX_MS = 150;\nconst scanBudgetMs = machineBudget(SCAN_INDEX_CLEAN_MAX_MS);\nassert.ok(cpMedianMs < scanBudgetMs);',
      'const RAW_MAX_MS = 150;\nassert.ok(scanMs < machineBudget(RAW_MAX_MS));',
      'const LATENCY_FLOOR_MS = 1500;\nassert.ok(medianDirtyMs < machineBudget(LATENCY_FLOOR_MS));',
      // A ternary is only raw when BOTH arms are raw; a budget-wrapped arm is adaptive.
      'assert.ok(medianDirtyMs < (process.env.CI ? machineBudget(3000) : 1500));',
      // Counts and byte caps: cardinalities do not scale with machine speed.
      'expect(snap.dirtyPaths.filter((p) => p.startsWith(`vendor/`)).length).toBeLessThanOrEqual(5_000);',
      'expect(scanBytes).toBeLessThanOrEqual(260);',
      'assert.ok(finalDirty.length >= 3);',
      'expect(entriesCount).toBeLessThan(10_000);',
      'assert.ok(linesScanned < 500);',
      // Negated matcher: asserting the measurement is NOT below a bound is not a redline.
      'expect(scanMs).not.toBeLessThan(5);',
      // Lower bounds are not the flaky shape.
      'assert.ok(elapsedMs >= 1);',
      // Soft diagnostics: printed, never a pass/fail guard.
      'if (cpFirstMs >= machineBudget(20)) { exposedBugs.push(`first`); }',
      'if (medianDirtyMs >= 1500) console.log(`slow: ${medianDirtyMs}`);',
      'console.log(`median=${medianDirtyMs.toFixed(1)}ms (expected < 1500ms)`);',
      // Timeouts / safety nets are not performance assertions.
      'it(`demo`, async () => {}, Math.round(harnessBudget(90000)));',
      'const opts = { testTimeout: 120000, timeout: 30_000 };',
      // Variable-vs-variable comparisons are not absolute redlines.
      'expect(scanMs).toBeLessThan(scanOtherMs);',
      'assert.ok(medianMs < p95Ms);',
      // Message text and comments mention bounds but are not code.
      'assert.ok(ok, `runtime must be < 20000ms on 2 vCPU`);',
      '// was: expect(elapsedSec).toBeLessThan(175)\nassert.ok(ok);',
    ];
    for (const source of safeSources) {
      expect(scanSource('fixture.test.ts', source), source).toEqual([]);
    }
  });
});