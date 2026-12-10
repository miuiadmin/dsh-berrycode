import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * `ls-files` interception (git 2.56 + split-index + `core.untrackedCache` regression).
 *
 * The hardened executor calls `execFile` through the `node:child_process` ESM namespace, whose bindings cannot be spied
 * on, so the module is mocked whole-sale. Every invocation is delegated to the real `execFile` EXCEPT `git ... ls-files`,
 * which answers with `lsFilesPayload` and records its argv. `dropPhantomUntracked` therefore still runs against a real
 * temporary repository; only the listing the bug is about is synthetic. Tests that set no payload behave exactly as
 * before (no interception at all).
 */
const harness: { lsFilesPayload: string | null; lsFilesArgv: string[] } = { lsFilesPayload: null, lsFilesArgv: [] };

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: ((file: string, args: readonly string[], opts: unknown, cb: (...r: never[]) => void) => {
      if (file === 'git' && harness.lsFilesPayload !== null && args.includes('ls-files')) {
        harness.lsFilesArgv = [...args];
        setImmediate(() => (cb as never as (e: unknown, o: string, s: string) => void)(null, harness.lsFilesPayload!, ''));
        return { kill: () => undefined, on: () => undefined };
      }
      return (actual.execFile as never as (...x: unknown[]) => unknown)(file, args, opts, cb);
    }) as never,
  };
});

const { dropPhantomUntracked, listDirtyPaths, phantomCompareKey } = await import('../src/git-status.js');

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

afterEach(() => {
  harness.lsFilesPayload = null;
  harness.lsFilesArgv = [];
});

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'berry-r5-phantom-'));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'tracked.txt'), 'a\n');
  writeFileSync(join(repo, 'untracked.txt'), 'b\n');
  git(repo, ['add', 'tracked.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  writeFileSync(join(repo, 'tracked.txt'), 'a2\n');
  return repo;
}

describe('R5: tracked paths reported as untracked by status are dropped (git 2.56 + split-index + untrackedCache, CI)', () => {
  it('drops "?" entries that are in the index, keeps real untracked and tracked modifications, and is a no-op without "?" entries', async () => {
    const repo = initRepo();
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

  it('drops phantom entries when ls-files reports "./"-prefixed paths and status reports bare ones', async () => {
    const repo = initRepo();
    // Exactly the git 2.56 shape: ls-files answers "./x", status answers "x". Raw string comparison kept every tracked
    // file as a phantom untracked entry; normalized comparison must drop it and keep the genuine untracked file.
    harness.lsFilesPayload = './tracked.txt\0';
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
      { path: 'tracked.txt', untracked: false, status: '.M' },
    ];
    await dropPhantomUntracked(repo, out);
    expect(out.map((d) => `${d.status} ${d.path}`)).toEqual(['? untracked.txt', '.M tracked.txt']);
    // The listing must be literal: no pathspec/glob interpretation of any argument.
    expect(harness.lsFilesArgv).toContain('--literal-pathspecs');
    expect(harness.lsFilesArgv.filter((a) => a === 'ls-files')).toHaveLength(1);
  });

  it('normalizes both sides before comparing ("./" and redundant separators are equivalent)', () => {
    expect(phantomCompareKey('x')).toBe('x');
    expect(phantomCompareKey('./x')).toBe('x');
    expect(phantomCompareKey('././x')).toBe('x');
    expect(phantomCompareKey('./src/a.ts')).toBe('src/a.ts');
    expect(phantomCompareKey('src//a.ts')).toBe('src/a.ts');
  });
});