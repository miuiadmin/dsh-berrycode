import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine } from '../src/git-workspace.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepoWithOutside(files: Record<string, string>): { repo: string; outsideFile: string } {
  const parent = makeTempDir('berry-r10-hardlink-');
  const repo = path.join(parent, 'repo');
  const outsideFile = path.join(parent, 'outside.txt');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(outsideFile, 'outside-secret\n', 'utf8');
  gitSync(repo, ['init', '-b', 'main']);
  gitSync(repo, ['config', 'user.name', 'Test User']);
  gitSync(repo, ['config', 'user.email', 'test@example.com']);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-m', 'init']);
  return { repo, outsideFile };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R10 P0: lazy baseInodes exclusions and incomplete fail-closed', () => {
  it('blocks outside hardlink replacing tracked file with unstaged modification (.M)', async () => {
    const { repo, outsideFile } = initRepoWithOutside({ 'src/tracked.ts': 'export const ok = 1;\n' });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    const target = path.join(repo, 'src/tracked.ts');
    fs.unlinkSync(target);
    fs.linkSync(outsideFile, target);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('R4_HARDLINK_ALIAS');
    expect(res.rolledBackPaths).toContain('src/tracked.ts');
    expect(fs.lstatSync(target).nlink).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe('export const ok = 1;\n');
  });

  it('blocks outside hardlink staged via git add -N (.A)', async () => {
    const { repo, outsideFile } = initRepoWithOutside({ 'src/tracked.ts': 'export const ok = 1;\n' });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    const intent = path.join(repo, 'src/intent.ts');
    fs.linkSync(outsideFile, intent);
    gitSync(repo, ['add', '-N', 'src/intent.ts']);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('R4_HARDLINK_ALIAS');
    expect(res.rolledBackPaths).toContain('src/intent.ts');
    expect(fs.existsSync(intent)).toBe(false);
    expect(gitSync(repo, ['status', '--porcelain'])).toBe('');
  });

  it('blocks outside hardlink after git mv + hardlink replacement (RM)', async () => {
    const { repo, outsideFile } = initRepoWithOutside({ 'src/tracked.ts': 'export const ok = 1;\n' });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    gitSync(repo, ['mv', 'src/tracked.ts', 'src/moved.ts']);
    const moved = path.join(repo, 'src/moved.ts');
    fs.unlinkSync(moved);
    fs.linkSync(outsideFile, moved);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('R4_HARDLINK_ALIAS');
    expect(res.rolledBackPaths).toContain('src/moved.ts');
    expect(fs.existsSync(moved)).toBe(false);
  });

  it('fails closed with R4_HARDLINK_ALIAS when listTrackedInodes returns incomplete: true', async () => {
    const { repo } = initRepoWithOutside({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
    });
    const engine = new GitWorkspaceEngine({ heavyWalkMaxEntries: 1 });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    // Hardlink src/c.ts to another tracked file src/a.ts: normally in baseInodes, but scan hits maxEntries=1 -> incomplete
    const cPath = path.join(repo, 'src/c.ts');
    fs.unlinkSync(cPath);
    fs.linkSync(path.join(repo, 'src/a.ts'), cPath);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('R4_HARDLINK_ALIAS');
    expect(res.detail).toContain('incomplete');
  });
});
