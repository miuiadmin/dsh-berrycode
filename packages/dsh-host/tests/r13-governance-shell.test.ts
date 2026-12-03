import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateWrite, isGovernanceProtectedPath } from '@berrycode/core';
import { checkShellResolvedPaths } from '../src/bridges/firewall-shell-paths.js';

const git = (cwd: string, argv: readonly string[]): void => {
  execFileSync('git', [...argv], { cwd, stdio: 'ignore' });
};

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'berry-r13-gov-'));
  git(root, ['init', '-b', 'main']);
  mkdirSync(join(root, '.agents', 'tools'), { recursive: true });
  writeFileSync(join(root, '.agents', 'tools', 'check-docs.mjs'), '// hook\n');
  writeFileSync(join(root, 'AGENTS.md'), '# agents\n');
  return root;
}

const shell = (root: string, script: string, activeRun = true) =>
  checkShellResolvedPaths({
    script,
    cwd: root,
    realRepoRoot: root,
    dshHome: join(root, '..', 'dsh'),
    homeDir: join(root, '..', 'home'),
    activeRun,
  });

describe('R13-P0-1: shell writes into the governance write zone are denied like the write tool', () => {
  it('rejects append/redirect into governance files and protected prompt roots', () => {
    const root = repo();
    try {
      for (const script of [
        'echo x >> ./.agents/tools/check-docs.mjs',
        'echo x >> .agents/./tools/check-docs.mjs',
        'echo x >> ./AGENTS.md',
        'echo hi > .agents/AGENTS.md',
        'printf hacked > CLAUDE.md',
        'echo x > .berrycode/arch-manifest.yaml',
      ]) {
        const v = shell(root, script);
        expect(v, script).not.toBeNull();
        expect(v?.code, script).toBe('R1_CONTROL_PLANE');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the documented write-note exception writable', () => {
    const root = repo();
    try {
      mkdirSync(join(root, '.agents', 'notes', 'implemented'), { recursive: true });
      expect(shell(root, 'echo ok >> .agents/notes/implemented/decision.md')).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves non-governance writes alone', () => {
    const root = repo();
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      expect(shell(root, 'echo ok > src/app.ts')).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R13-P0-2: dot segments after a protected name must not defeat the segment match', () => {
  it('normalises . and .. before matching governance / credential segments', () => {
    const root = repo();
    try {
      for (const rel of ['AGENTS.md/.gitconfig', 'sub/./AGENTS.md', 'a/../AGENTS.md', '.agents/tools/check-docs.mjs']) {
        expect(isGovernanceProtectedPath(rel), rel).toBe(true);
      }
      for (const rel of ['AGENTS.md/.gitconfig', 'sub/./AGENTS.md']) {
        expect(evaluateWrite({ paths: [join(root, rel)], tool: 'write' }, {
          repoRoot: root, dshHome: join(root, '..', 'dsh'), homeDir: join(root, '..', 'home'),
          lockedTestPaths: [], lockedClosurePaths: [], forbiddenGlobs: [],
        }).ok, rel).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
