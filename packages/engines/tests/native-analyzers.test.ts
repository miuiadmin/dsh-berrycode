import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  it('detects TS/JS analyzers (tsc, oxlint, biome, eslint) only when matching files or empty changedPaths', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'biome.json', '{}');
    writeRepoFile(repo, 'eslint.config.mjs', 'export default [];');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');
    writeRepoFile(repo, 'node_modules/.bin/oxlint', '');
    writeRepoFile(repo, 'node_modules/.bin/biome', '');
    writeRepoFile(repo, 'node_modules/.bin/eslint', '');

    const onTs = detectNativeAnalyzers(repo, ['src/index.ts']);
    expect(onTs.map((s) => s.name)).toEqual(['tsc', 'oxlint', 'biome', 'eslint']);
    expect(onTs[0]?.args).toEqual(['--noEmit']);

    const onJs = detectNativeAnalyzers(repo, ['src/app.mjs']);
    expect(onJs.map((s) => s.name)).toEqual(['oxlint', 'biome', 'eslint']);

    const onUnrelated = detectNativeAnalyzers(repo, ['README.md']);
    expect(onUnrelated).toEqual([]);
  });

  it('requires biome/eslint config files alongside local binaries', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'node_modules/.bin/biome', '');
    writeRepoFile(repo, 'node_modules/.bin/eslint', '');

    expect(detectNativeAnalyzers(repo, ['src/app.ts'])).toEqual([]);
  });

  it('detects ruff in a Python repo when .py files changed or changedPaths is empty', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'pyproject.toml', '[tool.ruff]\n');
    const hasBinary = (name: string) => name === 'ruff';

    expect(detectNativeAnalyzers(repo, ['src/app.py'], { hasBinary }).map((s) => s.name)).toEqual(['ruff']);
    expect(detectNativeAnalyzers(repo, [], { hasBinary }).map((s) => s.name)).toEqual(['ruff']);
    expect(detectNativeAnalyzers(repo, ['README.md'], { hasBinary })).toEqual([]);
    expect(detectNativeAnalyzers(repo, ['src/app.py'], { hasBinary: () => false })).toEqual([]);
  });

  it('detects cargo-clippy in a Rust repo when .rs files changed or changedPaths is empty', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'Cargo.toml', '[package]\nname = "demo"\n');
    const hasBinary = (name: string) => name === 'cargo';

    expect(detectNativeAnalyzers(repo, ['src/main.rs'], { hasBinary }).map((s) => s.name)).toEqual(['cargo-clippy']);
    expect(detectNativeAnalyzers(repo, [], { hasBinary }).map((s) => s.name)).toEqual(['cargo-clippy']);
    expect(detectNativeAnalyzers(repo, ['README.md'], { hasBinary })).toEqual([]);
  });

  it('detects curia-docs when .agents/tools/check-docs.mjs exists and Curia/docs paths or empty changedPaths', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.agents/tools/check-docs.mjs', '');

    expect(detectNativeAnalyzers(repo, ['docs/guide.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['.agents/plans/mod/design.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['AGENTS.md']).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, []).map((s) => s.name)).toEqual(['curia-docs']);
    expect(detectNativeAnalyzers(repo, ['src/app.ts'])).toEqual([]);
  });
});

describe('output parsing & tsc / linter execution', () => {
  it('parses tsc errors with exact path, line, severity, and analyzer', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'tsconfig.json', '{}');
    writeRepoFile(repo, 'node_modules/.bin/tsc', '');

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
  });
});

describe('real integration execution of .agents/tools/check-docs.mjs --strict', () => {
  it('runs the real workspace .agents/tools/check-docs.mjs --strict and passes with ok: true', async () => {
    const report = await runNativeAnalyzers(WORKSPACE_ROOT, ['docs/ARCHITECTURE.md']);
    expect(report.analyzersRun).toEqual(['curia-docs']);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('executes a real temp .agents/tools/check-docs.mjs fixture for both pass (0) and fail (1) with parsed findings', async () => {
    const passRepo = makeTempRepo();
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
    expect(observedEnv?.BERRY_TEST_SECRET).toBeUndefined();
    expect(observedEnv?.DEEPSEEK_TEST_VAR).toBeUndefined();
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
