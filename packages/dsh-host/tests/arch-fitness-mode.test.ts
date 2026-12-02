import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkHostGuards } from '../src/plan-handlers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function cycleRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'berry-arch-mode-'));
  dirs.push(repo);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.ts'), "import { b } from './b';\nexport const a = () => b();\n");
  writeFileSync(join(repo, 'src/b.ts'), "import { a } from './a';\nexport const b = () => a();\n");
  return repo;
}

describe('checkHostGuards archFitnessMode (V2-R10)', () => {
  it('warn (default) reports zero-config findings without blocking; strict blocks; off is silent', async () => {
    const repo = cycleRepo();
    const warn = await checkHostGuards(repo, ['src/a.ts']);
    expect(warn.arch).toEqual([]);
    expect(warn.archWarnings.map((f) => f.message)).toEqual(['Import cycle: src/a.ts -> src/b.ts -> src/a.ts']);
    const strict = await checkHostGuards(repo, ['src/a.ts'], '', undefined, 'strict');
    expect(strict.arch.map((f) => f.severity)).toEqual(['error']);
    const off = await checkHostGuards(repo, ['src/a.ts'], '', undefined, 'off');
    expect(off.arch).toEqual([]);
    expect(off.archWarnings).toEqual([]);
  });
});
