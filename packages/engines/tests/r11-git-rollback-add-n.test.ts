import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BerrycodeRuntimeState, BerrycodeServiceImpl, executeBerryCommand } from '../../dsh-host/src/index.js';
import { GitWorkspaceEngine, listDirtyPaths } from '../src/git-workspace.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepoWithOutside(files: Record<string, string>): { repo: string; dshHome: string; outsideFile: string } {
  const parent = makeTempDir('berry-r11-addn-');
  const repo = path.join(parent, 'repo');
  const dshHome = path.join(parent, 'dsh-home');
  const outsideFile = path.join(parent, 'outside.txt');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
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
  return { repo, dshHome, outsideFile };
}

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('R11-4: .A (git add -N) rollback removes file from disk and index so git status is clean and /berry cancel succeeds', () => {
  it('removes unauthorized .A hardlink file completely and allows /berry cancel', async () => {
    const { repo, dshHome, outsideFile } = initRepoWithOutside({ 'src/tracked.ts': 'export const ok = 1;\n' });
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const boot = await executeBerryCommand('/berry scope task', { sessionId: 'sess-addn-1', workspaceRoot: repo }, {
      state, service, config: { dshHome },
    });
    expect(boot.ok).toBe(true);

    const engine = new GitWorkspaceEngine({ dshHome });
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
    expect(res.rolledBackPaths).toContain('src/intent.ts');
    expect(fs.existsSync(intent)).toBe(false);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-secret\n');
    expect(gitSync(repo, ['status', '--porcelain'])).toBe('');
    expect(await listDirtyPaths(repo)).toEqual([]);

    const cancelRes = await executeBerryCommand('/berry cancel', { sessionId: 'sess-addn-1', workspaceRoot: repo }, {
      state, service, config: { dshHome },
    });
    expect(cancelRes.ok, cancelRes.text).toBe(true);
  });

  it('removes out-of-lease regular file staged with git add -N (.A) completely and leaves git status clean', async () => {
    const { repo, dshHome } = initRepoWithOutside({
      'src/allowed.ts': 'export const ok = 1;\n',
      'other/keep.ts': 'export const k = 1;\n',
    });
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    await executeBerryCommand('/berry scope task', { sessionId: 'sess-addn-2', workspaceRoot: repo }, {
      state, service, config: { dshHome },
    });

    const engine = new GitWorkspaceEngine({ dshHome });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    const rogue = path.join(repo, 'other/rogue.ts');
    fs.writeFileSync(rogue, 'export const rogue = 42;\n', 'utf8');
    gitSync(repo, ['add', '-N', 'other/rogue.ts']);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.rolledBackPaths).toContain('other/rogue.ts');
    expect(fs.existsSync(rogue)).toBe(false);
    expect(gitSync(repo, ['status', '--porcelain'])).toBe('');

    const cancelRes = await executeBerryCommand('/berry cancel', { sessionId: 'sess-addn-2', workspaceRoot: repo }, {
      state, service, config: { dshHome },
    });
    expect(cancelRes.ok, cancelRes.text).toBe(true);
  });
});
