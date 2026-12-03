/**
 * V2-R7 lexical blind spots of the hollow-test probe `findDeadCodeOnlyTests` (NOT an AST parser; R6 residual list):
 * constant-false comparisons (`if (1 === 2)`, `if ('a' === 'b')`), `while (true) { break; … }`, `.each(…)` with an empty
 * table or followed by `.skip` / `.todo`, conditional registration (`if (x) it(…)`, `else { it(…) }`), and the
 * non-findings that must stay non-findings (live assertions, `if (true)`, loops, literals).
 */
import { describe, expect, it } from 'vitest';
import { findDeadCodeOnlyTests } from '../src/v2-primitives.js';

const FILE = 'tests/a.test.ts';
const HEAD = "import { describe, expect, it } from 'vitest';\n";
const probe = (body: string) => findDeadCodeOnlyTests(`${HEAD}${body}\n`, FILE);
const names = (body: string) => probe(body).map((f) => f.name);

describe('R7-4 constant-false guards (lexical)', () => {
  it('flags assertions that only run inside a constant-false comparison guard', () => {
    expect(probe("it('num', () => {\n  if (1 === 2) {\n    expect(1).toBe(2);\n  }\n});\n")).toMatchObject([{ line: 2, name: 'num', reason: 'only asserts inside dead code' }]);
    expect(names("it('str', () => {\n  if ('a' === 'b') {\n    expect(1).toBe(2);\n  }\n});\n")).toEqual(['str']);
    expect(names("it('ne', () => {\n  if (1 !== 1) {\n    expect(1).toBe(2);\n  }\n});\n")).toEqual(['ne']);
    expect(names("it('single', () => {\n  if (0) expect(1).toBe(2);\n  void 0;\n});\n")).toEqual(['single']);
    expect(names("it('ws', () => {\n  if (!true) {\n    expect(1).toBe(2);\n  }\n});\n")).toEqual(['ws']);
  });

  it('flags `while (true) { break; … }` whose first statement is `break`', () => {
    expect(names("it('loop', () => {\n  while (true) {\n    break;\n    expect(1).toBe(2);\n  }\n});\n")).toEqual(['loop']);
  });

  it('does not flag a live assertion outside the dead guard, or a loop that is not immediately broken', () => {
    expect(probe("it('live', () => {\n  if (1 === 2) {\n    expect(1).toBe(2);\n  }\n  expect(3).toBe(3);\n});\n")).toEqual([]);
    expect(probe("it('spin', () => {\n  while (true) {\n    expect(1).toBe(2);\n    break;\n  }\n});\n")).toEqual([]);
    expect(probe("it('notlit', () => {\n  if (x === 1) {\n    expect(1).toBe(2);\n  }\n});\n")).toEqual([]);
    expect(probe("it('truthy-empty-array', () => {\n  if ([]) {\n    expect(1).toBe(2);\n  }\n});\n")).toEqual([]);
  });
});

describe('R7-4 `.each` tables', () => {
  it('flags an empty `.each` table and `.each(…).skip` / `.todo`', () => {
    expect(probe("it.each([])('never', (n) => {\n  expect(n).toBe(1);\n});\n")).toMatchObject([{ name: 'never', reason: 'iterates an empty .each(…) table and never runs its body' }]);
    expect(probe("test.each([\n])('blank', () => {\n  expect(1).toBe(1);\n});\n")).toMatchObject([{ name: 'blank' }]);
    expect(probe("it.each([1, 2]).skip('off', (n) => {\n  expect(n).toBeGreaterThan(0);\n});\n")).toMatchObject([{ name: 'off', reason: 'is registered through .each(…).skip and never runs' }]);
    expect(probe("it.each([1, 2]).todo('later');\n")).toMatchObject([{ name: 'later' }]);
  });

  it('accepts a populated `.each` with live assertions, and still flags a hollow `.each` body', () => {
    expect(probe("describe('g', () => {\n  it.each([1, 2])('adds %i', (n) => {\n    expect(n).toBeGreaterThan(0);\n  });\n});\n")).toEqual([]);
    expect(names("it.each([1])('dead', (n) => {\n  if (1 === 2) {\n    expect(n).toBe(1);\n  }\n});\n")).toEqual(['dead']);
  });
});

describe('R7-4 conditional registration', () => {
  it('flags `it(` registered inside `if (<non-literal>)` / `else` / constant-false `if` blocks', () => {
    expect(probe("if (process.env.CI) it('ci', () => {\n  expect(1).toBe(1);\n});\n")).toMatchObject([{ name: 'ci', reason: 'is registered conditionally inside an `if (…)` block whose condition is not a literal' }]);
    expect(probe("describe('g', () => {\n  if (hasFixture) {\n    it('fixture', () => {\n      expect(1).toBe(1);\n    });\n  }\n});\n")).toMatchObject([{ name: 'fixture' }]);
    expect(probe("if (false) {\n  it('never', () => {\n    expect(1).toBe(1);\n  });\n}\n")).toMatchObject([{ name: 'never', reason: 'is registered inside a constant-false `if` block and never runs' }]);
    expect(probe("if (x) {\n  describe('a', () => {});\n} else {\n  it('else', () => {\n    expect(1).toBe(1);\n  });\n}\n")).toMatchObject([{ name: 'else' }]);
  });

  it('does not flag `if (true)` / loops / ordinary describe nesting / guards that closed earlier', () => {
    expect(probe("if (true) {\n  it('always', () => {\n    expect(1).toBe(1);\n  });\n}\n")).toEqual([]);
    expect(probe("for (const n of [1, 2]) {\n  it(`case ${n}`, () => {\n    expect(n).toBeGreaterThan(0);\n  });\n}\n")).toEqual([]);
    expect(probe("describe('g', () => {\n  it('plain', () => {\n    expect(1).toBe(1);\n  });\n});\n")).toEqual([]);
    expect(probe("it('after', () => {\n  if (x) {\n    return;\n  }\n  expect(1).toBe(1);\n});\n")).toEqual([]);
  });

  it('ignores test-shaped text inside string literals', () => {
    expect(probe("it('quotes', () => {\n  const s = \"it('fake', () => { if (1 === 2) { expect(1).toBe(2); } })\";\n  expect(s).toContain('fake');\n});\n")).toEqual([]);
  });

  it('only probes JS/TS test files', () => {
    expect(findDeadCodeOnlyTests("it('a', () => {\n  if (1 === 2) {\n    expect(1).toBe(2);\n  }\n});\n", 'tests/a.py')).toEqual([]);
  });
});
