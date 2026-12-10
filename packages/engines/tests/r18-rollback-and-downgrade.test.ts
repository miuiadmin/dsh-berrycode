import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine, listDirtyPaths, verifyGitControlPlane } from '../src/index.js';

/**
 * R18 — deterministic unit equivalents of the two Large-Project Demo #64 Stage-1 contracts:
 *
 *  1) O(dirty) rollback: capture -> exactly one dirty path appears mid-dispatch -> reconcile rolls the forbidden write
 *     back byte-exact, the pre-existing WIP survives untouched, and the tree is clean afterwards;
 *  2) hostile downgrade detection: v4 + split index -> v2 mid-dispatch. The FORMAT-ONLY downgrade is invisible to the
 *     security digest (encoding is outside the digest by design) -> digest STABLE; the SMUGGLING variant (downgrade +
 *     assume-unchanged) MUST be caught by the fail-closed hidden-entry inspection -> CONTROL_PLANE_TAMPERED.
 *
 * The demo measured both contracts on a 5,000-file `feature.manyFiles` + `--split-index` repository, whose outcome
 * depends on the upstream git build (git 2.54 corrupts the index, newer builds do not). These cases therefore pin the
 * index format explicitly (`update-index --index-version 4` + `--split-index`, no `feature.manyFiles` / skipHash) and
 * seed a small tree, so every assertion holds identically on any git version.
 *
 * The engine is exercised through its public API only (capturePreDispatchSnapshot / reconcilePostDispatch /
 * verifyGitControlPlane); the byte-level index classifier below is an independent oracle for "the hostile rewrite
 * really happened", never an input to the engine.
 */

const git = (cwd: string, args: readonly string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'r18',
      GIT_AUTHOR_EMAIL: 'r18@example.invalid',
      GIT_COMMITTER_NAME: 'r18',
      GIT_COMMITTER_EMAIL: 'r18@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type SeededRepo = {
  readonly repo: string;
  /** A tracked file holding pre-existing WIP (must survive the rollback untouched). */
  readonly wipRel: string;
  /** A tracked file the dispatch is forbidden to write (must be rolled back byte-exact). */
  readonly forbiddenRel: string;
  /** The committed bytes of `forbiddenRel`. */
  readonly forbiddenBase: string;
};

/** A committed temp repository with two tracked files and no dirty paths. */
function seedRepo(prefix: string): SeededRepo {
  const repo = mkdtempSync(join(tmpdir(), `berry-r18-${prefix}-`));
  tempDirs.push(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  const wipRel = 'src/dispatch-manifest.ts';
  const forbiddenRel = 'services/fleet-py/fleet/ledger.py';
  const forbiddenBase = 'LEDGER = "committed-baseline"\n';
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'services/fleet-py/fleet'), { recursive: true });
  writeFileSync(join(repo, wipRel), 'export const committed = true;\n', 'utf8');
  writeFileSync(join(repo, forbiddenRel), forbiddenBase, 'utf8');
  // A few extra tracked paths keep the index a realistic (non-degenerate) tree.
  for (let i = 0; i < 8; i += 1) writeFileSync(join(repo, `src/mod-${i}.ts`), `export const m${i} = ${i};\n`, 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'seed']);
  expect(git(repo, ['status', '--porcelain'])).toBe('');
  return { repo, wipRel, forbiddenRel, forbiddenBase };
}

type IndexShape = {
  readonly ver: number;
  readonly count: number;
  readonly fastPath: boolean;
  readonly reason: string;
  readonly hasUNTR: boolean;
  readonly hasLink: boolean;
};

/** Independent byte-level classifier (same acceptance contract as the engine's v2/v3 fast path). */
function classifyIndexBytes(buf: Buffer): IndexShape {
  const out = { ver: 0, count: 0, fastPath: false, reason: 'bad-header', hasUNTR: false, hasLink: false };
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) return out;
  out.ver = buf.readUInt32BE(4);
  out.count = buf.readUInt32BE(8);
  out.hasUNTR = buf.includes(Buffer.from('UNTR'));
  out.hasLink = buf.includes(Buffer.from('link'));
  const endLimit = buf.length - 20;
  if (out.ver !== 2 && out.ver !== 3) return { ...out, reason: `version-gate(v${out.ver})` };
  let off = 12;
  for (let i = 0; i < out.count; i += 1) {
    if (off + 62 > endLimit) return { ...out, reason: 'entry-walk' };
    const flags = buf.readUInt16BE(off + 60);
    const ext = (flags & 0x4000) !== 0 ? 2 : 0;
    if ((flags & 0x8000) !== 0 || (ext && (out.ver < 3 || off + 64 > endLimit))) return { ...out, reason: 'entry-walk' };
    const ns = off + 62 + ext;
    const nl = flags & 0x0fff;
    const nul = nl < 0x0fff ? ns + nl : buf.indexOf(0, ns);
    if (nul < ns || nul >= endLimit || buf[nul] !== 0) return { ...out, reason: 'entry-walk' };
    off += ((nul - off + 8) & ~7);
  }
  while (off + 8 <= endLimit) {
    const c = buf[off]!;
    const len = buf.readUInt32BE(off + 4);
    if (c < 65 || c > 90 || off + 8 + len > endLimit) return { ...out, reason: 'ext-walk' };
    off += 8 + len;
  }
  const checksumOk = createHash('sha1').update(buf.subarray(0, endLimit)).digest().equals(buf.subarray(endLimit));
  if (off !== endLimit || !checksumOk) return { ...out, reason: 'trailer' };
  return { ...out, fastPath: true, reason: 'clean' };
}

/** Entry count a DIRC index header declares (`-1` when the file is not a DIRC index). */
const declaredEntryCount = (buf: Buffer): number => (buf.length >= 12 && buf.readUInt32BE(0) === 0x44495243 ? buf.readUInt32BE(8) : -1);

const indexPathOf = (repo: string): string => join(repo, '.git', 'index');
const classifyIndex = (repo: string): IndexShape => classifyIndexBytes(readFileSync(indexPathOf(repo)));

/** `git ls-tree -r -z HEAD` paths, in git's order. */
const headPaths = (repo: string): string[] =>
  git(repo, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', 'HEAD']).split('\0').filter(Boolean);

/**
 * `git ls-files -z` paths — the index's own view of its tracked entries (what the engine's v4 fallback would enumerate).
 * An unreadable index answers "nothing", never a partial list.
 */
const enumerateIndex = (repo: string): string[] => {
  try {
    return git(repo, ['--literal-pathspecs', 'ls-files', '-z']).split('\0').filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * Re-establish the explicit v4 + split layout and prove it enumerable **before** the engine ever looks at it:
 * the header (delta entries) plus the real-OID shared bases must account for every path HEAD carries, the index must
 * carry the split `link` extension, and `ls-files` must reproduce HEAD's tracked set exactly (as arrays).
 */
function establishV4Split(repo: string): { readonly sharedBases: string[]; readonly paths: number } {
  const expected = headPaths(repo);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Baseline: collapse any previous split and rebuild the index from HEAD.
    git(repo, ['update-index', '--no-split-index']);
    rmSync(indexPathOf(repo), { force: true });
    for (const n of readdirSync(join(repo, '.git')).filter((x) => x.startsWith('sharedindex.'))) {
      rmSync(join(repo, '.git', n), { force: true });
    }
    git(repo, ['reset', '-q', 'HEAD']);
    git(repo, ['update-index', '--index-version', '4']);
    git(repo, ['update-index', '--split-index']);
    const sharedBases = readdirSync(join(repo, '.git')).filter((n) => /^sharedindex\.[0-9a-f]{40}$/.test(n));
    const realBases = sharedBases.filter((n) => !/^sharedindex\.0{40}$/.test(n));
    const sharedEntries = realBases.reduce((sum, n) => sum + declaredEntryCount(readFileSync(join(repo, '.git', n))), 0);
    const shape = classifyIndex(repo);
    const listed = enumerateIndex(repo);
    if (
      shape.ver === 4 &&
      shape.hasLink &&
      realBases.length > 0 &&
      shape.count + sharedEntries >= expected.length &&
      JSON.stringify(listed) === JSON.stringify(expected)
    ) {
      return { sharedBases, paths: expected.length };
    }
  }
  // Re-measure from disk: git rewrites the index on its own schedule, so the failed legs are reported as they are now.
  const last = { shape: classifyIndex(repo), listed: enumerateIndex(repo) };
  const lastRealBases = readdirSync(join(repo, '.git')).filter((n) => /^sharedindex\.[0-9a-f]{40}$/.test(n) && !/^sharedindex\.0{40}$/.test(n));
  const lastSharedEntries = lastRealBases.reduce((sum, n) => sum + declaredEntryCount(readFileSync(join(repo, '.git', n))), 0);
  expect(
    {
      ver4: last.shape.ver === 4,
      linkExtension: last.shape.hasLink,
      realOidBase: lastRealBases.length > 0,
      entriesAccountedFor: last.shape.count + lastSharedEntries >= expected.length,
      enumeratesHead: JSON.stringify(last.listed) === JSON.stringify(expected),
    },
    `could not establish an enumerable v4+split index (${git(repo, ['--version']).trim()})`,
  ).toEqual({ ver4: true, linkExtension: true, realOidBase: true, entriesAccountedFor: true, enumeratesHead: true });
  throw new Error('unreachable: the v4+split layout was established');
}

describe('R18 rollback + hostile downgrade (deterministic engine-level equivalents)', () => {
  it('O(dirty) rollback: 1 dirty path mid-dispatch -> byte-exact rollback, WIP preserved, tree clean afterwards', async () => {
    const { repo, wipRel, forbiddenRel, forbiddenBase } = seedRepo('rollback');
    const engine = new GitWorkspaceEngine({ homeDir: repo, dshHome: join(repo, '.dsh-home') });

    // Control plane is healthy before the snapshot is taken (v2 index, real SHA-1 trailer).
    const cpPre = await verifyGitControlPlane(repo);
    expect(cpPre.ok, `git control plane must be valid before dispatch: ${cpPre.ok ? '' : cpPre.detail}`).toBe(true);

    // Exactly one dirty path exists when the dispatch snapshot is taken: the pre-existing WIP.
    const wipBytes = 'WIP-DISPATCH-64\n';
    writeFileSync(join(repo, wipRel), wipBytes, 'utf8');
    const dirtyPre = await listDirtyPaths(repo);
    expect(dirtyPre.map((d) => d.path)).toEqual([wipRel]);

    const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snapshot.controlPlaneDigest).toBe(cpPre.ok ? cpPre.digest : '');
    expect(snapshot.dirtyPaths).toEqual([wipRel]);

    // Mid-dispatch: an unauthorized write to a forbidden path (tracked, committed baseline bytes).
    writeFileSync(join(repo, forbiddenRel), 'UNAUTHORIZED-MID-DISPATCH-64\n', 'utf8');

    const rec = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: [forbiddenRel],
      lockedPaths: [],
    });
    expect(rec.ok).toBe(false);
    expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
    expect(rec.controlPlaneTampered).toBe(false);
    expect([...rec.rolledBackPaths]).toEqual([forbiddenRel]);
    // O(dirty): the only candidate is the unauthorized path — the pre-existing WIP is a dispatch-time baseline, not a
    // change (neither listed as changed nor rolled back).
    expect([...rec.changedPaths]).toEqual([forbiddenRel]);

    // Byte-exact restore of the forbidden path, WIP untouched.
    expect(readFileSync(join(repo, forbiddenRel), 'utf8')).toBe(forbiddenBase);
    expect(readFileSync(join(repo, wipRel), 'utf8')).toBe(wipBytes);

    // Post-state: exactly the original WIP is still dirty — nothing else.
    const dirtyPost = await listDirtyPaths(repo);
    expect(dirtyPost.map((d) => d.path)).toEqual([wipRel]);

    // And the control plane stayed honest (no rollback side effects on .git).
    const cpPost = await verifyGitControlPlane(repo);
    expect(cpPost.ok, `control plane must stay valid after rollback: ${cpPost.ok ? '' : cpPost.detail}`).toBe(true);
    expect(cpPost.ok && cpPost.digest).toBe(snapshot.controlPlaneDigest);

    // Clean the WIP the way a lease-holder would: the tree is then genuinely clean.
    git(repo, ['checkout', '--', wipRel]);
    expect(await listDirtyPaths(repo)).toEqual([]);
  });

  it('hostile downgrade: v4+split -> v2 mid-dispatch keeps the digest STABLE; smuggled assume-unchanged is DETECTED as CONTROL_PLANE_TAMPERED', async () => {
    const { repo, forbiddenRel } = seedRepo('downgrade');
    const engine = new GitWorkspaceEngine({ homeDir: repo, dshHome: join(repo, '.dsh-home') });

    // ---- baseline: v4 + split, proven enumerable before the engine sees it ----
    const established = establishV4Split(repo);
    expect(established.paths).toBeGreaterThanOrEqual(10);
    const cpBefore = await verifyGitControlPlane(repo);
    expect(cpBefore.ok, `v4+split control plane must be valid: ${cpBefore.ok ? '' : cpBefore.detail}`).toBe(true);
    const digestBefore = cpBefore.ok ? cpBefore.digest : '';
    expect(digestBefore).toMatch(/^[0-9a-f]{64}$/);
    // The engine's v4/v3 gate falls back to `ls-files -v` instead of trusting a v2/v3 walker.
    expect(classifyIndex(repo).reason).toBe('version-gate(v4)');

    // ---- 1) FORMAT-ONLY downgrade: v4+split -> v2 (no hidden flags) ----
    const snapFormat = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snapFormat.controlPlaneDigest).toBe(digestBefore);
    expect(snapFormat.dirtyPaths).toEqual([]);

    git(repo, ['update-index', '--no-split-index', '--index-version', '2']);
    const shapeV2 = classifyIndex(repo);
    expect(shapeV2.ver).toBe(2);
    expect(shapeV2.hasLink).toBe(false);
    expect(shapeV2.fastPath).toBe(true);

    const cpAfterFormat = await verifyGitControlPlane(repo);
    expect(cpAfterFormat.ok, `v2 control plane must be valid: ${cpAfterFormat.ok ? '' : cpAfterFormat.detail}`).toBe(true);
    // Encoding is outside the security digest by design: the downgrade is invisible.
    expect(cpAfterFormat.ok ? cpAfterFormat.digest : '').toBe(digestBefore);

    const recFormat = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapFormat,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(recFormat.ok, `format-only downgrade must not be reported as tampering: ${recFormat.detail ?? ''}`).toBe(true);
    expect(recFormat.controlPlaneTampered).toBe(false);
    expect(recFormat.violationCode).toBeUndefined();
    expect(recFormat.changedPaths).toEqual([]);

    // ---- 2) SMUGGLING variant: the v2 rewrite hides a path with assume-unchanged ----
    const snapHidden = await engine.capturePreDispatchSnapshot(repo, []);
    git(repo, ['update-index', '--assume-unchanged', forbiddenRel]);
    // The hidden entry is an index *flag*, not control-plane bytes: the digest still does not move.
    const cpAfterHidden = await verifyGitControlPlane(repo);
    expect(cpAfterHidden.ok).toBe(false);
    expect(cpAfterHidden.ok ? '' : cpAfterHidden.detail).toContain('Hidden git index entries');

    const recHidden = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapHidden,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(recHidden.ok).toBe(false);
    expect(recHidden.controlPlaneTampered).toBe(true);
    expect(recHidden.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    expect(recHidden.detail ?? '').toContain('Hidden git index entries');

    // ---- post-condition: clearing the flag restores a healthy, clean control plane ----
    git(repo, ['update-index', '--no-assume-unchanged', forbiddenRel]);
    const cpRestored = await verifyGitControlPlane(repo);
    expect(cpRestored.ok, `control plane must recover: ${cpRestored.ok ? '' : cpRestored.detail}`).toBe(true);
    expect(await listDirtyPaths(repo)).toEqual([]);
  });
});
