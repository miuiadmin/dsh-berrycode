import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArchManifest, runArchFitnessCheck } from '../src/arch-fitness.js';
import { runNativeAnalyzers } from '../src/native-analyzers.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-arch-fitness-'));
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

const SAMPLE_YAML_MANIFEST = `# Opt-in architecture fitness manifest
layers:
  - name: core
    globs:
      - packages/core/src/**
    forbid_imports:
      - "node:*"
      - "@berrycode/engines"
      - "@deepseek-ai/*"
  - name: engines
    globs: ["packages/engines/src/**"]
    forbid_imports: ["@deepseek-ai/*"]

canonical_owners:
  transitionRun: packages/core/src/fsm.ts
  compileCapsule: "packages/core/src/capsule.ts"

public_api:
  packages/core/src/index.ts:
    - compileCapsule
    - transitionRun
`;

describe('parseArchManifest', () => {
  it('parses clean YAML list syntax with comments, quotes, block lists, and inline lists', () => {
    const parsed = parseArchManifest(SAMPLE_YAML_MANIFEST);
    expect(parsed).toEqual({
      layers: [
        {
          name: 'core',
          globs: ['packages/core/src/**'],
          forbidImports: ['node:*', '@berrycode/engines', '@deepseek-ai/*'],
        },
        {
          name: 'engines',
          globs: ['packages/engines/src/**'],
          forbidImports: ['@deepseek-ai/*'],
        },
      ],
      canonicalOwners: {
        transitionRun: 'packages/core/src/fsm.ts',
        compileCapsule: 'packages/core/src/capsule.ts',
      },
      publicApi: {
        'packages/core/src/index.ts': ['compileCapsule', 'transitionRun'],
      },
    });
  });

  it('parses YAML map-style layers and inline public_api lists', () => {
    const parsed = parseArchManifest(`
layers:
  core:
    globs: [packages/core/src/**]
    forbid_imports:
      - node:fs
canonical_owners:
  Foo: packages/core/src/foo.ts
public_api:
  packages/core/src/index.ts: [Foo, Bar]
`);
    expect(parsed.layers).toEqual([{ name: 'core', globs: ['packages/core/src/**'], forbidImports: ['node:fs'] }]);
    expect(parsed.canonicalOwners).toEqual({ Foo: 'packages/core/src/foo.ts' });
    expect(parsed.publicApi).toEqual({ 'packages/core/src/index.ts': ['Foo', 'Bar'] });
  });

  it('parses JSON format with both snake_case and camelCase keys', () => {
    const parsed = parseArchManifest(
      JSON.stringify({
        layers: [{ name: 'core', globs: ['src/core/**'], forbid_imports: ['node:fs'] }],
        canonical_owners: { transitionRun: 'src/core/fsm.ts' },
        public_api: { 'src/core/index.ts': ['transitionRun'] },
      }),
    );
    expect(parsed).toEqual({
      layers: [{ name: 'core', globs: ['src/core/**'], forbidImports: ['node:fs'] }],
      canonicalOwners: { transitionRun: 'src/core/fsm.ts' },
      publicApi: { 'src/core/index.ts': ['transitionRun'] },
    });
  });
});

describe('runArchFitnessCheck & runNativeAnalyzers opt-in behavior', () => {
  it('stays completely silent when .berrycode/arch-manifest.yaml is absent', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'packages/core/src/a.ts', `import { readFileSync } from 'node:fs';\nexport const x = readFileSync;\n`);

    expect(runArchFitnessCheck(repo)).toEqual([]);

    const report = await runNativeAnalyzers(repo, []);
    expect(report.ok).toBe(true);
    expect(report.analyzersRun).not.toContain('arch-manifest');
    expect(report.analyzersRun).toEqual([]);
    expect(report.findings).toEqual([]);
  });

  it('passes end-to-end via runNativeAnalyzers when all Layer, Canonical Owner, and Public API rules hold', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', SAMPLE_YAML_MANIFEST);
    writeRepoFile(repo, 'packages/core/src/fsm.ts', `export function transitionRun(s: string) { return s; }\n`);
    writeRepoFile(repo, 'packages/core/src/capsule.ts', `import { transitionRun } from './fsm.js';\n// import 'node:fs';\nexport function compileCapsule() { return transitionRun('ok'); }\n`);
    writeRepoFile(repo, 'packages/core/src/index.ts', `export * from './fsm.js';\nexport * from './capsule.js';\n`);
    // Ignored directories must never trigger findings
    writeRepoFile(repo, 'node_modules/pkg/packages/core/src/bad.ts', `import 'node:fs';\nexport function transitionRun() {}\n`);
    writeRepoFile(repo, 'dist/packages/core/src/bad.js', `import 'node:fs';\n`);

    const report = await runNativeAnalyzers(repo, []);
    expect(report.analyzersRun).toEqual(['arch-manifest']);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('catches Layer dependency violations across static, re-export, dynamic import, and require', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', SAMPLE_YAML_MANIFEST);
    writeRepoFile(
      repo,
      'packages/core/src/a.ts',
      [
        `import { ok } from './local.js';`,
        `import { readFileSync } from 'node:fs';`,
        `export { runNativeAnalyzers } from '@berrycode/engines';`,
        `const load = () => import('node:os');`,
        `const sdk = require('@deepseek-ai/dsh-core');`,
        `export const used = [ok, readFileSync, load, sdk];`,
      ].join('\n'),
    );
    writeRepoFile(repo, 'packages/core/src/fsm.ts', `export function transitionRun() {}\n`);
    writeRepoFile(repo, 'packages/core/src/capsule.ts', `export function compileCapsule() {}\n`);
    writeRepoFile(repo, 'packages/core/src/index.ts', `export { transitionRun } from './fsm.js';\nexport { compileCapsule } from './capsule.js';\n`);

    const findings = runArchFitnessCheck(repo, ['packages/core/src/a.ts']);
    expect(findings).toEqual([
      { analyzer: 'arch-manifest', severity: 'error', path: 'packages/core/src/a.ts', line: 2, message: 'Layer core forbids import "node:fs"' },
      { analyzer: 'arch-manifest', severity: 'error', path: 'packages/core/src/a.ts', line: 3, message: 'Layer core forbids import "@berrycode/engines"' },
      { analyzer: 'arch-manifest', severity: 'error', path: 'packages/core/src/a.ts', line: 4, message: 'Layer core forbids import "node:os"' },
      { analyzer: 'arch-manifest', severity: 'error', path: 'packages/core/src/a.ts', line: 5, message: 'Layer core forbids import "@deepseek-ai/dsh-core"' },
    ]);
  });

  it('catches Canonical Owner violations outside ownerPath while allowing declarations inside ownerPath', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yml', SAMPLE_YAML_MANIFEST);
    writeRepoFile(repo, 'packages/core/src/fsm.ts', `export function transitionRun() { return 'canonical'; }\n`);
    writeRepoFile(repo, 'packages/core/src/capsule.ts', `export function compileCapsule() { return 'canonical'; }\n`);
    writeRepoFile(repo, 'packages/core/src/index.ts', `export * from './fsm.js';\nexport * from './capsule.js';\n`);
    writeRepoFile(
      repo,
      'packages/engines/src/dup.ts',
      [
        `export const helper = 1;`,
        `export function transitionRun() { return 'duplicate'; }`,
      ].join('\n'),
    );

    const findings = runArchFitnessCheck(repo);
    expect(findings).toEqual([
      {
        analyzer: 'arch-manifest',
        severity: 'error',
        path: 'packages/engines/src/dup.ts',
        line: 2,
        message: 'Canonical owner violation: transitionRun belongs to packages/core/src/fsm.ts',
      },
    ]);
  });

  it('catches Public API export regressions and reports ok: false via runNativeAnalyzers', async () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', SAMPLE_YAML_MANIFEST);
    writeRepoFile(repo, 'packages/core/src/fsm.ts', `export function transitionRun() {}\n`);
    writeRepoFile(repo, 'packages/core/src/capsule.ts', `export function compileCapsule() {}\n`);
    // Missing compileCapsule export!
    writeRepoFile(repo, 'packages/core/src/index.ts', `export * from './fsm.js';\n`);

    const report = await runNativeAnalyzers(repo, []);
    expect(report.analyzersRun).toEqual(['arch-manifest']);
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      {
        analyzer: 'arch-manifest',
        severity: 'error',
        path: 'packages/core/src/index.ts',
        message: 'Public API regression: missing required export "compileCapsule"',
      },
    ]);
  });
});
