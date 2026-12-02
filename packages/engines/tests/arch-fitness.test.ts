import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArchManifest, parseArchManifestStrict, runArchFitnessCheck } from '../src/arch-fitness.js';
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

  it('ENG-17: handles backtick /* and dynamic import/require, extended canonical exports, and realpath boundary', () => {
    const repo = makeTempRepo();
    const outside = makeTempRepo();
    writeRepoFile(outside, 'leak.ts', `import 'node:fs';\nexport const secretExport = 1;\n`);
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', [
      'layers:',
      '  - name: core',
      '    globs: ["packages/core/src/**"]',
      '    forbid_imports: ["node:*", "@deepseek-ai/*"]',
      'canonical_owners:',
      '  ownedLet: packages/core/src/owner.ts',
      '  ownedVar: packages/core/src/owner.ts',
      '  OwnedBase: packages/core/src/owner.ts',
      '  ownedGen: packages/core/src/owner.ts',
      '  ownedNamed: packages/core/src/owner.ts',
      'public_api:',
      '  packages/core/src/outside-link.ts: [secretExport]',
      '  ../outside.ts: [secretExport]',
    ].join('\n'));
    writeRepoFile(repo, 'packages/core/src/owner.ts', 'export const ok = 1;\n');
    writeRepoFile(repo, 'packages/core/src/sneaky.ts', [
      'const a = `/*`;',
      'const b = `x ${`/*`} y`;',
      'const dyn = () => import(`node:fs`);',
      'const req = require(`@deepseek-ai/dsh-core`);',
      'export let ownedLet = 1;',
      'export var ownedVar = 2;',
      'export abstract class OwnedBase {}',
      'export function* ownedGen() { yield 1; }',
      'const localImpl = () => 1;',
      'export { localImpl as ownedNamed };',
      'export { ownedLet } from "./owner.js";',
    ].join('\n'));
    symlinkSync(join(outside, 'leak.ts'), join(repo, 'packages/core/src/outside-link.ts'));

    const findings = runArchFitnessCheck(repo, ['packages/core/src/sneaky.ts', 'packages/core/src/outside-link.ts', join(outside, 'leak.ts')]);
    expect(findings.some((f) => f.path.includes('outside-link') && f.message.includes('forbids import'))).toBe(false);
    expect(findings.some((f) => f.path.includes('leak.ts'))).toBe(false);
    expect(findings.map((f) => [f.path, f.line, f.message])).toEqual([
      ['packages/core/src/sneaky.ts', 3, 'Layer core forbids import "node:fs"'],
      ['packages/core/src/sneaky.ts', 4, 'Layer core forbids import "@deepseek-ai/dsh-core"'],
      ['packages/core/src/sneaky.ts', 5, 'Canonical owner violation: ownedLet belongs to packages/core/src/owner.ts'],
      ['packages/core/src/sneaky.ts', 6, 'Canonical owner violation: ownedVar belongs to packages/core/src/owner.ts'],
      ['packages/core/src/sneaky.ts', 7, 'Canonical owner violation: OwnedBase belongs to packages/core/src/owner.ts'],
      ['packages/core/src/sneaky.ts', 8, 'Canonical owner violation: ownedGen belongs to packages/core/src/owner.ts'],
      ['packages/core/src/sneaky.ts', 10, 'Canonical owner violation: ownedNamed belongs to packages/core/src/owner.ts'],
      ['packages/core/src/outside-link.ts', undefined, 'Public API regression: missing required export "secretExport"'],
      ['../outside.ts', undefined, 'Public API regression: missing required export "secretExport"'],
    ]);
  });

  it('R2-13: scans .mts/.cts/.cjs/.jsx, tight import/export syntax, and 2-arg dynamic import()', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', [
      'layers:',
      '  - name: core',
      '    globs: ["packages/core/src/**"]',
      '    forbid_imports: ["node:*"]',
      'canonical_owners:',
      '  secretOwner: packages/core/src/owner.mts',
    ].join('\n'));
    writeRepoFile(repo, 'packages/core/src/owner.mts', 'export const secretOwner = 1;\n');
    writeRepoFile(repo, 'packages/core/src/a.mts', [
      'import{readFileSync}from"node:fs";',
      'const d = () => import("node:fs", {});',
      'const w = () => import("node:os", { with: { type: "json" } });',
    ].join('\n'));
    writeRepoFile(repo, 'packages/core/src/b.cts', [
      'const secretOwner = 2;',
      'export{secretOwner};',
      'export{secretOwner}from"./owner.mts";',
    ].join('\n'));
    writeRepoFile(repo, 'packages/core/src/c.cjs', 'const fs = require("node:fs");\n');
    writeRepoFile(repo, 'packages/core/src/d.jsx', [
      'import*as path from"node:path";',
      'export*from"node:url";',
    ].join('\n'));

    const findings = runArchFitnessCheck(repo);
    expect(findings.map((f) => [f.path, f.line, f.message])).toEqual([
      ['packages/core/src/a.mts', 1, 'Layer core forbids import "node:fs"'],
      ['packages/core/src/a.mts', 2, 'Layer core forbids import "node:fs"'],
      ['packages/core/src/a.mts', 3, 'Layer core forbids import "node:os"'],
      ['packages/core/src/b.cts', 2, 'Canonical owner violation: secretOwner belongs to packages/core/src/owner.mts'],
      ['packages/core/src/c.cjs', 1, 'Layer core forbids import "node:fs"'],
      ['packages/core/src/d.jsx', 1, 'Layer core forbids import "node:path"'],
      ['packages/core/src/d.jsx', 2, 'Layer core forbids import "node:url"'],
    ]);
  });

  it('REDOS-03 & CRASH-02: handles unclosed quotes with backslashes in < 350ms and malformed/null JSON manifests without throwing', () => {
    const startDouble = performance.now();
    const resDouble = parseArchManifest('layers:\n  - name: "' + '\\'.repeat(42));
    expect(performance.now() - startDouble).toBeLessThan(350);
    expect(resDouble.layers).toHaveLength(1);

    const startSingle = performance.now();
    const resSingle = parseArchManifest("layers:\n  - name: '" + '\\'.repeat(42));
    expect(performance.now() - startSingle).toBeLessThan(350);
    expect(resSingle.layers).toHaveLength(1);

    const startCrash = performance.now();
    expect(parseArchManifest('{ layers: [] }')).toEqual({ layers: [], canonicalOwners: {}, publicApi: {} });
    expect(parseArchManifest('{"layers":[null, 123, []]}')).toEqual({ layers: [], canonicalOwners: {}, publicApi: {} });
    expect(parseArchManifest('{"layers":{"a":null},"canonicalOwners":null,"publicApi":null}')).toEqual({
      layers: [],
      canonicalOwners: {},
      publicApi: {},
    });
    expect(performance.now() - startCrash).toBeLessThan(350);
  });

  it('W17-YAML-01: strips trailing comments with mid-word apostrophes, single-quoted backslashes, and YAML escaped quotes', () => {
    const parsed = parseArchManifest([
      'layers:',
      "  - name: don't # c",
      "    globs: ['src/**']",
      "    forbid_imports: ['fs\\'] # note",
      "  - name: 'it''s # ok' # trailing",
      "    globs: ['lib/**']",
      '    forbid_imports: ["a\\"#b"] # comment',
    ].join('\n'));
    expect(parsed.layers).toEqual([
      { name: "don't", globs: ['src/**'], forbidImports: ['fs\\'] },
      { name: "it''s # ok", globs: ['lib/**'], forbidImports: ['a\\"#b'] },
    ]);
  });

  it('AF-01: catches same-line decl exports, const enum (owner + public_api), and namespace star-as re-exports', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', [
      'canonical_owners:',
      '  ownedSym: packages/core/src/owner.ts',
      '  ownedSym2: packages/core/src/owner.ts',
      '  OwnedEnum: packages/core/src/owner.ts',
      '  ownedNs: packages/core/src/owner.ts',
      '  ownedTypeNs: packages/core/src/owner.ts',
      'public_api:',
      '  packages/core/src/index.ts: [OwnedEnum]',
    ].join('\n'));
    writeRepoFile(repo, 'packages/core/src/owner.ts', 'export const enum OwnedEnum { A = 1 }\n');
    writeRepoFile(repo, 'packages/core/src/index.ts', "export * from './owner.js';\n");
    writeRepoFile(repo, 'packages/core/src/bypass.ts', [
      'const x = 1; export function ownedSym() {}',
      'export const a = 1; export const ownedSym2 = 2;',
      'export const enum OwnedEnum { B = 2 }',
      "export * as ownedNs from './owner.js';",
      "const y = 1; export type * as ownedTypeNs from './owner.js';",
    ].join('\n'));

    const findings = runArchFitnessCheck(repo);
    expect(findings.map((f) => [f.path, f.line, f.message])).toEqual([
      ['packages/core/src/bypass.ts', 1, 'Canonical owner violation: ownedSym belongs to packages/core/src/owner.ts'],
      ['packages/core/src/bypass.ts', 2, 'Canonical owner violation: ownedSym2 belongs to packages/core/src/owner.ts'],
      ['packages/core/src/bypass.ts', 3, 'Canonical owner violation: OwnedEnum belongs to packages/core/src/owner.ts'],
      ['packages/core/src/bypass.ts', 4, 'Canonical owner violation: ownedNs belongs to packages/core/src/owner.ts'],
      ['packages/core/src/bypass.ts', 5, 'Canonical owner violation: ownedTypeNs belongs to packages/core/src/owner.ts'],
    ]);
  });
});

describe('zero-config import cycles, archFitnessMode and manifest hardening (V2-R10 / M7)', () => {
  function cycleRepo(): string {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'src/a.ts', "import { b } from './b.js';\nexport const a = () => b();\n");
    writeRepoFile(repo, 'src/b.ts', "import { c } from './c';\nexport const b = () => c();\n");
    writeRepoFile(repo, 'src/c.ts', "import { a } from './a';\nexport const c = () => a();\n");
    writeRepoFile(repo, 'src/leaf.ts', "import { a } from './a';\nexport const leaf = a;\n");
    return repo;
  }

  it('reports a relative-import cycle once as warn by default, error in strict, nothing when off', () => {
    const repo = cycleRepo();
    const warn = runArchFitnessCheck(repo, ['src/a.ts', 'src/b.ts', 'src/leaf.ts']);
    const cycles = warn.filter((f) => f.message.startsWith('Import cycle'));
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toMatchObject({ analyzer: 'arch-builtin', severity: 'warn', path: 'src/a.ts' });
    expect(cycles[0]?.message).toBe('Import cycle: src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts');
    expect(runArchFitnessCheck(repo, ['src/leaf.ts'])).toEqual([]);
    const strict = runArchFitnessCheck(repo, ['src/a.ts'], { mode: 'strict' });
    expect(strict.map((f) => f.severity)).toEqual(['error']);
    expect(runArchFitnessCheck(repo, ['src/a.ts'], { mode: 'off' })).toEqual([]);
  });

  it('rejects unknown keys and malformed manifest lines with a clear error finding', () => {
    const bad = [
      'layers:',
      '  - name: core',
      '    globs: ["src/**"]',
      '    forbid_import: ["node:*"]',
      'canonical_owners:',
      '  justAKey',
      'public_ap:',
      '  src/index.ts: [a]',
    ].join('\n');
    const parsed = parseArchManifestStrict(bad);
    expect(parsed.errors).toEqual([
      'line 4: unknown layer key "forbid_import" (allowed: name, globs, forbid_imports)',
      'line 6: canonical_owners line must be "Symbol: owner/path", got "justAKey"',
      'line 7: unknown top-level key "public_ap" (allowed: layers, canonical_owners, public_api)',
    ]);
    expect(parsed.manifest.layers).toEqual([{ name: 'core', globs: ['src/**'], forbidImports: [] }]);
    expect(parseArchManifestStrict(SAMPLE_YAML_MANIFEST).errors).toEqual([]);

    const repo = makeTempRepo();
    writeRepoFile(repo, '.berrycode/arch-manifest.yaml', bad);
    writeRepoFile(repo, 'src/x.ts', 'export const x = 1;\n');
    const findings = runArchFitnessCheck(repo, ['src/x.ts']);
    expect(findings.filter((f) => f.message.startsWith('Malformed arch manifest'))).toHaveLength(3);
    expect(findings.every((f) => f.severity === 'error' && f.path === '.berrycode/arch-manifest.yaml')).toBe(true);
  });

  it("parses this repository's own .berrycode/arch-manifest.yaml without errors", () => {
    const own = readFileSync(join(__dirname, '../../../.berrycode/arch-manifest.yaml'), 'utf8');
    expect(parseArchManifestStrict(own).errors).toEqual([]);
  });
});
