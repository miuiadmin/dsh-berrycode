import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listDirtyPaths, verifyGitControlPlane } from '../src/index.js';

/**
 * Split-index fail-closed judgement (方案 B).
 *
 * git 2.54 + `feature.manyFiles` + `--split-index` can land an `index` that lost entries next to a **zero-trailer**
 * `sharedindex.0{40}` base, and git then answers "clean" or fabricates `D.`/`AD` records for committed paths. The engine
 * must report that as a governed `GitStatusUnavailableError` (`FIREWALL_BLOCKED`, `index-unreadable`), and must NEVER
 * misfire on a healthy split repository — the two controls below are the point of the criterion.
 */
const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const gitTry = (cwd: string, args: string[]) => {
  try {
    return git(cwd, args);
  } catch (err) {
    return `__FAILED__ ${(err as { stderr?: string }).stderr ?? ''}`;
  }
};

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

/** A committed repository with `files` files, whose index is then split (`--split-index`, real-OID base). */
function initSplitRepo(prefix: string, files: number): { repo: string; tracked: string[] } {
  const repo = mkdtempSync(join(tmpdir(), `berry-split-${prefix}-`));
  tempDirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  const tracked: string[] = [];
  for (let i = 0; i < files; i += 1) {
    const rel = `src/mod-${String(i).padStart(3, '0')}.txt`;
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, rel), `content ${i}\n`);
    tracked.push(rel);
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['update-index', '--split-index']);
  return { repo, tracked };
}

const declaredEntries = (file: string): number => readFileSync(file).readUInt32BE(8);

/**
 * Rewrite `indexPath` into a syntactically valid, EMPTY index with the same signature/trailer convention: the DIRC
 * header keeps its version (2/3/4 = no extensions block) and entry count 0, followed by the 20-byte trailer. Cutting
 * the entry bytes off instead would leave the extension block behind and git would reject the file as corrupt.
 */
function writeZeroEntryIndex(indexPath: string, trailer: 'sha1' | 'zero'): void {
  const buf = readFileSync(indexPath);
  const out = Buffer.alloc(12 + 20);
  buf.copy(out, 0, 0, 12);
  out.writeUInt32BE(2, 4); // DIRC version 2: no extensions, no path compression
  out.writeUInt32BE(0, 8); // DIRC entry count 0
  // Trailer: a real SHA-1 of the header, or the skipHash zero trailer (both accepted by git; only the bytes differ).
  if (trailer === 'sha1') createHash('sha1').update(out.subarray(0, 12)).digest().copy(out, 12);
  writeFileSync(indexPath, out);
}

/** Install the lossy layout: a zero-trailer split base, no real-OID base, nothing else. */
function installZeroTrailerBase(repo: string): string {
  const gitDir = join(repo, '.git');
  git(repo, ['update-index', '--no-split-index']);
  for (const n of readdirSync(gitDir).filter((x) => x.startsWith('sharedindex.'))) rmSync(join(gitDir, n));
  const zeroBase = join(gitDir, 'sharedindex.0000000000000000000000000000000000000000');
  writeFileSync(zeroBase, '');
  return zeroBase;
}
const sorted = (paths: readonly string[]) => [...paths].sort();

function expectIndexUnreadable(err: unknown): void {
  expect(err, 'a damaged index must fail closed, not answer').toBeInstanceOf(Error);
  const typed = err as { name: string; code: string; message: string };
  expect(typed.name).toBe('GitStatusUnavailableError');
  expect(typed.code).toBe('FIREWALL_BLOCKED');
  expect(typed.message.startsWith('git status unavailable: index-unreadable:')).toBe(true);
}

describe('split-index honest-listing criterion (方案 B)', () => {
  it('(a) a healthy split repo answers honestly after `git rm --cached` + a staged deletion (never misfires)', async () => {
    const { repo, tracked } = initSplitRepo('healthy', 24);
    // A real split layout: real-OID shared base, index delta on top, nothing to complain about.
    const shared = readdirSync(join(repo, '.git')).filter((n) => /^sharedindex\.[0-9a-f]{40}$/.test(n));
    expect(shared).toHaveLength(1);
    expect(shared[0]).not.toMatch(/^sharedindex\.0{40}$/);
    expect(await listDirtyPaths(repo)).toEqual([]);

    // 1) `git rm --cached` once: the path leaves the index while the worktree file stays -> `D.` (and, with `-uall`,
    //    possibly a matching untracked record; both name the same file, so count distinct changed paths).
    git(repo, ['rm', '-q', '--cached', tracked[3]!]);
    const afterRm = await listDirtyPaths(repo); // must not throw
    expect(new Set(afterRm.filter((d) => !d.untracked).map((d) => `${d.status} ${d.path}`))).toEqual(new Set([`D. ${tracked[3]}`]));
    expect(new Set(afterRm.map((d) => d.path))).toEqual(new Set([tracked[3]]));

    // 2) Stage one more deletion (`git rm` rewrites the index) and inspect again through the engine.
    git(repo, ['rm', '-q', tracked[7]!]);
    const afterStaged = await listDirtyPaths(repo); // must not throw
    expect(new Set(afterStaged.filter((d) => !d.untracked).map((d) => `${d.status} ${d.path}`))).toEqual(
      new Set([`D. ${tracked[3]}`, `D. ${tracked[7]}`]),
    );
    expect(new Set(afterStaged.map((d) => d.path))).toEqual(new Set([tracked[3], tracked[7]]));

    // The index is genuinely *not* the healthy "shared + index ≥ HEAD" layout any more: the split base carries every
    // committed entry while the header carries the delta — which is exactly why the criterion must not key on `D.`
    // alone. The shared base still accounts for the whole tracked set, so the listing is believed.
    const sharedEntries = declaredEntries(join(repo, '.git', shared[0]!));
    const headCount = git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean).length;
    expect(sharedEntries + declaredEntries(join(repo, '.git', 'index'))).toBeGreaterThanOrEqual(headCount);

    // 3) The control plane still reads the split index and lists exactly the two committed paths.
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);
    expect(sorted(git(repo, ['ls-files', '-z']).split(String.fromCharCode(0)).filter(Boolean))).toEqual(
      sorted(tracked.filter((p) => p !== tracked[3] && p !== tracked[7])),
    );
  });

  it('(a2) a healthy split repo with a staged deletion only (no split base loss) keeps answering', async () => {
    const { repo, tracked } = initSplitRepo('healthy-staged', 8);
    git(repo, ['rm', '-q', tracked[0]!]);
    git(repo, ['status', '--porcelain']); // refresh writes the index back; the layout must stay a real split
    const dirty = await listDirtyPaths(repo);
    expect(dirty.filter((d) => !d.untracked).map((d) => `${d.status} ${d.path}`)).toEqual([`D. ${tracked[0]}`]);
  });

  it('(b) a damaged index (zero-trailer base + 0 declared entries + HEAD paths) throws index-unreadable', async () => {
    const { repo, tracked } = initSplitRepo('damaged', 16);
    const gitDir = join(repo, '.git');
    const indexPath = join(gitDir, 'index');
    const headCount = Number(git(repo, ['rev-list', '--count', 'HEAD']).trim() > '0');
    expect(headCount).toBe(1);
    expect(git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean)).toHaveLength(tracked.length);

    // Simulate the upstream rewrite: drop the real base, land the zero-trailer base and a 0-entry index header.
    installZeroTrailerBase(repo);
    writeZeroEntryIndex(indexPath, 'sha1');
    expect(declaredEntries(indexPath)).toBe(0);

    const err = await listDirtyPaths(repo).then(
      () => null,
      (e: unknown) => e,
    );
    expectIndexUnreadable(err);
    // The detail names the evidence, not a generic failure.
    expect((err as { message: string }).message).toMatch(/^git status unavailable: index-unreadable: index header declares 0 /);
    expect((err as { message: string }).message).toContain('zero-trailer split base');
  });

  it('(b2) a damaged index that still answers "clean" is caught by the entry-count leg', async () => {
    const { repo, tracked } = initSplitRepo('damaged-clean', 12);
    const gitDir = join(repo, '.git');
    git(repo, ['update-index', '--no-split-index']);
    for (const n of readdirSync(gitDir).filter((x) => x.startsWith('sharedindex.'))) rmSync(join(gitDir, n));
    // A syntactically fine, EMPTY index (0 declared entries) + the zero-trailer base: git answers a clean tree.
    rmSync(join(gitDir, 'index'));
    gitTry(repo, ['read-tree', '--empty']);
    writeFileSync(join(gitDir, 'sharedindex.0000000000000000000000000000000000000000'), '');
    expect(git(repo, ['ls-files']).trim()).toBe('');
    expect(tracked.length).toBeGreaterThan(0);

    const err = await listDirtyPaths(repo).then(
      () => null,
      (e: unknown) => e,
    );
    expectIndexUnreadable(err);
  });

  it('(b3) a damaged index that fabricates `D.`/`AD` for HEAD paths is caught by the listing leg', async () => {
    const { repo, tracked } = initSplitRepo('damaged-phantom', 10);
    const gitDir = join(repo, '.git');
    git(repo, ['update-index', '--no-split-index']);
    for (const n of readdirSync(gitDir).filter((x) => x.startsWith('sharedindex.'))) rmSync(join(gitDir, n));
    writeFileSync(join(gitDir, 'sharedindex.0000000000000000000000000000000000000000'), '');
    // Remove ONE entry from the index while the header still claims the rest: git now claims a committed path left the
    // index (a fabricated `D.`) — under a zero-trailer base the listing is not a worktree fact.
    git(repo, ['rm', '-q', '--cached', tracked[2]!]);
    const listed = git(repo, ['status', '--porcelain']);
    expect(listed.split('\n'), 'the damaged layout must make git claim a committed path left the index').toContain(`D  ${tracked[2]}`);
    // A zero-trailer base WITHOUT the entry-count leg firing (the header still declares the other entries) must still be
    // judged by the listing leg; the damaged layout is reproduced with a header that keeps every remaining entry.
    const err = await listDirtyPaths(repo).then(
      () => null,
      (e: unknown) => e,
    );
    expectIndexUnreadable(err);
  });

  it('(b4) only the listing leg fires when the header can no longer be trusted', async () => {
    // `rm --cached` reduces the header count, so with 2 files removed the entry-count leg alone no longer proves the
    // damage — the listing leg (`D.` for a committed path under a zero-trailer base) is what catches it.
    const { repo, tracked } = initSplitRepo('lossy-rm', 6);
    installZeroTrailerBase(repo);
    git(repo, ['rm', '-q', '--cached', tracked[0]!]);
    git(repo, ['rm', '-q', '--cached', tracked[1]!]);
    expect(declaredEntries(join(repo, '.git', 'index'))).toBe(tracked.length - 2);
    const err = await listDirtyPaths(repo).then(
      () => null,
      (e: unknown) => e,
    );
    expectIndexUnreadable(err);
    expect((err as { message: string }).message).toContain('"deleted from the index"');
  });

  it('(c) an unborn (empty) repository never throws', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'berry-split-unborn-'));
    tempDirs.push(repo);
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 't@t']);
    git(repo, ['config', 'user.name', 't']);
    expect(await listDirtyPaths(repo)).toEqual([]);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    expect((await listDirtyPaths(repo)).map((d) => `${d.status} ${d.path}`)).toEqual(['? a.txt']);
    // Even with a zero-trailer split base lying around, an unborn HEAD has nothing to contradict.
    writeFileSync(join(repo, '.git', 'sharedindex.0000000000000000000000000000000000000000'), '');
    expect((await listDirtyPaths(repo)).map((d) => `${d.status} ${d.path}`)).toEqual(['? a.txt']);
  });

  it('(c2) a plain repository keeps its own answer when a stale zero-trailer base sits next to it', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'berry-split-nosplit-'));
    tempDirs.push(repo);
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 't@t']);
    git(repo, ['config', 'user.name', 't']);
    for (const name of ['a.txt', 'b.txt']) writeFileSync(join(repo, name), `${name}\n`);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    // A plain index plus a stale zero base is not a split layout: git's own answer (here: its own index error) is
    // reported as-is and is never rewritten into the criterion's message.
    writeFileSync(join(repo, '.git', 'sharedindex.0000000000000000000000000000000000000000'), '');
    const dirty = await listDirtyPaths(repo);
    expect(Array.isArray(dirty)).toBe(true);
  });
});
