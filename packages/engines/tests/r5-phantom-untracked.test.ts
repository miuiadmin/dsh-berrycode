import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dropPhantomUntracked, listDirtyPaths } from '../src/git-status.js';

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

describe('R5: tracked paths reported as untracked by status are dropped (git 2.56 + split-index + untrackedCache, CI)', () => {
  it('drops "?" entries that are in the index, keeps real untracked and tracked modifications, and is a no-op without "?" entries', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'berry-r5-phantom-'));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 't@t']);
    git(repo, ['config', 'user.name', 't']);
    writeFileSync(join(repo, 'tracked.txt'), 'a\n');
    writeFileSync(join(repo, 'untracked.txt'), 'b\n');
    git(repo, ['add', 'tracked.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(repo, 'tracked.txt'), 'a2\n');
    const real = await listDirtyPaths(repo);
    expect(new Set(real.map((d) => `${d.status} ${d.path}`))).toEqual(new Set(['? untracked.txt', '.M tracked.txt']));
    const phantom = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
      { path: 'tracked.txt', untracked: false, status: '.M' },
    ];
    await dropPhantomUntracked(repo, phantom);
    expect(new Set(phantom.map((d) => `${d.status} ${d.path}`))).toEqual(new Set(['? untracked.txt', '.M tracked.txt']));
    const clean = [{ path: 'tracked.txt', untracked: false, status: '.M' }];
    await dropPhantomUntracked(repo, clean);
    expect(clean).toHaveLength(1);
  });
});
