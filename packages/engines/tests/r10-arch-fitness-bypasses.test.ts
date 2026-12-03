import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runArchFitnessCheck } from '../src/arch-fitness.js';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r10-arch-'));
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

describe('R10 P2: arch-fitness bypass fixes', () => {
  it('catches relative cross-package traversal imports via dirname(relPath) in zero-config and manifest forbid_imports', () => {
    const zeroRepo = makeTempRepo();
    writeRepoFile(zeroRepo, 'packages/engines/src/secret.ts', 'export const secret = 1;\n');
    writeRepoFile(zeroRepo, 'packages/core/shared/util.ts', 'export const util = 1;\n');
    writeRepoFile(zeroRepo, 'packages/core/src/a.ts', "import { secret } from '../../engines/src/secret.js';\nexport const a = secret;\n");
    writeRepoFile(zeroRepo, 'packages/core/src/sub/b.ts', "import { secret } from '../../../../packages/engines/src/secret.js';\nexport const b = secret;\n");
    writeRepoFile(zeroRepo, 'packages/core/src/ok.ts', "import { util } from '../shared/util.js';\nexport const ok = util;\n");

    const zeroFindings = runArchFitnessCheck(
      zeroRepo,
      ['packages/core/src/a.ts', 'packages/core/src/sub/b.ts', 'packages/core/src/ok.ts'],
      { mode: 'strict' },
    );
    expect(zeroFindings.map((f) => f.path).sort()).toEqual(['packages/core/src/a.ts', 'packages/core/src/sub/b.ts']);
    expect(zeroFindings.every((f) => f.message.includes('Cross-package relative traversal import'))).toBe(true);

    const manifestRepo = makeTempRepo();
    writeRepoFile(
      manifestRepo,
      '.berrycode/arch-manifest.yaml',
      [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/src/**"]',
        '    forbid_imports: ["packages/engines/**"]',
      ].join('\n'),
    );
    writeRepoFile(manifestRepo, 'packages/engines/src/secret.ts', 'export const secret = 1;\n');
    writeRepoFile(manifestRepo, 'packages/core/src/a.ts', "import { secret } from '../../engines/src/secret.js';\nexport const a = secret;\n");
    writeRepoFile(manifestRepo, 'packages/core/src/sub/b.ts', "import { secret } from '../../../../packages/engines/src/secret.js';\nexport const b = secret;\n");

    const inc = runArchFitnessCheck(manifestRepo, ['packages/core/src/a.ts', 'packages/core/src/sub/b.ts']);
    expect(inc.map((f) => f.path).sort()).toEqual(['packages/core/src/a.ts', 'packages/core/src/sub/b.ts']);

    // Also in git full-repo scan (gitGrepCandidates must not miss relative import specs)
    execFileSync('git', ['init', '-b', 'main'], { cwd: manifestRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: manifestRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@x.local'], { cwd: manifestRepo, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: manifestRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: manifestRepo, stdio: 'ignore' });
    const full = runArchFitnessCheck(manifestRepo);
    expect(full.map((f) => f.path).sort()).toEqual(['packages/core/src/a.ts', 'packages/core/src/sub/b.ts']);
  });

  it('matches compiledLayers globs against logical repo-relative path for intra-repo symlinks', () => {
    const repo = makeTempRepo();
    writeRepoFile(
      repo,
      '.berrycode/arch-manifest.yaml',
      [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/src/**"]',
        '    forbid_imports: ["node:*"]',
      ].join('\n'),
    );
    writeRepoFile(repo, 'shared/helper.ts', "import { readFileSync } from 'node:fs';\nexport const r = readFileSync;\n");
    mkdirSync(join(repo, 'packages/core/src'), { recursive: true });
    symlinkSync('../../../shared/helper.ts', join(repo, 'packages/core/src/link.ts'));

    const inc = runArchFitnessCheck(repo, ['packages/core/src/link.ts']);
    expect(inc).toHaveLength(1);
    expect(inc[0]).toMatchObject({
      analyzer: 'arch-manifest',
      severity: 'error',
      path: 'packages/core/src/link.ts',
      message: 'Layer core forbids import "node:fs"',
    });

    const full = runArchFitnessCheck(repo);
    expect(full.some((f) => f.path === 'packages/core/src/link.ts' && f.message.includes('node:fs'))).toBe(true);
  });

  it('scans non-git repo source files in zero-config strict mode when changedPaths is empty, while keeping warn/git-clean silent', () => {
    const repo = makeTempRepo();
    writeRepoFile(repo, 'packages/engines/src/secret.ts', 'export const secret = 1;\n');
    writeRepoFile(repo, 'packages/core/src/a.ts', "import { secret } from '../../engines/src/secret.js';\nexport const a = secret;\n");

    expect(runArchFitnessCheck(repo, [], { mode: 'warn' })).toEqual([]);
    const strictEmpty = runArchFitnessCheck(repo, [], { mode: 'strict' });
    expect(strictEmpty).toHaveLength(1);
    expect(strictEmpty[0]).toMatchObject({ analyzer: 'arch-builtin', severity: 'error', path: 'packages/core/src/a.ts' });

    const strictUndef = runArchFitnessCheck(repo, undefined, { mode: 'strict' });
    expect(strictUndef).toHaveLength(1);

    // Git-clean repo with empty changedPaths stays empty even in strict mode
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@x.local'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    expect(runArchFitnessCheck(repo, [], { mode: 'strict' })).toEqual([]);
  });
});
