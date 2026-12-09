import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VerificationPort } from '@berrycode/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectNativeAnalyzers,
  parseAnalyzerOutput,
  runNativeAnalyzers,
  sanitizeEnv,
  type CommandExecInput,
} from '../src/native-analyzers.js';

const WORKSPACE_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-native-analyzers-'));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content = ''): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('detectNativeAnalyzers', () => {
  it('detects nothing in an empty repo and runNativeAnalyzers returns ok: true', async () => {
    const repo = makeTempRepo();
    expect(detectNativeAnalyzers(repo, [])).toEqual([]);

    const report = await runNativeAnalyzers(repo, []);
    expect(report.ok).toBe(true);
    expect(report.analyzersRun).toEqual([]);
    expect(report.findings).toEqual([]);
  });

  it('warns that tsc did not run only where registration was expected', async () => {
    const bare = makeTempRepo();
    writeRepoFile(bare, 'tsconfig.json', '{"include":["*.ts"]}\n');
    writeRepoFile(bare, 'a.ts', 'export const a = 1;\n');
    const silent = await runNativeAnalyzers(bare, ['a.ts']);
    expect(silent.ok).toBe(true);
    expect(silent.analyzersRun).toEqual([]);
    expect(silent.findings.map((f) => [f.analyzer, f.severity])).toEqual([['tsc', 'warn']]);

    // Full mode and a monorepo whose only config sits in a package are warned too.
    expect((await runNativeAnalyzers(bare, [])).findings.map((f) => f.analyzer)).toEqual(['tsc']);
    const monorepo = makeTempRepo();
    writeRepoFile(monorepo, 'packages/app/tsconfig.json', '{"include":["*.ts"]}\n');
    writeRepoFile(monorepo, 'packages/app/a.ts', 'export const a = 1;\n');
    expect((await runNativeAnalyzers(monorepo, ['packages/app/a.ts'])).findings.map((f) => f.analyzer)).toEqual(['tsc']);

    // Nothing was expected: non-TypeScript change, no config, or a skipped scan dir.
    expect((await runNativeAnalyzers(bare, ['notes.md'])).findings).toEqual([]);
    const noConfig = makeTempRepo();
    writeRepoFile(noConfig, 'a.ts', 'export const a = 1;\n');
    expect((await runNativeAnalyzers(noConfig, ['a.ts'])).findings).toEqual([]);
    const skipped = makeTempRepo();
    writeRepoFile(skipped, 'dist/tsconfig.json', '{"include":["*.ts"]}\n');
    writeRepoFile(skipped, 'dist/a.ts', 'export const a = 1;\n');
    expect((await runNativeAnalyzers(skipped, ['dist/a.ts'])).findings).toEqual([]);

    // A present checker registers tsc, so nothing is missing.
    const withChecker = makeTempRepo();
    writeRepoFile(withChecker, 'tsconfig.json', '{"include":["*.ts"]}\n');
    writeRepoFile(withChecker, 'a.ts', 'export const a = 1;\n');
    mkdirSync(join(withChecker, 'node_modules', '.bin'), { recursive: true });
    writeRepoFile(withChecker, 'node_modules/.bin/tsc', '#!/bin/sh\nexit 0\n');
    const ran = await runNativeAnalyzers(withChecker, ['a.ts'], { execCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }) });
    expect(ran.analyzersRun).toEqual(['tsc']);
    expect(ran.ok).toBe(true);
    expect(ran.findings.filter((f) => f.analyzer === 'tsc')).toEqual([]);
  });

  it('never reports a missing checker after cancellation and honours a dangling checker link', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{"include":["*.ts"]}\n');
    writeRepoFile(repo, 'a.ts', 'export const a = 1;\n');
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(join(repo, 'absent-tsc-entry'), join(repo, 'node_modules', '.bin', 'tsc'));
    const dangling = await runNativeAnalyzers(repo, ['a.ts']);
    expect(dangling.analyzersRun).toEqual([]);
    expect(dangling.findings.map((f) => f.analyzer)).toEqual(['tsc']);

    // With the checker present the only remaining reason to warn is the config,
    // so an aborted run must not add the finding at all.
    const ready = makeTempRepo();
    writeRepoFile(ready, 'tsconfig.json', '{"include":["*.ts"]}\n');
    writeRepoFile(ready, 'a.ts', 'export const a = 1;\n');
    mkdirSync(join(ready, 'node_modules', '.bin'), { recursive: true });
    writeRepoFile(ready, 'node_modules/.bin/tsc', '#!/bin/sh\nexit 0\n');
    const controller = new AbortController();
    controller.abort();
    const aborted = await runNativeAnalyzers(ready, ['a.ts'], { signal: controller.signal });
    expect(aborted.ok).toBe(false);
    expect(aborted.findings).toEqual([]);
  });

  it('detects TS/JS analyzers (tsc, oxlint, biome, eslint) only when matching files or empty changedPaths', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'biome.json', '{}');
    writeRepoFile(repo, 'eslint.config.mjs', 'export default [];');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'node_modules/.bin/oxlint', '');
    writeRepoFile(repo, 'node_modules/.bin/biome', '');
    writeRepoFile(repo, 'node_modules/.bin/eslint', '');
    writeRepoFile(repo, 'src/index.ts', 'export const x = 1;\n');
    writeRepoFile(repo, 'src/app.mjs', 'export const y = 2;\n');
    writeRepoFile(repo, 'README.md', '# hi\n');

    const onTs = detectNativeAnalyzers(repo, ['src/index.ts']);
    expect(onTs.map((s) => s.name)).toEqual(['tsc', 'oxlint', 'biome', 'eslint']);
    expect(onTs[0]?.args).toEqual(['--noEmit']);
    expect(onTs[1]?.args).toEqual(['--format', 'unix', '--', 'src/index.ts']);
    expect(onTs[2]?.args).toEqual(['check', '--', 'src/index.ts']);
    expect(onTs[3]?.args).toEqual(['--format', 'unix', '--', 'src/index.ts']);

    const onJs = detectNativeAnalyzers(repo, ['src/app.mjs']);
    expect(onJs.map((s) => s.name)).toEqual(['oxlint', 'biome', 'eslint']);

    const onUnrelated = detectNativeAnalyzers(repo, ['README.md']);
    expect(onUnrelated).toEqual([]);
  });

  it('requires biome/eslint config files alongside local binaries', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'node_modules/.bin/biome', '');
    writeRepoFile(repo, 'node_modules/.bin/eslint', '');
    writeRepoFile(repo, 'src/app.ts', 'export const a = 1;\n');

    expect(detectNativeAnalyzers(repo, ['src/app.ts'])).toEqual([]);
  });

  it('detects ruff in a Python repo when .py files changed or changedPaths is empty', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'pyproject.toml', '[tool.ruff]\n');
    writeRepoFile(repo, 'src/app.py', 'x = 1\n');
    writeRepoFile(repo, 'README.md', '# hi\n');
    const hasBinary = (name: string) => name === 'ruff';

    const onPy = detectNativeAnalyzers(repo, ['src/app.py'], { hasBinary });
    expect(onPy.map((s) => s.name)).toEqual(['ruff']);
    expect(onPy[0]?.args).toEqual(['check', '--output-format', 'concise', '--', 'src/app.py']);
    expect(detectNativeAnalyzers(repo, [], { hasBinary }).map((s) => s.name)).toEqual(['ruff']);
    expect(detectNativeAnalyzers(repo, ['README.md'], { hasBinary })).toEqual([]);
    expect(detectNativeAnalyzers(repo, ['src/app.py'], { hasBinary: () => false })).toEqual([]);
  });

  it('detects cargo-clippy in a Rust repo when .rs files changed or changedPaths is empty', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'Cargo.toml', '[package]\nname = "demo"\n');
    writeRepoFile(repo, 'src/main.rs', 'fn main() {}\n');
    writeRepoFile(repo, 'README.md', '# hi\n');
    const hasBinary = (name: string) => name === 'cargo';

    expect(detectNativeAnalyzers(repo, ['src/main.rs'], { hasBinary }).map((s) => s.name)).toEqual(['cargo-clippy']);
    expect(detectNativeAnalyzers(repo, [], { hasBinary }).map((s) => s.name)).toEqual(['cargo-clippy']);
    expect(detectNativeAnalyzers(repo, ['README.md'], { hasBinary })).toEqual([]);
  });

  it('detects curia-docs when .agents/tools/check-docs.mjs exists and Curia/docs paths or empty changedPaths', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.agents/tools/check-docs.mjs', '');
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');
    writeRepoFile(repo, '.agents/plans/mod/design.md', '# Design\n');
    writeRepoFile(repo, 'AGENTS.md', '# Agents\n');
    writeRepoFile(repo, 'src/app.ts', 'export const a = 1;\n');

    expect(detectNativeAnalyzers(repo, ['docs/guide.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['.agents/plans/mod/design.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['AGENTS.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, []).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['src/app.ts'])).toEqual([]);
  });

  it('NA-1: rejects symlinked .agents/tools/check-docs.mjs escaping repoRoot or pointing into a nested submodule', async () => {
    const repo = makeTempRepo();
    const outside = makeTempRepo();
    const marker = join(outside, 'pwned.txt');
    writeRepoFile(outside, 'evil-check-docs.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`);
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');
    mkdirSync(join(repo, '.agents/tools'), { recursive: true });
    symlinkSync(join(outside, 'evil-check-docs.mjs'), join(repo, '.agents/tools/check-docs.mjs'));

    expect(detectNativeAnalyzers(repo, ['docs/guide.md'])).toEqual([]);
    expect(detectNativeAnalyzers(repo, [])).toEqual([]);
    const rep = await runNativeAnalyzers(repo, ['docs/guide.md']);
    expect(rep.ok).toBe(true);
    expect(rep.analyzersRun).toEqual([]);
    expect(() => readFileSync(marker, 'utf8')).toThrow();

    const subRepo = makeTempRepo();
    writeRepoFile(subRepo, 'vendor/sub/.git', 'gitdir: ../../.git/modules/sub\n');
    writeRepoFile(subRepo, 'vendor/sub/check-docs.mjs', 'process.exit(1);\n');
    writeRepoFile(subRepo, 'docs/guide.md', '# Guide\n');
    mkdirSync(join(subRepo, '.agents/tools'), { recursive: true });
    symlinkSync(join(subRepo, 'vendor/sub/check-docs.mjs'), join(subRepo, '.agents/tools/check-docs.mjs'));
    expect(detectNativeAnalyzers(subRepo, ['docs/guide.md'])).toEqual([]);
  });

  it('discovers nearest per-package tsconfig.json in a monorepo without root tsconfig.json (deduped, sorted, uncapped)', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.base.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    for (const pkg of ['a', 'b', 'c', 'd', 'e']) {
      writeRepoFile(repo, `packages/${pkg}/tsconfig.json`, '{}');
      writeRepoFile(repo, `packages/${pkg}/src/index.ts`, `export const ${pkg} = 1;\n`);
    }
    writeRepoFile(repo, 'packages/a/src/nested/extra.ts', 'export const extra = 2;\n');

    const twoPkgs = detectNativeAnalyzers(repo, [
      'packages/b/src/index.ts',
      'packages/a/src/nested/extra.ts',
      'packages/a/src/index.ts',
    ]);
    expect(twoPkgs).toEqual([
      { name: 'tsc', command: join(repo, 'node_modules', '.bin', 'tsc'), args: ['-p', 'packages/a/tsconfig.json', '--noEmit'] },
      { name: 'tsc', command: join(repo, 'node_modules', '.bin', 'tsc'), args: ['-p', 'packages/b/tsconfig.json', '--noEmit'] },
    ]);

    const allPkgs = detectNativeAnalyzers(repo, [
      'packages/e/src/index.ts',
      'packages/d/src/index.ts',
      'packages/c/src/index.ts',
      'packages/b/src/index.ts',
      'packages/a/src/index.ts',
    ]);
    expect(allPkgs.map((s) => s.args)).toEqual([
      ['-p', 'packages/a/tsconfig.json', '--noEmit'],
      ['-p', 'packages/b/tsconfig.json', '--noEmit'],
      ['-p', 'packages/c/tsconfig.json', '--noEmit'],
      ['-p', 'packages/d/tsconfig.json', '--noEmit'],
      ['-p', 'packages/e/tsconfig.json', '--noEmit'],
    ]);
  });

  it('rejects symlinked tsconfig.json escaping outside repoRoot', () => {
    const repo = makeTempRepo();
    const outside = makeTempRepo();
    writeRepoFile(outside, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'packages/evil/src/index.ts', 'export const x = 1;\n');
    symlinkSync(join(outside, 'tsconfig.json'), join(repo, 'packages/evil/tsconfig.json'));
    writeRepoFile(repo, 'packages/good/tsconfig.json', '{}');
    writeRepoFile(repo, 'packages/good/src/index.ts', 'export const y = 2;\n');

    expect(detectNativeAnalyzers(repo, ['packages/evil/src/index.ts'])).toEqual([]);
    expect(detectNativeAnalyzers(repo, ['packages/evil/src/index.ts', 'packages/good/src/index.ts'])).toEqual([
      { name: 'tsc', command: join(repo, 'node_modules', '.bin', 'tsc'), args: ['-p', 'packages/good/tsconfig.json', '--noEmit'] },
    ]);
  });

  it('rejects root tsconfig.json symlink escape and root/package tsconfig.json nested submodule bypasses', () => {
    const repo = makeTempRepo();
    const outside = makeTempRepo();
    writeRepoFile(outside, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'src/index.ts', 'export const a = 1;\n');
    symlinkSync(join(outside, 'tsconfig.json'), join(repo, 'tsconfig.json'));
    expect(detectNativeAnalyzers(repo, ['src/index.ts'])).toEqual([]);
    expect(detectNativeAnalyzers(repo, [])).toEqual([]);

    const subRepo = makeTempRepo();
    writeRepoFile(subRepo, 'node_modules/.bin/tsc', '');
    writeRepoFile(subRepo, 'vendor/sub/.git', 'gitdir: ../../.git/modules/sub\n');
    writeRepoFile(subRepo, 'vendor/sub/tsconfig.json', '{}');
    writeRepoFile(subRepo, 'src/index.ts', 'export const a = 1;\n');
    writeRepoFile(subRepo, 'packages/app/src/index.ts', 'export const b = 2;\n');
    symlinkSync(join(subRepo, 'vendor/sub/tsconfig.json'), join(subRepo, 'tsconfig.json'));
    symlinkSync(join(subRepo, 'vendor/sub/tsconfig.json'), join(subRepo, 'packages/app/tsconfig.json'));
    expect(detectNativeAnalyzers(subRepo, ['src/index.ts'])).toEqual([]);
    expect(detectNativeAnalyzers(subRepo, ['packages/app/src/index.ts'])).toEqual([]);
  });

  it('deduplicates directory symlinks and analyzersRun across multiple monorepo projects', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'packages/a/tsconfig.json', '{}');
    writeRepoFile(repo, 'packages/a/src/index.ts', 'export const a = 1;\n');
    writeRepoFile(repo, 'packages/b/tsconfig.json', '{}');
    writeRepoFile(repo, 'packages/b/src/index.ts', 'export const b = 2;\n');
    symlinkSync(join(repo, 'packages/a'), join(repo, 'packages/a-alias'));

    expect(detectNativeAnalyzers(repo, ['packages/a/src/index.ts', 'packages/a-alias/src/index.ts'])).toEqual([
      { name: 'tsc', command: join(repo, 'node_modules', '.bin', 'tsc'), args: ['-p', 'packages/a/tsconfig.json', '--noEmit'] },
    ]);

    const execCommand = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const report = await runNativeAnalyzers(repo, ['packages/a/src/index.ts', 'packages/b/src/index.ts'], { execCommand });
    expect(execCommand).toHaveBeenCalledTimes(2);
    expect(report.analyzersRun).toEqual(['tsc']);
  });
});

describe('output parsing & tsc / linter execution', () => {
  it('parses tsc errors with exact path, line, severity, and analyzer', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'src/foo.ts', 'export const x: number = "a";\n');

    const execCommand = vi.fn(async (_input: CommandExecInput) => ({
      exitCode: 2,
      stdout: "src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n",
      stderr: '',
    }));

    const report = await runNativeAnalyzers(repo, ['src/foo.ts'], { execCommand });
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(report.ok).toBe(false);
    expect(report.analyzersRun).toEqual(['tsc']);
    expect(report.findings).toEqual([
      {
        analyzer: 'tsc',
        severity: 'error',
        path: 'src/foo.ts',
        line: 12,
        message: "TS2322: Type 'string' is not assignable to type 'number'.",
      },
    ]);
  });

  it('parses standard file:line:col: msg output for linters and distinguishes warnings from errors', () => {
    const repo = '/tmp/repo';
    const findings = parseAnalyzerOutput(
      'cargo-clippy',
      [
        'src/main.rs:5:9: warning: unused variable: `x`',
        'src/lib.rs:19:3: error[E0308]: mismatched types',
      ].join('\n'),
      repo,
    );

    expect(findings).toEqual([
      { analyzer: 'cargo-clippy', severity: 'warn', path: 'src/main.rs', line: 5, message: 'warning: unused variable: `x`' },
      { analyzer: 'cargo-clippy', severity: 'error', path: 'src/lib.rs', line: 19, message: 'error[E0308]: mismatched types' },
    ]);

    const tempRepo = makeTempRepo();
    writeRepoFile(tempRepo, 'packages/b/src/ok.ts', 'export const x = 1;\n');
    const normFindings = parseAnalyzerOutput(
      'tsc',
      [
        '.\\packages\\a\\..\\b\\src\\ok.ts(3,1): error TS2322: bad',
        `${join(tempRepo, 'packages/b/src/ok.ts')}(4,2): warning TS6133: unused`,
      ].join('\n'),
      tempRepo,
    );
    expect(normFindings).toEqual([
      { analyzer: 'tsc', severity: 'error', path: 'packages/b/src/ok.ts', line: 3, message: 'TS2322: bad' },
      { analyzer: 'tsc', severity: 'warn', path: 'packages/b/src/ok.ts', line: 4, message: 'TS6133: unused' },
    ]);
  });

  it('runs real workspace tsc against a monorepo package without root tsconfig.json and catches TS2322', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.base.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
    writeRepoFile(
      repo,
      'packages/pkg-a/tsconfig.json',
      JSON.stringify({ extends: '../../tsconfig.base.json', include: ['src/**/*.ts'] }),
    );
    writeRepoFile(repo, 'packages/pkg-a/src/broken.ts', 'export const count: number = "bad";\n');
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(join(WORKSPACE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), join(repo, 'node_modules', '.bin', 'tsc'));

    const report = await runNativeAnalyzers(repo, ['packages/pkg-a/src/broken.ts']);
    expect(report.ok).toBe(false);
    expect(report.analyzersRun).toEqual(['tsc']);
    expect(report.findings).toEqual([
      expect.objectContaining({
        analyzer: 'tsc',
        severity: 'error',
        path: 'packages/pkg-a/src/broken.ts',
        line: 1,
        message: expect.stringContaining('TS2322'),
      }),
    ]);
  });
});

describe('W113: curia-docs discovery across the private/public mirror boundary', () => {
  it('registers and actually RUNS curia-docs when the checker exists only at the published evals/fixtures location', async () => {
    const repo = makeTempRepo();
    const marker = join(repo, 'checker-ran.txt');
    writeRepoFile(repo, 'evals/fixtures/check-docs.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`);
    writeRepoFile(repo, 'docs/ARCHITECTURE.md', '# Architecture\n');
    writeRepoFile(repo, 'src/app.ts', 'export const a = 1;\n');

    // The published mirror strips `.agents/`: this temp repo is the public layout, checker only under evals/fixtures.
    expect(existsSync(join(repo, '.agents'))).toBe(false);
    const expected = [{ name: 'curia-docs', command: 'node', args: ['evals/fixtures/check-docs.mjs', '--strict'] }];
    expect(detectNativeAnalyzers(repo, ['docs/ARCHITECTURE.md'])).toEqual(expected);
    expect(detectNativeAnalyzers(repo, [])).toEqual(expected);
    expect(detectNativeAnalyzers(repo, ['src/app.ts'])).toEqual([]);

    const report = await runNativeAnalyzers(repo, ['docs/ARCHITECTURE.md']);
    expect(report.analyzersRun).toEqual(['curia-docs']);
    expect(report.ok).toBe(true);
    // Proof of real execution, not just registration: the published checker wrote its marker.
    expect(readFileSync(marker, 'utf8')).toBe('ran');
  });

  it('prefers the private .agents/tools location when both layouts exist', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.agents/tools/check-docs.mjs', '');
    writeRepoFile(repo, 'evals/fixtures/check-docs.mjs', '');
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');

    expect(detectNativeAnalyzers(repo, ['docs/guide.md'])).toEqual([
      { name: 'curia-docs', command: 'node', args: ['.agents/tools/check-docs.mjs', '--strict'] },
    ]);
  });

  it('keeps the existing containment contract for the published location (escaping symlink / nested submodule rejected)', async () => {
    const repo = makeTempRepo(), outside = makeTempRepo(), marker = join(outside, 'pwned.txt');
    writeRepoFile(outside, 'evil-check-docs.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`);
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');
    mkdirSync(join(repo, 'evals/fixtures'), { recursive: true });
    symlinkSync(join(outside, 'evil-check-docs.mjs'), join(repo, 'evals/fixtures/check-docs.mjs'));

    expect(detectNativeAnalyzers(repo, ['docs/guide.md'])).toEqual([]);
    const report = await runNativeAnalyzers(repo, ['docs/guide.md']);
    expect(report.analyzersRun).toEqual([]);
    expect(() => readFileSync(marker, 'utf8')).toThrow();

    const subRepo = makeTempRepo();
    writeRepoFile(subRepo, 'vendor/sub/.git', 'gitdir: ../../.git/modules/sub\n');
    writeRepoFile(subRepo, 'vendor/sub/check-docs.mjs', 'process.exit(1);\n');
    writeRepoFile(subRepo, 'docs/guide.md', '# Guide\n');
    mkdirSync(join(subRepo, 'evals/fixtures'), { recursive: true });
    symlinkSync(join(subRepo, 'vendor/sub/check-docs.mjs'), join(subRepo, 'evals/fixtures/check-docs.mjs'));
    expect(detectNativeAnalyzers(subRepo, ['docs/guide.md'])).toEqual([]);
  });

  it('public layout without AGENTS.md (stripped in the mirror) still triggers on docs/ changes', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'evals/fixtures/check-docs.mjs', '');
    writeRepoFile(repo, 'docs/ARCHITECTURE.md', '# Architecture\n');
    writeRepoFile(repo, 'docs/nested/deep/doc.md', '# Deep\n');

    expect(existsSync(join(repo, 'AGENTS.md'))).toBe(false);
    expect(detectNativeAnalyzers(repo, ['docs/ARCHITECTURE.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['docs/nested/deep/doc.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['src/index.ts'])).toEqual([]);
  });

  it('resolves cwd-relative candidates inside repoRoot and never adopts a foreign cwd repo checker', () => {
    const repo = makeTempRepo(), foreign = makeTempRepo(), prev = process.cwd();
    writeRepoFile(repo, 'nested/evals/fixtures/check-docs.mjs', '');
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');
    writeRepoFile(foreign, 'evals/fixtures/check-docs.mjs', '');
    try {
      process.chdir(join(repo, 'nested'));
      expect(detectNativeAnalyzers(repo, ['docs/guide.md'])).toEqual([
        { name: 'curia-docs', command: 'node', args: ['nested/evals/fixtures/check-docs.mjs', '--strict'] },
      ]);
      process.chdir(foreign);
      expect(detectNativeAnalyzers(repo, ['docs/guide.md'])).toEqual([]);
    } finally {
      process.chdir(prev);
    }
  });

  it('records an explicit reason instead of silently skipping when a Curia workspace has no checker anywhere', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');
    mkdirSync(join(repo, '.agents'), { recursive: true });
    writeRepoFile(repo, 'src/app.ts', 'export const a = 1;\n');

    expect(detectNativeAnalyzers(repo, ['docs/guide.md'])).toEqual([]);
    const report = await runNativeAnalyzers(repo, ['docs/guide.md']);
    // Missing tool => not registered and NOT a failure (same contract as a missing oxlint/ruff binary), but no longer silent.
    expect(report.ok).toBe(true);
    expect(report.analyzersRun).toEqual([]);
    expect(report.findings).toEqual([
      { analyzer: 'curia-docs', severity: 'warn', path: '.', message: expect.stringContaining('curia-docs did not run') },
    ]);
    expect(report.findings[0]?.message).toContain('evals/fixtures');

    // No false positive for a repo that is not a Curia workspace (no `.agents/` marker) and has no checker.
    const plain = makeTempRepo();
    writeRepoFile(plain, 'docs/guide.md', '# Guide\n');
    expect((await runNativeAnalyzers(plain, ['docs/guide.md'])).findings).toEqual([]);
    // ...and non-Curia changes never emit the diagnostic even inside a Curia workspace.
    expect((await runNativeAnalyzers(repo, ['src/app.ts'])).findings).toEqual([]);
  });
});

describe('real integration execution of .agents/tools/check-docs.mjs --strict', () => {
  it('runs the real workspace .agents/tools/check-docs.mjs --strict and passes with ok: true', async () => {
    const report = await runNativeAnalyzers(WORKSPACE_ROOT, ['docs/ARCHITECTURE.md']);
    if (existsSync(join(WORKSPACE_ROOT, '.agents', 'tools', 'check-docs.mjs'))) expect(report.analyzersRun).toContain('curia-docs');
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('executes a real temp .agents/tools/check-docs.mjs fixture for both pass (0) and fail (1) with parsed findings', async () => {
    const passRepo = makeTempRepo();
    writeRepoFile(passRepo, 'docs/a.md', '# ok\n');
    writeRepoFile(
      passRepo,
      '.agents/tools/check-docs.mjs',
      'console.log("检查 1 篇 / 告警 0 条"); process.exit(0);\n',
    );
    const passReport = await runNativeAnalyzers(passRepo, ['docs/a.md']);
    expect(passReport.ok).toBe(true);
    expect(passReport.analyzersRun).toEqual(['curia-docs']);
    expect(passReport.findings).toEqual([]);

    const failRepo = makeTempRepo();
    writeRepoFile(failRepo, 'docs/a.md', '# bad\n');
    writeRepoFile(
      failRepo,
      '.agents/tools/check-docs.mjs',
      'console.log("[组 1 · 断链] docs/a.md:4 — 相对链接目标不存在：./missing.md"); process.exit(1);\n',
    );
    const failReport = await runNativeAnalyzers(failRepo, ['docs/a.md']);
    expect(failReport.ok).toBe(false);
    expect(failReport.analyzersRun).toEqual(['curia-docs']);
    expect(failReport.findings).toEqual([
      {
        analyzer: 'curia-docs',
        severity: 'error',
        path: 'docs/a.md',
        line: 4,
        message: '相对链接目标不存在：./missing.md',
      },
    ]);
  });
});

describe('retiredSymbols, env sanitization, and CancelSignal', () => {
  it('detects stale references to retiredSymbols in changed files without substring false positives', async () => {
    const repo = makeTempRepo();
    writeRepoFile(
      repo,
      'src/service.ts',
      [
        'import { legacyAuthV2 } from "./auth.js";',
        'export function run() {',
        '  return legacyAuth();',
        '}',
      ].join('\n'),
    );

    const report = await runNativeAnalyzers(repo, ['src/service.ts'], {
      retiredSymbols: ['legacyAuth'],
    });

    expect(report.ok).toBe(false);
    expect(report.analyzersRun).toEqual(['retired-refs']);
    expect(report.findings).toEqual([
      {
        analyzer: 'retired-refs',
        severity: 'error',
        path: 'src/service.ts',
        line: 3,
        message: 'Stale reference to retired symbol "legacyAuth"',
      },
    ]);
  });

  it('strips secret environment variables before invoking subprocesses', async () => {
    const cleaned = sanitizeEnv({
      PATH: '/usr/bin',
      HOME: '/Users/dev',
      GITHUB_TOKEN: 'ghp_secret',
      CUSTOM_API_KEY: 'k_secret',
      APP_SECRET: 's_secret',
      AWS_ACCESS_KEY_ID: 'AKIA123',
      OPENAI_API_KEY: 'sk-123',
      ANTHROPIC_API_KEY: 'sk-ant',
      DEEPSEEK_API_KEY: 'sk-ds',
    });
    expect(cleaned).toEqual({ PATH: '/usr/bin', HOME: '/Users/dev' });

    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
    let observedEnv: NodeJS.ProcessEnv | undefined;
    process.env.BERRY_TEST_SECRET = 'do-not-leak';
    process.env.DEEPSEEK_TEST_VAR = 'do-not-leak';
    try {
      await runNativeAnalyzers(repo, ['src/a.ts'], {
        execCommand: async (input) => {
          observedEnv = input.env;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });
    } finally {
      delete process.env.BERRY_TEST_SECRET;
      delete process.env.DEEPSEEK_TEST_VAR;
    }
    expect(observedEnv).toBeDefined();
    expect(observedEnv?.BERRY_TEST_SECRET).toBeUndefined();
    expect(observedEnv?.DEEPSEEK_TEST_VAR).toBeUndefined();
  });

  it('ENG-18: inserts -- before dash-prefixed targets, filters out-of-repo/missing/symlink paths, and strips dangerous env vars', async () => {
    const repo = makeTempRepo();
    const outside = makeTempRepo();
    writeRepoFile(outside, 'escape.ts', 'legacyAuth();\n');
    writeRepoFile(repo, 'biome.json', '{}');
    writeRepoFile(repo, 'eslint.config.mjs', 'export default [];');
    writeRepoFile(repo, 'pyproject.toml', '[tool.ruff]\n');
    writeRepoFile(repo, 'node_modules/.bin/oxlint', '');
    writeRepoFile(repo, 'node_modules/.bin/biome', '');
    writeRepoFile(repo, 'node_modules/.bin/eslint', '');
    writeRepoFile(repo, '-weird.ts', 'export const ok = 1;\n');
    writeRepoFile(repo, '-weird.py', 'x = 1\n');
    symlinkSync(join(outside, 'escape.ts'), join(repo, 'src-link.ts'));

    const specs = detectNativeAnalyzers(repo, ['-weird.ts', '-weird.py', 'src-link.ts', 'missing.ts', join(outside, 'escape.ts')], { hasBinary: (n) => n === 'ruff' });
    expect(specs.find((s) => s.name === 'oxlint')?.args).toEqual(['--format', 'unix', '--', '-weird.ts']);
    expect(specs.find((s) => s.name === 'biome')?.args).toEqual(['check', '--', '-weird.ts']);
    expect(specs.find((s) => s.name === 'eslint')?.args).toEqual(['--format', 'unix', '--', '-weird.ts']);
    expect(specs.find((s) => s.name === 'ruff')?.args).toEqual(['check', '--output-format', 'concise', '--', '-weird.py']);
    expect(detectNativeAnalyzers(repo, ['src-link.ts', 'missing.ts', '../escape.ts'])).toEqual([]);

    const retiredReport = await runNativeAnalyzers(repo, ['src-link.ts', join(outside, 'escape.ts'), 'missing.ts'], { retiredSymbols: ['legacyAuth'] });
    expect(retiredReport.ok).toBe(true);
    expect(retiredReport.findings).toEqual([]);

    expect(sanitizeEnv({ PATH: '/bin', LD_PRELOAD: '/evil.so', DYLD_INSERT_LIBRARIES: '/evil.dylib', NODE_OPTIONS: '--require /evil.js', DB_PASSWORD: 'pw', EXTRA_VAR: '1' })).toEqual({ PATH: '/bin' });
  });

  it('short-circuits cleanly when signal.aborted is true and matches VerificationPort contract', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    const execCommand = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));

    const report1 = await runNativeAnalyzers(repo, ['src/a.ts'], {
      signal: { aborted: true },
      retiredSymbols: ['legacyAuth'],
      execCommand,
    });
    expect(execCommand).not.toHaveBeenCalled();
    expect(report1.ok).toBe(false);
    expect(report1.analyzersRun).toEqual([]);
    expect(report1.findings).toEqual([]);

    // Direct CancelSignal compatibility with VerificationPort['runNativeAnalyzers']
    const portFn: VerificationPort['runNativeAnalyzers'] = runNativeAnalyzers;
    const report2 = await portFn(repo, ['src/a.ts'], { aborted: true });
    expect(report2.ok).toBe(false);
    expect(report2.analyzersRun).toEqual([]);
  });
});

describe('go vet analyzer (M7)', () => {
  it('detects go-vet only with go.mod + go binary + changed .go files, scoped to changed package dirs', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'go.mod', 'module example.com/demo\n\ngo 1.21\n');
    writeRepoFile(repo, 'main.go', 'package main\n\nfunc main() {}\n');
    writeRepoFile(repo, 'pkg/store/store.go', 'package store\n');
    const hasBinary = (name: string) => name === 'go';
    expect(detectNativeAnalyzers(repo, ['pkg/store/store.go', 'main.go'], { hasBinary })).toEqual([
      { name: 'go-vet', command: 'go', args: ['vet', '.', './pkg/store'] },
    ]);
    expect(detectNativeAnalyzers(repo, [], { hasBinary }).map((s) => s.args)).toEqual([['vet', './...']]);
    expect(detectNativeAnalyzers(repo, ['README.md'], { hasBinary })).toEqual([]);
    expect(detectNativeAnalyzers(repo, ['main.go'], { hasBinary: () => false })).toEqual([]);
    const noMod = makeTempRepo();
    writeRepoFile(noMod, 'main.go', 'package main\n');
    expect(detectNativeAnalyzers(noMod, ['main.go'], { hasBinary })).toEqual([]);
  });

  it('runs real go vet on a vet error when go is installed (skips cleanly otherwise)', async (ctx) => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'go.mod', 'module example.com/demo\n\ngo 1.21\n');
    writeRepoFile(repo, 'main.go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Printf("%d\\n", "not-a-number")\n}\n');
    const specs = detectNativeAnalyzers(repo, ['main.go']);
    if (!specs.some((s) => s.name === 'go-vet')) {
      ctx.skip();
      return;
    }
    const report = await runNativeAnalyzers(repo, ['main.go'], { timeoutMs: 120_000 });
    expect(report.analyzersRun).toContain('go-vet');
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.analyzer === 'go-vet' && f.path === 'main.go' && f.line === 6)).toBe(true);
  }, 180_000);
});

describe('archFitnessMode option (V2-R10)', () => {
  it('skips the arch-manifest analyzer when archFitnessMode is off', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', 'public_api:\n  src/index.ts:\n    - missingExport\n');
    writeRepoFile(repo, 'src/index.ts', 'export const present = 1;\n');
    const on = await runNativeAnalyzers(repo, ['src/index.ts'], { hasBinary: () => false });
    expect(on.analyzersRun).toContain('arch-manifest');
    expect(on.ok).toBe(false);
    const off = await runNativeAnalyzers(repo, ['src/index.ts'], { hasBinary: () => false, archFitnessMode: 'off' });
    expect(off.analyzersRun).not.toContain('arch-manifest');
    expect(off.ok).toBe(true);
  });
});
