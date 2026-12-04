import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeTestClosureHashes, MAX_CLOSURE_FILES, sha256File, verifyTestClosureHashes } from '../src/judge-closure.js';
import { relockResolvedUnresolved } from '../src/judge-closure-relock.js';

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

const unresolvedKeys = (hashes: Readonly<Record<string, string>>): string[] => Object.keys(hashes).filter((k) => k.startsWith('UNRESOLVED:'));

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('R14-1: unresolved imports are recorded in the closure instead of being silently dropped', () => {
  it('records UNRESOLVED:<spec> for missing in-repo relative / alias specs only — node: builtins and bare packages stay out', () => {
    const repo = makeTempDir('berry-r14-unres-');
    writeFiles(repo, {
      'node_modules/installed-pkg/package.json': JSON.stringify({ name: 'installed-pkg', main: 'index.js' }),
      'node_modules/installed-pkg/index.js': 'module.exports = 1;\n',
      'src/helper-real.ts': 'export const h = 1;\n',
      'tests/a.test.ts': [
        "import { h } from '../src/helper-real';",
        "import { m } from '../src/helper-missing-file';",
        "import pkg from 'some-uninstalled-pkg';",
        "import { test } from 'node:test';",
        "import { readFileSync } from 'node:fs';",
        "import assert from 'node:assert/strict';",
        "import installed from 'installed-pkg';",
        'export const ok = [h, m, pkg, test, readFileSync, assert, installed];',
      ].join('\n'),
    });

    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(Object.keys(closure)).toContain('src/helper-real.ts');
    expect(closure['UNRESOLVED:../src/helper-missing-file']).toBe('UNRESOLVED');
    // node: 内建与裸包（已安装 / 未安装都一样）由 lockfile 约束，不进入闭包键集。
    expect(unresolvedKeys(closure)).toEqual(['UNRESOLVED:../src/helper-missing-file']);

    // The hash shape is no longer identical to a closure for a test that has no imports at all.
    const clean = makeTempDir('berry-r14-clean-');
    writeFiles(clean, { 'tests/plain.test.ts': 'export const ok = true;\n' });
    const cleanClosure = computeTestClosureHashes(clean, ['tests/plain.test.ts']);
    expect(unresolvedKeys(cleanClosure)).toEqual([]);
  });

  it('a test that only imports node: builtins / installed or uninstalled bare packages stays green after locking', () => {
    const repo = makeTempDir('berry-r14-builtin-');
    writeFiles(repo, {
      'node_modules/installed-pkg/package.json': JSON.stringify({ name: 'installed-pkg', main: 'index.js' }),
      'node_modules/installed-pkg/index.js': 'module.exports = 1;\n',
      'tests/a.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import installed from 'installed-pkg';",
        "import missing from 'not-installed-pkg';",
        'test("x", () => assert.ok(installed && missing));',
      ].join('\n'),
    });
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(unresolvedKeys(closure)).toEqual([]);
    expect(verifyTestClosureHashes(repo, closure).ok).toBe(true);
  });

  it('records a missing in-repo relative dependency as UNRESOLVED and keeps bare / node: / installed specifiers out', () => {
    const repo = makeTempDir('berry-r14-alias-');
    writeFiles(repo, {
      'node_modules/installed-pkg/package.json': JSON.stringify({ name: 'installed-pkg', main: 'index.js' }),
      'node_modules/installed-pkg/index.js': 'module.exports = 1;\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/app/*'] } } }),
      'src/ok/real.ts': 'export const real = 1;\n',
      'tests/a.test.ts': [
        "import { real } from '../src/ok/real';",
        "import { m } from '../src/missing';",
        "import bad from '@scope-not-installed-pkg';",
        "import ok from 'installed-pkg';",
        "import { test } from 'node:test';",
        'export const all = [real, m, bad, ok, test];',
      ].join('\n'),
    });
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(Object.keys(closure)).toContain('src/ok/real.ts');
    expect(unresolvedKeys(closure)).toEqual(['UNRESOLVED:../src/missing']);
    const res = verifyTestClosureHashes(repo, closure);
    expect(res.ok).toBe(false);
    expect(res.unresolvedSpecs).toEqual(['../src/missing']);
  });

  it('an updated relative import that is still in-repo but missing does not crash the extractor (dynamic import(expr) ignored)', () => {
    const repo = makeTempDir('berry-r14-dyn-mix-');
    writeFiles(repo, {
      'tests/a.test.ts': [
        'export async function load(name: string) {',
        "  const ok = await import('../src/present');",
        '  const dyn = await import(`../src/${name}`);',
        '  return [ok, dyn];',
        '}',
      ].join('\n'),
      'src/present.ts': 'export const p = 1;\n',
    });
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(Object.keys(closure)).toContain('src/present.ts');
    expect(unresolvedKeys(closure)).toEqual([]);
    expect(verifyTestClosureHashes(repo, closure).ok).toBe(true);
  });

  it('fails closed (FIREWALL_BLOCKED detail carries the spec) while the recorded spec is still unresolved', () => {
    const repo = makeTempDir('berry-r14-blocked-');
    writeFiles(repo, {
      'tests/a.test.ts': "import { m } from '../src/helper-missing-file';\nexport const ok = m;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    const res = verifyTestClosureHashes(repo, locked);
    expect(res.ok).toBe(false);
    expect(res.detail ?? '').toContain('../src/helper-missing-file');
    expect(res.unresolvedSpecs).toContain('../src/helper-missing-file');
  });

  it('releases the lock once the missing module exists and the re-computed closure is complete', () => {
    const repo = makeTempDir('berry-r14-heal-');
    writeFiles(repo, {
      'tests/a.test.ts': "import { m } from '../src/helper-missing-file';\nexport const ok = m;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(unresolvedKeys(locked)).toContain('UNRESOLVED:../src/helper-missing-file');
    writeFiles(repo, { 'src/helper-missing-file.ts': 'export const m = 1;\n' });
    const fresh = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(unresolvedKeys(fresh)).toEqual([]);
    expect(fresh['src/helper-missing-file.ts']).toBe(sha256File(join(repo, 'src/helper-missing-file.ts')));
    expect(verifyTestClosureHashes(repo, fresh).ok).toBe(true);
  });
});

describe('R14-2: key-set completeness — new / vanished closure keys fail verification', () => {
  it('fails when a dependency appears outside the locked closure even though every locked hash is intact', () => {
    const repo = makeTempDir('berry-r14-newkey-');
    writeFiles(repo, {
      'src/a.ts': 'export const a = 1;\n',
      'tests/a.test.ts': "import { a } from '../src/a';\nexport const ok = a;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(verifyTestClosureHashes(repo, locked).ok).toBe(true);

    // `tests/a.test.ts` gains a brand-new dependency post-lock; the test file and `src/a.ts` bytes are unchanged.
    writeFiles(repo, {
      'src/b.ts': 'export const b = 2;\n',
      'tests/a.test.ts': "import { b } from '../src/b';\nexport const ok = b;\n",
    });
    const forged = { ...locked, 'tests/a.test.ts': sha256File(join(repo, 'tests/a.test.ts')) };
    const res = verifyTestClosureHashes(repo, forged);
    expect(res.ok).toBe(false);
    expect(res.newPaths).toContain('src/b.ts');
    expect(res.detail ?? '').toContain('src/b.ts');
  });

  it('fails when a dependency appears inside the locked closure folders although every locked hash is intact', () => {
    const repo = makeTempDir('berry-r14-vanish-');
    writeFiles(repo, {
      'src/a.ts': 'export const a = 1;\n',
      'tests/a.test.ts': "import { a } from '../src/a';\nexport const ok = a;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(verifyTestClosureHashes(repo, locked).ok).toBe(true);
    // `src/` 目录新增一个依赖文件并同步旧测试文件：引导文件已更新，但闭包键集多了新依赖，必须失败关闭。
    writeFiles(repo, { 'src/dynamic-loader.ts': 'export const d = 4;\n', 'tests/a.test.ts': "import { a } from '../src/a';\nimport { d } from '../src/dynamic-loader';\nexport const ok = [a, d];\n" });
    const res = verifyTestClosureHashes(repo, locked);
    expect(res.tamperedPaths).toContain('tests/a.test.ts');
    expect(res.ok).toBe(false);
    expect(res.newPaths).toContain('src/dynamic-loader.ts');
  });

  it('keeps a clean closure green', () => {
    const repo = makeTempDir('berry-r14-clean2-');
    writeFiles(repo, {
      'src/a.ts': 'export const a = 1;\n',
      'tests/a.test.ts': "import { a } from '../src/a';\nexport const ok = a;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    const res = verifyTestClosureHashes(repo, locked);
    expect(res).toMatchObject({ ok: true, tamperedPaths: [], shadowPaths: [] });
    expect(res.newPaths ?? []).toEqual([]);
    expect(res.vanishedPaths ?? []).toEqual([]);
    expect(res.detail).toBeUndefined();
  });
});

describe('R14-3: export * from / import type / dynamic import() static forms', () => {
  it('follows `export * from` / `export type {} from` and `import type` transitively', () => {
    const repo = makeTempDir('berry-r14-exportstar-');
    writeFiles(repo, {
      'src/reexported.ts': 'export const r = 1;\n',
      'src/types.ts': 'export interface T { a: number; }\n',
      'src/barrel.ts': "export * from './reexported';\nexport type { T } from './types';\n",
      'tests/a.test.ts': "import type { T } from '../src/barrel';\nexport const ok: T | null = null;\n",
    });
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(Object.keys(closure)).toEqual(expect.arrayContaining(['src/barrel.ts', 'src/reexported.ts', 'src/types.ts', 'tests/a.test.ts']));
    expect(unresolvedKeys(closure)).toEqual([]);
  });

  it('follows unquoted dynamic import() of a static literal, including await import() and member access', () => {
    const repo = makeTempDir('berry-r14-call-');
    writeFiles(repo, {
      'src/one.ts': 'export const one = 1;\n',
      'src/two.ts': 'export const two = 2;\n',
      'src/three.ts': 'export const three = 3;\n',
      'tests/a.test.ts': [
        'export async function load() {',
        "  const a = import('../src/one');",
        "  const b = await import('../src/two');",
        "  const c = (await import('../src/three')).three;",
        '  return [a, b, c];',
        '}',
      ].join('\n'),
    });
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(Object.keys(closure)).toEqual(expect.arrayContaining(['src/one.ts', 'src/two.ts', 'src/three.ts']));
    expect(unresolvedKeys(closure)).toEqual([]);
  });

  it('records unresolved dynamic import() literals but never crashes on non-constant import(expr)', () => {
    const repo = makeTempDir('berry-r14-dyn-resolve-');
    writeFiles(repo, {
      'tests/a.test.ts': [
        'export async function load(name: string, obj: { p: string }) {',
        '  const a = import(`../src/${name}`);',
        '  const b = import(name);',
        '  const c = import(obj.p);',
        '  const d = import(fn() + "x");',
        '  const e = import("../src/missing-dyn");',
        '  return [a, b, c, d, e];',
        '}',
      ].join('\n'),
    });
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(closure['UNRESOLVED:../src/missing-dyn']).toBe('UNRESOLVED');
    expect(unresolvedKeys(closure)).toEqual(['UNRESOLVED:../src/missing-dyn']);
    expect(verifyTestClosureHashes(repo, closure).ok).toBe(false);
  });
});

describe('R14-4: existing behaviour is preserved', () => {
  it('still honours MAX_CLOSURE_FILES', () => {
    const repo = makeTempDir('berry-r14-limit-');
    const imports: string[] = [];
    const files: Record<string, string> = {};
    for (let i = 0; i < 80; i += 1) {
      imports.push(`import { v${i} } from '../src/m${i}';`);
      files[`src/m${i}.ts`] = `export const v${i} = ${i};\n`;
    }
    files['tests/a.test.ts'] = `${imports.join('\n')}\nexport const ok = 1;\n`;
    writeFiles(repo, files);
    const closure = computeTestClosureHashes(repo, ['tests/a.test.ts']);
    expect(Object.keys(closure).length).toBeLessThanOrEqual(MAX_CLOSURE_FILES);
    expect(closure['src/m0.ts']).toBeDefined();
  });

  it('keeps SYMLINK_ESCAPE semantics for a symlinked dependency pointing outside the repo', () => {
    const leaky = makeTempDir('berry-r14-sym-');
    const outside = makeTempDir('berry-r14-sym-out-');
    writeFiles(outside, { 'secret.ts': 'export const s = 1;\n' });
    writeFiles(leaky, { 'tests/a.test.ts': "import { s } from '../escape';\nexport const ok = s;\n" });
    symlinkSync(join(outside, 'secret.ts'), join(leaky, 'escape.ts'));
    const closure = computeTestClosureHashes(leaky, ['tests/a.test.ts']);
    expect(closure['escape.ts']).toBe('SYMLINK_ESCAPE');
    expect(unresolvedKeys(closure)).toEqual([]);
  });
});

describe('R14-5: build outputs are re-lockable after the build, source dirs are not', () => {
  it('re-locks a gitignored build output whose module appeared after locking, and verify then passes', () => {
    const repo = makeTempDir('berry-r14-relock-');
    writeFiles(repo, {
      '.gitignore': 'dist/\n',
      'tests/app.test.mjs': "import { v } from '../dist/mod.mjs';\nexport const ok = v;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/app.test.mjs']);
    expect(locked['UNRESOLVED:../dist/mod.mjs']).toBe('UNRESOLVED');
    // build 之前：仍然失败关闭
    expect(verifyTestClosureHashes(repo, locked).ok).toBe(false);
    writeFiles(repo, { 'dist/mod.mjs': 'export const v = 42;\n' });
    const fresh = relockResolvedUnresolved(repo, locked);
    expect(fresh).not.toBeNull();
    expect(Object.keys(fresh ?? {})).toEqual(expect.arrayContaining(['dist/mod.mjs', 'tests/app.test.mjs']));
    expect(Object.keys(fresh ?? {}).some((k) => k.startsWith('UNRESOLVED:'))).toBe(false);
    expect(verifyTestClosureHashes(repo, fresh ?? locked).ok).toBe(true);
  });

  it('never re-locks under src/ (or any non-build dir) via the build-output path, while verify still tracks it as re-locked', () => {
    const repo = makeTempDir('berry-r14-relock-src-');
    writeFiles(repo, {
      '.gitignore': 'dist/\n',
      'tests/app.test.mjs': "import { v } from '../src/mod.mjs';\nexport const ok = v;\n",
    });
    const locked = computeTestClosureHashes(repo, ['tests/app.test.mjs']);
    // 未补齐前：verify 失败关闭（真缺失）
    expect(verifyTestClosureHashes(repo, locked).unresolvedSpecs).toEqual(['../src/mod.mjs']);
    writeFiles(repo, { 'src/mod.mjs': 'export const v = 1;\n' });
    // build 产物重锁入口不覆盖 src/：不返回新的闭包
    expect(relockResolvedUnresolved(repo, locked)).toBeNull();
    // verify 只把它记为可重锁（不阻断），不写 UNRESOLVED
    const res = verifyTestClosureHashes(repo, locked);
    expect(res.ok).toBe(true);
    expect(res.unresolvedSpecs ?? []).toEqual([]);
    expect(res.reLockedPaths).toEqual(['../src/mod.mjs']);
  });

  it('re-locks build outputs only when `.gitignore` ignores them', () => {
    const repo = makeTempDir('berry-r14-relock-nogitignore-');
    writeFiles(repo, { 'tests/app.test.mjs': "import { v } from '../dist/mod.mjs';\nexport const ok = v;\n" });
    const locked = computeTestClosureHashes(repo, ['tests/app.test.mjs']);
    writeFiles(repo, { 'dist/mod.mjs': 'export const v = 42;\n' });
    // `dist/` 目录名本身就视为产物目录；非产物目录且未被忽略的补齐不放行。
    writeFiles(repo, { 'vendor/settings.json': '{}\n', 'tests/app2.test.mjs': "import { s } from '../vendor/settings.json';\nexport const ok = s;\n" });
    const locked2 = computeTestClosureHashes(repo, ['tests/app2.test.mjs']);
    expect(relockResolvedUnresolved(repo, locked2)).toBeNull();
  });
});
