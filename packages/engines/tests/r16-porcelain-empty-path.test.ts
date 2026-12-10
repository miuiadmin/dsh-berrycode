import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listDirtyPaths, parsePorcelainV2Records, type DirtyPathEntry } from '../src/index.js';

const NUL = String.fromCharCode(0);
const H = '0123456789abcdef0123456789abcdef01234567';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      execFileSync('rm', ['-rf', dir]);
    } catch {
      // best effort
    }
  }
});

function parse(stdout: string) {
  const out: DirtyPathEntry[] = [];
  const ignoredTruncated = parsePorcelainV2Records(
    tmpdir(),
    stdout,
    out,
    new Map<string, string>(),
    new Map<string, string>(),
    new Map<string, string>(),
  );
  return { out, truncated: ignoredTruncated === true };
}

describe('R16: porcelain v2 records without a path never reach the dirty list', () => {
  it('drops an index-only `AD` record with an empty path and keeps every genuine record', () => {
    // Real shape: `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`; an `AD` record whose path is empty ends with a space.
    const adEmpty = `1 AD N... N... 100644 100644 ${H} ${H} `;
    const stdout = [
      adEmpty, // empty path — must be dropped
      `1 .M N... 100644 100644 100644 ${H} ${H} modified.txt`,
      `1 D. N... 100644 100644 100644 ${H} ${H} gone-from-index.txt`,
      `? untracked.txt`,
      `u UU N... 100644 100644 100644 100644 ${H} ${H} ${H} conflicted.txt`,
      '', // trailing NUL terminator
    ].join(NUL);
    const { out } = parse(stdout);
    expect(out.some((e) => e.path === '')).toBe(false);
    expect(out.map((e) => `${e.status} ${e.path}`)).toEqual([
      '.M modified.txt',
      'D. gone-from-index.txt',
      '? untracked.txt',
      'UU conflicted.txt',
    ]);
  });

  it('keeps a real `AD` record and a path-less record never creates an index or rename entry', () => {
    const indexEntries = new Map<string, string>();
    const renames = new Map<string, string>();
    const out: DirtyPathEntry[] = [];
    const stdout = [
      `1 AD N... N... 100644 100644 ${H} ${H} `,
      `2 R. N... 100644 100644 100644 ${H} ${H} R100 new-name.txt`,
      `1 AD N... N... 100644 100644 ${H} ${H} real-ad.txt`,
      '',
    ].join(NUL);
    // `-z` for record type 2 puts the ORIGINAL path in the next NUL token.
    const tokens = stdout.split(NUL);
    const withOrig = [tokens[0], tokens[1], 'old-name.txt', tokens[2], tokens[3]].join(NUL);
    parsePorcelainV2Records(tmpdir(), withOrig, out, indexEntries, renames, new Map<string, string>());
    expect(out.some((e) => e.path === '')).toBe(false);
    expect(out.map((e) => `${e.status} ${e.path}`)).toEqual(['R. new-name.txt', 'R_ORIG old-name.txt', 'AD real-ad.txt']);
    expect([...indexEntries.keys()].sort()).toEqual(['new-name.txt', 'old-name.txt', 'real-ad.txt'].sort());
    expect(renames.get('old-name.txt')).toBe('new-name.txt');
  });

  it('drops an empty path on every record type (1/2/u/?/!) without touching neighbours', () => {
    const stdout = [
      `? `,
      `! `,
      `1 .M N... 100644 100644 100644 ${H} ${H} keep-a.txt`,
      `u UU N... 100644 100644 100644 100644 ${H} ${H} ${H} `,
      `2 R. N... 100644 100644 100644 ${H} ${H} R100 `,
      'orphaned-orig.txt',
      '',
    ].join(NUL);
    const { out } = parse(stdout);
    expect(out.some((e) => e.path === '')).toBe(false);
    // The rename record's original path is only paired with a non-empty destination, so the orphan token is ignored.
    expect(out.map((e) => `${e.status} ${e.path}`)).toEqual(['.M keep-a.txt']);
  });
});

describe('R16: listDirtyPaths end to end (real git, empty-path `AD` record)', () => {
  it('reports no empty-path entry and keeps the other dirty entries', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'berry-r16-empty-path-'));
    tempDirs.push(repo);
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 't@t']);
    git(repo, ['config', 'user.name', 't']);
    writeFileSync(join(repo, 'modified.txt'), 'b\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(repo, 'modified.txt'), 'b2\n');
    writeFileSync(join(repo, 'untracked.txt'), 'c\n');
    // Index-only add followed by a worktree delete: the status shape that historically produced the empty path.
    writeFileSync(join(repo, 'added-then-deleted.txt'), 'x\n');
    git(repo, ['add', 'added-then-deleted.txt']);
    execFileSync('rm', ['-f', join(repo, 'added-then-deleted.txt')]);
    const dirty = await listDirtyPaths(repo);
    expect(dirty.some((e) => e.path === '')).toBe(false);
    const seen = new Set(dirty.map((e) => `${e.status} ${e.path}`));
    expect(seen).toContain('.M modified.txt');
    expect(seen).toContain('? untracked.txt');
  });
});
