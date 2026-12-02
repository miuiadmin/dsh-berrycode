/**
 * V2-R10 `archFitnessMode` default (`'warn'`) traced on both paths:
 *  - analyzer path: `runNativeAnalyzers(..., { archFitnessMode: undefined })` resolves to `'warn'` (manifest findings block, `off` is silent);
 *  - close path: `step-handlers.ts` passes `config?.archFitnessMode` (possibly `undefined`) into `checkHostGuards`, whose own
 *    default parameter resolves to `'warn'`: zero-config findings are reported as warnings (non-blocking) and a manifest
 *    violation blocks. No threshold is loosened anywhere.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runNativeAnalyzers } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { checkHostGuards } from '../src/plan-handlers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function cycleRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'berry-r4-arch-'));
  dirs.push(repo);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.ts'), "import { b } from './b';\nexport const a = () => b();\n");
  writeFileSync(join(repo, 'src/b.ts'), "import { a } from './a';\nexport const b = () => a();\n");
  return repo;
}

function withManifest(repo: string): void {
  mkdirSync(join(repo, '.berrycode'));
  writeFileSync(join(repo, '.berrycode/arch-manifest.yaml'), 'public_api:\n  src/b.ts:\n    - missingExport\n');
}

describe('archFitnessMode effective default', () => {
  it('close path: checkHostGuards receives undefined from step-handlers and resolves to warn', async () => {
    const repo = cycleRepo();
    const viaDefaultParam = await checkHostGuards(repo, ['src/a.ts'], '', undefined, undefined);
    const viaExplicitWarn = await checkHostGuards(repo, ['src/a.ts'], '', undefined, 'warn');
    expect(viaDefaultParam.arch).toEqual([]);
    expect(viaDefaultParam.archWarnings.map((f) => f.severity)).toEqual(['warn']);
    expect(viaDefaultParam.archWarnings).toEqual(viaExplicitWarn.archWarnings);
    expect(viaDefaultParam.arch).toEqual(viaExplicitWarn.arch);
  });

  it('close path: a manifest violation blocks under the default; strict escalates zero-config findings; off is silent', async () => {
    const repo = cycleRepo();
    withManifest(repo);
    const def = await checkHostGuards(repo, ['src/b.ts'], '', undefined, undefined);
    expect(def.arch.map((f) => f.message)).toEqual([expect.stringContaining('missingExport')]);
    expect(def.archWarnings).toEqual([]);

    const strictRepo = cycleRepo();
    const strict = await checkHostGuards(strictRepo, ['src/a.ts'], '', undefined, 'strict');
    expect(strict.arch.map((f) => f.message)).toEqual(['Import cycle: src/a.ts -> src/b.ts -> src/a.ts']);

    const off = await checkHostGuards(repo, ['src/b.ts'], '', undefined, 'off');
    expect(off.arch).toEqual([]);
    expect(off.archWarnings).toEqual([]);
  });

  it('analyzer boundary: runNativeAnalyzers treats an undefined mode exactly as warn and skips under off', async () => {
    const repo = cycleRepo();
    withManifest(repo);
    const implicit = await runNativeAnalyzers(repo, ['src/b.ts'], { hasBinary: () => false });
    const explicitUndefined = await runNativeAnalyzers(repo, ['src/b.ts'], { hasBinary: () => false, archFitnessMode: undefined });
    const warn = await runNativeAnalyzers(repo, ['src/b.ts'], { hasBinary: () => false, archFitnessMode: 'warn' });
    const stable = (r: { analyzersRun: string[]; ok: boolean; findings: unknown[] }) => ({ analyzersRun: r.analyzersRun, ok: r.ok, findings: r.findings });
    expect(stable(implicit)).toEqual(stable(explicitUndefined));
    expect(stable(implicit)).toEqual(stable(warn));
    expect(implicit.analyzersRun).toContain('arch-manifest');
    expect(implicit.ok).toBe(false);
    expect(implicit.findings.map((f) => f.analyzer)).toEqual(['arch-manifest']);

    const off = await runNativeAnalyzers(repo, ['src/b.ts'], { hasBinary: () => false, archFitnessMode: 'off' });
    expect(off.analyzersRun).not.toContain('arch-manifest');
    expect(off.findings).toEqual([]);
    expect(off.ok).toBe(true);
  });
});
