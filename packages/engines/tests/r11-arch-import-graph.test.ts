import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runArchFitnessCheck } from '../src/arch-fitness.js';
import { findImportCycle, resolveRelativeImports } from '../src/import-graph.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r11-arch-'));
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

describe('R11 Item 3: arch-fitness & import-graph string/comment blanking and non-package script allowance', () => {
  it('ignores commented-out imports and string/template-literal import snippets in resolveRelativeImports and findImportCycle', () => {
    const repo = makeTempRepo();
    writeRepoFile(
      repo,
      'src/a.ts',
      [
        "import { real } from './real.js';",
        "// import { b } from './b.js';",
        "/* const req = require('./b.js'); */",
        'const str = "import { b } from \'./b.js\';";',
        'const tpl = `import(\'./b.js\')`;',
        'const interp = `prefix ${real} import { b } from "./b.js"`;',
        'export const a = [real, str, tpl, interp];',
      ].join('\n'),
    );
    writeRepoFile(repo, 'src/real.ts', 'export const real = 1;\n');
    writeRepoFile(repo, 'src/b.ts', "import { a } from './a.js';\nexport const b = a;\n");

    expect(resolveRelativeImports(repo, 'src/a.ts')).toEqual(['src/real.ts']);
    expect(findImportCycle(repo, 'src/a.ts')).toBeNull();
    expect(runArchFitnessCheck(repo, ['src/a.ts'], { mode: 'strict' })).toEqual([]);
  });

  it('blanks string/template literals in arch-fitness zero-config and manifest checks without missing real imports', () => {
    const zeroRepo = makeTempRepo();
    writeRepoFile(zeroRepo, 'packages/engines/src/secret.ts', 'export const s = 1;\n');
    writeRepoFile(
      zeroRepo,
      'packages/core/src/doc.ts',
      [
        'const sample1 = "import { s } from \'../../engines/src/secret.js\';";',
        'const sample2 = `import "./helper.test.js";`;',
        'const sample3 = `x ${sample1} require("../tests/foo.test.js")`;',
        'export const docs = [sample1, sample2, sample3];',
      ].join('\n'),
    );
    expect(runArchFitnessCheck(zeroRepo, ['packages/core/src/doc.ts'], { mode: 'strict' })).toEqual([]);

    const manifestRepo = makeTempRepo();
    writeRepoFile(
      manifestRepo,
      '.berrycode/arch-manifest.yaml',
      [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/src/**"]',
        '    forbid_imports: ["node:*"]',
        'canonical_owners:',
        '  ownedSym: packages/core/src/owner.ts',
      ].join('\n'),
    );
    writeRepoFile(manifestRepo, 'packages/core/src/owner.ts', 'export const ownedSym = 1;\n');
    writeRepoFile(
      manifestRepo,
      'packages/core/src/clean.ts',
      [
        'const doc = "import { readFileSync } from \'node:fs\';";',
        'const tpl = `export function ownedSym() {}`;',
        'export const ok = [doc, tpl];',
      ].join('\n'),
    );
    writeRepoFile(
      manifestRepo,
      'packages/core/src/bad.ts',
      "const load = () => import(`node:fs`);\nexport { load };\n",
    );

    const findings = runArchFitnessCheck(manifestRepo, ['packages/core/src/clean.ts', 'packages/core/src/bad.ts']);
    expect(findings.map((f) => ({ path: f.path, message: f.message }))).toEqual([
      { path: 'packages/core/src/bad.ts', message: 'Layer core forbids import "node:fs"' },
    ]);
  });

  it('allows scripts/ and evals/ to relatively import ../packages/... while still blocking cross-package traversal inside packages/', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'packages/core/src/index.ts', 'export const coreApi = 1;\n');
    writeRepoFile(repo, 'packages/engines/src/secret.ts', 'export const secret = 1;\n');
    writeRepoFile(
      repo,
      'scripts/release.ts',
      "import { coreApi } from '../packages/core/src/index.js';\nexport const x = coreApi;\n",
    );
    writeRepoFile(
      repo,
      'scripts/nested/helper.ts',
      "import { coreApi } from '../../packages/core/src/index.js';\nexport const y = coreApi;\n",
    );
    writeRepoFile(
      repo,
      'evals/smoke.test.ts',
      "import { coreApi } from '../packages/core/src/index.js';\nexport const z = coreApi;\n",
    );
    writeRepoFile(
      repo,
      'packages/core/src/cross.ts',
      "import { secret } from '../../engines/src/secret.js';\nexport const c = secret;\n",
    );

    const findings = runArchFitnessCheck(
      repo,
      ['scripts/release.ts', 'scripts/nested/helper.ts', 'evals/smoke.test.ts', 'packages/core/src/cross.ts'],
      { mode: 'strict' },
    );
    expect(findings.map((f) => ({ path: f.path, message: f.message }))).toEqual([
      {
        path: 'packages/core/src/cross.ts',
        message: 'Cross-package relative traversal import "../../engines/src/secret.js"',
      },
    ]);
  });
});
