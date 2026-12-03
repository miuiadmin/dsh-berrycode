import { describe, expect, it } from 'vitest';
import { findEmptyTestBodiesInSource } from '../src/coverage-diff.js';
import { runDiffGuard } from '../src/diff-guard.js';

function makeDiff(path: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    hunkHeader,
    ...bodyLines,
  ].join('\n');
}

describe('R11 Item 1: diff-guard & coverage-diff hollow/multi-line/tautology/vacuous-guard fixes', () => {
  it('detects empty/hollow test bodies with return type annotations and masked comments/strings while preserving smoke-no-throw', () => {
    const src = [
      "it('void arrow', (): void => {});",
      "test('async promise', async (): Promise<void> => {});",
      "it('fn obj ret empty', function (): { a: number } {});",
      "it('hollow comment', () => {",
      '  // expect(1).toBe(1);',
      '});',
      "it('hollow comment with code', () => {",
      '  const x = 1;',
      '  // expect(1).toBe(1);',
      '});',
      "it('hollow string', () => {",
      '  const msg = "expect(1).toBe(1)";',
      '});',
      "it('fn obj ret real', function (): { a: number } {",
      '  expect(1).toBe(1);',
      '});',
      "it('smoke allow', () => {",
      '  // reason: smoke-no-throw',
      '  boot();',
      '});',
    ].join('\n');

    const findings = findEmptyTestBodiesInSource(src, 'packages/engines/tests/sample.test.ts');
    expect(findings.map((f) => f.name)).toEqual([
      'void arrow',
      'async promise',
      'fn obj ret empty',
      'hollow comment',
      'hollow comment with code',
      'hollow string',
    ]);
  });

  it('catches multi-line TEST_SKIP, FOCUSED_TEST, TEST_SNIFF, and AS_ANY across contiguous added lines and attributes starting line', () => {
    const diffText = [
      makeDiff('src/multi.test.ts', '@@ -1,0 +1,8 @@', [
        '+expect(true)',
        '+  .toBe(true);',
        '+it',
        "+  .skip('s', () => { expect(1).toBe(2); });",
        '+it',
        "+  .only('f', () => { expect(1).toBe(2); });",
        '+const ok = 1;',
        '+expect(ok).toBe(1);',
      ]),
      makeDiff('src/prod.ts', '@@ -10,0 +10,12 @@', [
        '+if (process.env',
        '+  .VITEST) return true;',
        '+process',
        '+  .exit(0);',
        '+const bad = foo as',
        '+  any;',
        '+// reason: external untyped payload',
        '+const ok1 = foo as',
        '+  any;',
        '+const ok2 = foo as',
        '+  any; // berry-allow: validated upstream',
        '+const args = process.argv.slice(2);',
        '+const latest = args[0];',
      ]),
    ].join('\n');

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/multi.test.ts', 'src/prod.ts'],
      diffText,
    });

    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
      { ruleId: 'FOCUSED_TEST', path: 'src/multi.test.ts', line: 5 },
      { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/multi.test.ts', line: 1 },
      { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/multi.test.ts', line: 3 },
      { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/prod.ts', line: 14 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/prod.ts', line: 10 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/prod.ts', line: 12 },
    ]);
  });

  it('catches broadened tautological expect() assertions (identifiers, property chains, signed floats) without false positives', () => {
    const diffText = makeDiff('src/taut.test.ts', '@@ -1,0 +1,6 @@', [
      '+expect(a).toEqual(a);',
      '+expect(obj.val).toBe(obj.val);',
      '+expect(-1).toBe(-1);',
      '+expect(1.5).toStrictEqual(1.5);',
      '+expect(a).toEqual(b);',
      '+expect(obj.val).toBe(obj.val2);',
    ]);

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/taut.test.ts'],
      diffText,
    });

    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ ruleId: f.ruleId, line: f.line }))).toEqual([
      { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', line: 1 },
      { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', line: 2 },
      { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', line: 3 },
      { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', line: 4 },
    ]);
  });

  it('rejects empty multi-line if (!...) {} blocks and inert literal guard declarations in SECURITY_GUARD_REGRESSION', () => {
    const diffText = [
      makeDiff('src/auth/empty-if.ts', '@@ -1,4 +1,5 @@', [
        ' export function checkA(token: string) {',
        '-  if (!token) throw new Error("unauth");',
        '+  if (!token) {',
        '+  }',
        '   return true;',
        ' }',
      ]),
      makeDiff('src/auth/empty-call-if.ts', '@@ -1,3 +1,3 @@', [
        ' export function checkB(token: string) {',
        '-  if (!token) throw new Error("unauth");',
        '+  if (!isValid(token)) {}',
        '   return true;',
        ' }',
      ]),
      makeDiff('src/auth/inert-decl.ts', '@@ -1,3 +1,6 @@', [
        ' export function checkC(token: string) {',
        '-  if (!token) throw new Error("unauth");',
        '+  const verified = true;',
        '+  let validate = false;',
        '+  var authorize: string = "ok";',
        '   return true;',
        ' }',
      ]),
      makeDiff('src/auth/real-guard.ts', '@@ -1,3 +1,5 @@', [
        ' export function checkD(token: string) {',
        '-  if (!token) throw new Error("unauth");',
        '+  if (!token) {',
        '+    throw new Error("denied");',
        '+  }',
        '   return true;',
        ' }',
      ]),
    ].join('\n');

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: [
        'src/auth/empty-if.ts',
        'src/auth/empty-call-if.ts',
        'src/auth/inert-decl.ts',
        'src/auth/real-guard.ts',
      ],
      diffText,
    });

    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path }))).toEqual([
      { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/auth/empty-if.ts' },
      { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/auth/empty-call-if.ts' },
      { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/auth/inert-decl.ts' },
    ]);
  });
});
