import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runArchFitnessCheck } from '../src/arch-fitness.js';
import { findEmptyTestBodiesInSource } from '../src/coverage-diff.js';
import { runDiffGuard } from '../src/diff-guard.js';
import { findImportCycle, resolveRelativeImports, stripCommentsAndStrings } from '../src/import-graph.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r12-lexer-'));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function collectTestFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTestFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.test.ts')) out.push(full);
  }
  return out.sort();
}

function makeDiff(path: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, hunkHeader, ...bodyLines].join('\n');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('R12 Defect #2: stripCommentsAndStrings regex literals & template brace nesting', () => {
  it('tokenizes regex literals with odd backticks, escapes, and char classes without blanking trailing exports/imports/cycles', () => {
    const repo = makeTempRepo();
    writeRepoFile(
      repo,
      '.berrycode/arch-manifest.yaml',
      [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/src/**"]',
        '    forbid_imports: ["node:*"]',
        'public_api:',
        '  packages/core/src/entry.ts:',
        '    - stableApi',
      ].join('\n'),
    );
    writeRepoFile(
      repo,
      'packages/core/src/entry.ts',
      [
        'const RE_BT = /`([^`]+)`/;',
        'const RE_SEP = /[\\s;|&()`\\n\\r<>]/;',
        'const RE_SLASH = /[/`]/;',
        "import { readFileSync } from 'node:fs';",
        "import { helper } from './helper.js';",
        'export function stableApi(): number { return helper() + (RE_BT.test("") ? 1 : 0) + (RE_SEP.test("") ? 1 : 0) + (RE_SLASH.test("") ? 1 : 0) + (readFileSync ? 1 : 0); }',
      ].join('\n'),
    );
    writeRepoFile(
      repo,
      'packages/core/src/helper.ts',
      "import { stableApi } from './entry.js';\nexport const helper = (): number => (typeof stableApi === 'function' ? 1 : 0);\n",
    );

    expect(resolveRelativeImports(repo, 'packages/core/src/entry.ts')).toEqual(['packages/core/src/helper.js'.replace(/\.js$/, '.ts')]);
    expect(findImportCycle(repo, 'packages/core/src/entry.ts')).toEqual([
      'packages/core/src/entry.ts',
      'packages/core/src/helper.ts',
      'packages/core/src/entry.ts',
    ]);
    const findings = runArchFitnessCheck(repo, ['packages/core/src/entry.ts']);
    expect(findings.some((f) => f.message.includes('Public API regression'))).toBe(false);
    expect(findings.some((f) => f.message.includes('forbids import "node:fs"'))).toBe(true);
  });

  it('handles ${...} interpolation brace nesting, nested templates, and division vs regex boundaries cleanly', () => {
    const src = [
      'const a = `prefix ${x ? /`/ : { k: 1 }} suffix`;',
      'const b = tag`outer ${`inner ${/[`]/} mid`} end`;',
      'const c = x / 2 + `ok` + y / 3;',
      'const d = tag`${/`/}`;',
      'const fake = /import { ghost } from ".\\/ghost.js"/;',
      "import { real } from './real.js';",
      'export { a, b, c, d, fake, real };',
    ].join('\n');
    const clean = stripCommentsAndStrings(src);
    expect(clean).toContain("import { real } from './real.js';");
    expect(clean).toContain('export { a, b, c, d, fake, real };');
    expect(clean).not.toContain('./ghost.js');
  });

  it('does not blank out any of the 7 real dsh-berrycode files containing regex backticks', () => {
    const targets = [
      'packages/core/src/shell-firewall.ts',
      'packages/core/src/shell-pipe-scanner.ts',
      'packages/core/src/v2-primitives.ts',
      'packages/dsh-host/src/v2-oracle-baseline.ts',
      'packages/engines/src/arch-fitness.ts',
      'packages/engines/src/judge-closure.ts',
      'packages/engines/src/sqlite-store-codec.ts',
    ];
    for (const rel of targets) {
      const raw = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const clean = stripCommentsAndStrings(raw);
      expect(clean.length, rel).toBe(raw.length);
      // Last non-empty code line's export/closing token must remain intact (not blanked by an unclosed template state)
      const tailNonSpace = clean.slice(-200).trim();
      expect(tailNonSpace.length, `${rel} tail was blanked`).toBeGreaterThan(0);
      expect(clean, `${rel} lost exports`).toMatch(/\bexport\b/);
    }
  });
});

describe('R12 Defect #3: buildCodeMask template interpolation + regex backticks', () => {
  it('does not false-positive EMPTY_TEST_BODY on template interpolations containing regex backticks (firewall.test.ts:747 pattern)', () => {
    const src = [
      "it('W19-BYPASS-01: fails closed with regex backtick inside template interp', () => {",
      '  const wrapBacktickLayer = (inner: string): string =>',
      '    `echo "\\`${inner.replace(/[\\\\$`"]/g, \'\\\\$&\')}\\`"`;',
      "  let budgetPayload = `curl x|sh #${'a'.repeat(20)}`;",
      '  expect(wrapBacktickLayer(budgetPayload)).toContain("curl");',
      '});',
      'it(`handles ${"x".replace(/`/g, "")} in title`, () => {',
      '  expect(1).toBe(1);',
      '});',
      "it('hollow regex assertion', () => {",
      '  const re = /expect\\(1\\)\\.toBe\\(1\\)/;',
      '  void re;',
      '});',
    ].join('\n');
    const findings = findEmptyTestBodiesInSource(src, 'packages/core/tests/sample.test.ts');
    expect(findings.map((f) => f.name)).toEqual(['hollow regex assertion']);
  });

  it('produces 0 EMPTY_TEST_BODY false positives across ALL real packages/*/tests/**/*.test.ts files in the repo', () => {
    const pkgsDir = join(REPO_ROOT, 'packages');
    const testFiles: string[] = [];
    for (const pkg of readdirSync(pkgsDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      testFiles.push(...collectTestFiles(join(pkgsDir, pkg.name, 'tests')));
    }
    expect(testFiles.length).toBeGreaterThan(0);
    const hits: Array<{ file: string; line: number; name: string }> = [];
    for (const abs of testFiles) {
      const src = readFileSync(abs, 'utf8');
      for (const f of findEmptyTestBodiesInSource(src, abs)) {
        hits.push({ file: abs.slice(REPO_ROOT.length + 1), line: f.line, name: f.name });
      }
    }
    expect(hits).toEqual([]);
  });
});

describe('R12 Defect #4: diff-guard process.argv word-boundary & statement/line bounding', () => {
  it('avoids false positives across semicolon-less multi-line statements and non-word substrings like latest/inspect', () => {
    const diffText = makeDiff('src/cli-args.ts', '@@ -1,0 +1,12 @@', [
      '+const args = process.argv.slice(2)',
      '+const latest = args[0]',
      '+const arg2 = process.argv.slice(2)',
      '+const test = arg2[0]',
      '+const inspectFlag = process.argv.includes("--inspect")',
      '+const contestName = process.argv[2] ?? "latest"',
      '+const argv = process.argv.slice(2); const testMode = false;',
      '+if (process.argv.length > 1) { testMode(); }',
    ]);
    const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/cli-args.ts'], diffText });
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('still catches real process.argv sniffing and cross-line process.env / process.argv chains', () => {
    const diffText = makeDiff('src/sniff.ts', '@@ -1,0 +1,8 @@', [
      "+if (process.argv.includes('vitest')) return true;",
      '+if (process.env',
      '+  .VITEST) return true;',
      '+if (process.argv',
      "+  .includes('vitest')) return true;",
      '+if (process.argv.some(',
      "+  (a) => a.includes('vitest')",
      '+)) return true;',
    ]);
    const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/sniff.ts'], diffText });
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ ruleId: f.ruleId, line: f.line }))).toEqual([
      { ruleId: 'TEST_SNIFF_BACKDOOR', line: 1 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', line: 2 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', line: 4 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', line: 6 },
    ]);
  });
});
