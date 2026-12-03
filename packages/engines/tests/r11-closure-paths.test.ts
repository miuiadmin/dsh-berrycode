import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeTestClosureHashes, MAX_CLOSURE_FILES, verifyTestClosureHashes } from '../src/judge-closure.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('R11-3: judge-closure .d.ts, backtick/attribute dynamic imports, tsconfig paths/baseUrl, and MAX_CLOSURE_FILES', () => {
  it('follows .d.ts / .d.mts / .d.cts dependencies transitively and detects tampering', () => {
    const repo = makeTempDir('berry-r11-dts-');
    writeFiles(repo, {
      'src/nested.d.ts': 'export interface Nested { ok: boolean; }\n',
      'src/types.d.ts': "import type { Nested } from './nested';\nexport interface Root { n: Nested; }\n",
      'src/mod.d.mts': 'export declare const m: number;\n',
      'src/cjs.d.cts': 'export declare const c: string;\n',
      'tests/app.test.ts': [
        "import type { Root } from '../src/types';",
        "import type { m } from '../src/mod.mjs';",
        "import type { c } from '../src/cjs.cjs';",
        'export const ok = true;',
      ].join('\n'),
    });

    const closure = computeTestClosureHashes(repo, ['tests/app.test.ts']);
    expect(Object.keys(closure)).toEqual(
      expect.arrayContaining(['src/types.d.ts', 'src/nested.d.ts', 'src/mod.d.mts', 'src/cjs.d.cts', 'tests/app.test.ts']),
    );
    expect(verifyTestClosureHashes(repo, closure).ok).toBe(true);

    writeFileSync(join(repo, 'src/nested.d.ts'), 'export interface Nested { ok: string; }\n');
    expect(verifyTestClosureHashes(repo, closure).tamperedPaths).toContain('src/nested.d.ts');
  });

  it('tracks static backtick dynamic imports and import(..., { with: ... }) attributes while ignoring interpolated templates', () => {
    const repo = makeTempDir('berry-r11-dyn-');
    writeFiles(repo, {
      'src/dyn-helper.ts': 'export const h = 1;\n',
      'src/data.json': '{"a":1}\n',
      'src/attr-backtick.json': '{"b":2}\n',
      'tests/dyn.test.ts': [
        'export async function load(name: string) {',
        '  const a = await import(`../src/dyn-helper`);',
        "  const b = await import('../src/data.json', { with: { type: 'json' } });",
        '  const c = await import(`../src/attr-backtick.json`, { with: { type: "json" } });',
        '  const d = await import(`../src/${name}.ts`);',
        '  return { a, b, c, d };',
        '}',
      ].join('\n'),
    });

    const closure = computeTestClosureHashes(repo, ['tests/dyn.test.ts']);
    expect(Object.keys(closure)).toEqual(
      expect.arrayContaining(['src/dyn-helper.ts', 'src/data.json', 'src/attr-backtick.json', 'tests/dyn.test.ts']),
    );
  });

  it('resolves nearest JSONC tsconfig.json paths & baseUrl within repoRoot, hashes the tsconfig, and rejects outside escapes', () => {
    const parent = makeTempDir('berry-r11-tsc-');
    const repo = join(parent, 'repo');
    const outside = join(parent, 'outside');
    writeFiles(outside, { 'secret.ts': 'export const secret = 1;\n' });
    writeFiles(repo, {
      'packages/pkg-a/tsconfig.json': [
        '{',
        '  // JSONC line comment with trailing comma',
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "paths": {',
        '      "@app/*": ["src/*"],',
        '      "@esc/*": ["../../outside/*"],',
        '    },',
        '  },',
        '  /* block comment */',
        '  "exclude": ["dist//keep", "weird,]",],',
        '}',
      ].join('\n'),
      'packages/pkg-a/src/core.ts': 'export const core = 42;\n',
      'packages/pkg-a/src/bare.ts': 'export const bare = 99;\n',
      'packages/pkg-a/src/entry.ts': [
        "import { core } from '@app/core';",
        "import { bare } from 'src/bare';",
        "import { secret } from '@esc/secret';",
        'export const sum = core + bare + secret;',
      ].join('\n'),
      'tests/root.test.ts': "import { sum } from '../packages/pkg-a/src/entry';\nexport const ok = sum;\n",
    });

    const closure = computeTestClosureHashes(repo, ['tests/root.test.ts']);
    expect(Object.keys(closure)).toEqual(
      expect.arrayContaining([
        'packages/pkg-a/tsconfig.json',
        'packages/pkg-a/src/core.ts',
        'packages/pkg-a/src/bare.ts',
        'packages/pkg-a/src/entry.ts',
        'tests/root.test.ts',
      ]),
    );
    expect(Object.keys(closure).some((k) => k.includes('outside') || k.includes('secret'))).toBe(false);

    writeFileSync(join(repo, 'packages/pkg-a/tsconfig.json'), '{}\n');
    expect(verifyTestClosureHashes(repo, closure).tamperedPaths).toContain('packages/pkg-a/tsconfig.json');
  });

  it('bounds closure traversal at MAX_CLOSURE_FILES', () => {
    const repo = makeTempDir('berry-r11-max-');
    const files: Record<string, string> = {};
    const total = MAX_CLOSURE_FILES + 50;
    for (let i = 0; i < total; i += 1) {
      files[`src/f${i}.ts`] = i + 1 < total ? `import './f${i + 1}';\nexport const v = ${i};\n` : `export const v = ${i};\n`;
    }
    writeFiles(repo, files);
    const closure = computeTestClosureHashes(repo, ['src/f0.ts']);
    expect(Object.keys(closure).length).toBeLessThanOrEqual(MAX_CLOSURE_FILES);
  });
});
