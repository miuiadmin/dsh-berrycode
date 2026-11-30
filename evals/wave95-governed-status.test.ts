import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitStatusUnavailableError, GitWorkspaceEngine } from '../packages/engines/src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitTry(cwd: string, args: readonly string[]): { readonly status: number; readonly stderr: string } {
  try {
    execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    return { status: typeof e.status === 'number' ? e.status : 1, stderr: String(e.stderr ?? '') };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/**
 * Corrupt-on-disk recipe (discovered empirically on git 2.54.0, deterministic on
 * macOS and Linux): rewrite BOTH v2 index entries to the SAME path with an equal
 * byte length (`aa.txt`/`bb.txt` -> `cc.txt`, 6 bytes each) and re-seal the index
 * SHA-1 trailer. The index stays structurally valid, so `git ls-files` still
 * exits 0 (it prints `cc.txt` twice), but `git status --porcelain=v2` performs
 * rename detection, sees two HEAD->index renames onto the same target, and dies
 * with exactly `BUG: wt-status.c:585: multiple renames on the same target? how?`
 * (SIGABRT, non-zero exit), which is the failure our engine must govern.
 *
 * Why not truncate/garble? git 2.54 status silently tolerates or auto-rebuilds a
 * truncated / checksum-corrupted index (exit 0), so it never reaches the failure
 * path. The duplicate-rename-target recipe is the reliable one.
 */
function corruptIndexDuplicateRenameTargets(indexPath: string): void {
  const buf = readFileSync(indexPath);
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) throw new Error('not a git index');
  const count = buf.readUInt32BE(8), end = buf.length - 20;
  let off = 12;
  for (let i = 0; i < count; i += 1) {
    const flags = buf.readUInt16BE(off + 60), ext = (flags & 0x4000) ? 2 : 0;
    const nameStart = off + 62 + ext, nameLen = flags & 0x0fff, nul = nameLen < 0x0fff ? nameStart + nameLen : buf.indexOf(0, nameStart);
    if (nul - nameStart !== 6) throw new Error(`unexpected index path length ${nul - nameStart}`);
    buf.write('cc.txt', nameStart, 'utf8');
    off += ((nul - off) + 8) & ~7;
  }
  buf.write(createHash('sha1').update(buf.subarray(0, end)).digest().toString('hex'), end, 'hex');
  writeFileSync(indexPath, buf);
}

describe('Wave 95 — git-status failure is a governed fail-closed outcome (FIREWALL_BLOCKED), not a raw throw', () => {
  it('listDirtyInternal failure surfaces typed: reconcile returns ok:false/FIREWALL_BLOCKED and capture throws an error whose .code is FIREWALL_BLOCKED', async () => {
    const repo = makeTempDir('berry-w95-status-');
    gitSync(repo, ['init', '-b', 'main']);
    gitSync(repo, ['config', 'user.name', 'Test User']);
    gitSync(repo, ['config', 'user.email', 'test@example.com']);
    gitSync(repo, ['config', 'status.renames', 'true']);
    // Identical content so rename detection reaches 100% and hits the wt-status BUG.
    writeFileSync(join(repo, 'aa.txt'), 'same-content-for-rename\n', 'utf8');
    writeFileSync(join(repo, 'bb.txt'), 'same-content-for-rename\n', 'utf8');
    gitSync(repo, ['add', '-A']);
    gitSync(repo, ['commit', '-m', 'init']);
    gitSync(repo, ['update-index', '--index-version', '2']);

    const engine = new GitWorkspaceEngine();
    // Capture while the index is still healthy: the mirror + digest must survive
    // the later index-byte corruption (index bytes are not part of the digest).
    const snapshot = await engine.capturePreDispatchSnapshot(repo, []);

    corruptIndexDuplicateRenameTargets(join(repo, '.git', 'index'));
    expect(gitSync(repo, ['ls-files']).split('\n').filter(Boolean)).toEqual(['cc.txt', 'cc.txt']);
    const statusProbe = gitTry(repo, ['status', '--porcelain=v2', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']);
    expect(statusProbe.status).not.toBe(0);
    expect(statusProbe.stderr).toContain('BUG: wt-status.c:585: multiple renames on the same target? how?');

    // (a) reconcilePostDispatch must NEVER let GitStatusUnavailableError escape.
    const reconcile = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot, lockedPaths: [], forbiddenGlobs: [] });
    expect(reconcile.ok).toBe(false);
    expect(reconcile.violationCode).toBe('FIREWALL_BLOCKED');
    expect(reconcile.controlPlaneTampered).toBe(false);
    expect(reconcile.changedPaths).toEqual([]);
    expect(reconcile.rolledBackPaths).toEqual([]);
    expect(reconcile.detail).toContain('git status unavailable');
    expect(reconcile.detail).toContain('BUG: wt-status.c:585');

    // (b) capturePreDispatchSnapshot must refuse dispatch by throwing the typed
    // error, classified by `.code` (never `instanceof`) across HMR boundaries.
    const escaped = await engine.capturePreDispatchSnapshot(repo, []).then(() => null, (err: unknown) => err);
    expect(escaped).toBeInstanceOf(GitStatusUnavailableError);
    expect((escaped as { code?: string }).code).toBe('FIREWALL_BLOCKED');
    expect((escaped as Error).name).toBe('GitStatusUnavailableError');
    expect((escaped as Error).message).toContain('git status unavailable');
  }, 60_000);
});
