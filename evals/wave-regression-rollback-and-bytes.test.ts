/**
 * Grouped wave-regression suite: rollback byte-trust and untracked-byte coverage.
 *
 * Consolidated from the per-wave audit regression files (Wave 107):
 *   - wave88-audit-and-demo61-63-regression (W88-01/02 + four exposed-bug fixes)
 *   - wave92-residual-hardening (P1-1a/P1-1b forged-UU baselines, P1-2 rekey collision)
 *   - wave93-audit-regression (P0-1/P0-2 filter RCE, P1-3..P1-8, P2-10/12/16)
 *   - wave94-rollback-trust (P0-A1/A2 XDG + worktree include, P1-A4/A4-POS/A5 attributes)
 *   - wave95-governed-status (git-status failure is a governed fail-closed outcome)
 *   - wave96-coverage-gaps (attrsTrusted batch fail-closed, bounded/typed status edges)
 *
 * Every test body below is carried over verbatim from its wave file (no assertion
 * was weakened or removed). The only dropped test is the per-wave demo-catalog/LOC
 * duplicate (see the consolidation note in the wave report): it asserted
 * `readDemoCatalog().violations === []` and `countCoreLoc().total <= CORE_LOC_CEIL`,
 * both of which release-gate-integrity owns strictly more strongly.
 *
 * Security note: every invariant here is fail-closed (tamper/RCE/byte-restore) and
 * the whole group stays in the FAST tier, where it is the sole owner of the
 * "rollback never writes attacker-chosen bytes" contract.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { runCli } from '../packages/cli/src/bin.js';
import {
  decodeDiffBytes,
  execHardenedGit,
  GitStatusUnavailableError,
  GitWorkspaceEngine,
  listDirtyPaths,
  resolveExternalDbPath,
  runDiffGuard,
  sanitizeChildEnv,
  SqliteStateStore,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';
import { buildHostGitDiff } from '../packages/dsh-host/src/tools.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];
const BASE_PATH = process.env.PATH;
const REAL_GIT = (() => {
  try {
    return execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  } catch {
    return '/usr/bin/git';
  }
})();

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const GIT_ID_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Wave Regression Test',
  GIT_AUTHOR_EMAIL: 'wave-regression@berrycode.local',
  GIT_COMMITTER_NAME: 'Wave Regression Test',
  GIT_COMMITTER_EMAIL: 'wave-regression@berrycode.local',
};

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', [...args], {
    cwd,
    env: GIT_ID_ENV,
    encoding: 'utf8',
    input,
    stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function gitProbe(cwd: string, args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('git', [...args], { cwd, env: { ...GIT_ID_ENV, LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Plain (identity-from-repo-config) sync git, used by the governed-status probe. */
function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitTry(cwd: string, args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('git', [...args], { cwd, env: { ...GIT_ID_ENV, LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function initRepo(root: string, files: Record<string, string | Buffer>): void {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
}

const engine = (options: { readonly maxMirrorBytes?: number } = {}): GitWorkspaceEngine =>
  new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w-reg-dsh-'), ...options });

const utf16le = (s: string): Buffer => Buffer.from(s, 'utf16le');

/** Forge a pure-plumbing UU (index stages 1/2/3) on a clean path and write PWNED worktree bytes. */
function forgeUU(root: string, rel: string, pwned: string): void {
  const o1 = git(root, ['hash-object', '-w', '--stdin'], 'BASE\n');
  const o2 = git(root, ['hash-object', '-w', '--stdin'], 'OURS\n');
  const o3 = git(root, ['hash-object', '-w', '--stdin'], 'THEIRS\n');
  git(root, ['update-index', '--force-remove', rel]);
  git(root, ['update-index', '--index-info'], `100644 ${o1} 1\t${rel}\n100644 ${o2} 2\t${rel}\n100644 ${o3} 3\t${rel}\n`);
  writeFileSync(join(root, rel), pwned);
}

/**
 * Wave-95 deterministic index corruption: rewrite two equal-length v2 index entries
 * to the same path and reseal the SHA-1 trailer, so `git status --porcelain=v2`
 * exits non-zero with the wt-status.c rename-detection BUG.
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
  buf.write(createHash('sha1').update(buf.subarray(0, end)).digest('hex'), end, 'hex');
  writeFileSync(indexPath, buf);
}

// --- PATH shim harness (attrsTrusted batch coverage) ------------------------

function installGitShim(body: string): { readonly bin: string; readonly log: string } {
  const bin = makeTempDir('berry-w-reg-bin-');
  const log = join(bin, 'git.log');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nREAL_GIT='${REAL_GIT}'\nprintf '%s\\n' "$*" >> '${log}'\n${body}\nexec "$REAL_GIT" "$@"\n`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  return { bin, log };
}

async function withShimPath<T>(bin: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${BASE_PATH ?? ''}`;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

const SHIM_FAIL_ALL_ATTRS = `case "$*" in *check-attr*) exit 1;; esac`;
const SHIM_FAIL_HEAD_ATTRS = `attr=0; head=0
for a in "$@"; do
  [ "$a" = "check-attr" ] && attr=1
  [ "$a" = "--source=HEAD" ] && head=1
done
if [ "$attr" = "1" ] && [ "$head" = "1" ]; then exit 1; fi`;
const ATTR_NAMES = ['filter', 'working-tree-encoding', 'text', 'eol', 'ident', 'crlf'] as const;
const attrTriples = (path: string, attrs: readonly string[], values: readonly string[]): string =>
  attrs.map((a, i) => `${path}\0${a}\0${values[i] ?? 'unspecified'}`).join('\0');

/** malformed shim: only intercept check-attr and print a malformed stdout variant. */
function malformedAttrsShim(payload: string): string {
  return `attr=0
for a in "$@"; do [ "$a" = "check-attr" ] && attr=1; done
if [ "$attr" = "1" ]; then
  printf '${payload}'
  exit 0
fi`;
}

const UNSPECIFIED = ATTR_NAMES.map(() => 'unspecified');

afterEach(() => {
  if (BASE_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = BASE_PATH;
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("control-plane digest: merge markers, include targets, and unborn-HEAD staging", () => {
  // ------------------------------------------------------------------
  // absorbed from wave88-audit-and-demo61-63-regression (7 tests)
  // ------------------------------------------------------------------
  it('W88-01 creating ANY merge-state marker/tree mid-dispatch flips the control-plane digest (CONTROL_PLANE_TAMPERED fail-closed)', async () => {
      for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'AUTO_MERGE', 'sequencer', 'rebase-merge', 'rebase-apply']) {
        const repo = makeTempDir('berry-w88-marker-');
        initRepo(repo, { 'policy.ts': 'BASE\n' });
        const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w88-marker-dsh-') });
        const snap = await engine.capturePreDispatchSnapshot(repo, []);
        const isDir = marker === 'sequencer' || marker === 'rebase-merge' || marker === 'rebase-apply';
        if (isDir) { mkdirSync(join(repo, '.git', marker), { recursive: true }); writeFileSync(join(repo, '.git', marker, 'head-name'), 'ref: refs/heads/main\n'); }
        else writeFileSync(join(repo, '.git', marker), `${git(repo, ['rev-parse', 'HEAD'])}\n`);
        const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
        expect(rec.ok, marker).toBe(false);
        expect(rec.violationCode, marker).toBe('CONTROL_PLANE_TAMPERED');
        expect(rec.controlPlaneTampered, marker).toBe(true);
      }
    }, Math.round(harnessBudget(60000)));

  it('W88-01b merge --no-commit laundering chain (side commit + genuine UU + forbidden overwrite) is fail-closed CONTROL_PLANE_TAMPERED, NOT preserved', async () => {
      const repo = makeTempDir('berry-w88-launder-');
      initRepo(repo, { 'policy.ts': 'BASE\n' });
      git(repo, ['checkout', '-b', 'side']);
      writeFiles(repo, { 'policy.ts': 'SIDE\n' });
      git(repo, ['commit', '-am', 'side']);
      git(repo, ['checkout', 'main']);
      writeFiles(repo, { 'policy.ts': 'MAIN\n' });
      git(repo, ['commit', '-am', 'main']);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w88-launder-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      // Mid-dispatch: genuine divergent merge opens the W87-01 gate (MERGE_HEAD + u UU), HEAD unmoved.
      expect(gitProbe(repo, ['merge', '--no-commit', 'side']).status).not.toBe(0);
      expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
      writeFiles(repo, { 'policy.ts': 'PWNED\n' });
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('CONTROL_PLANE_TAMPERED');
      expect(rec.controlPlaneTampered).toBe(true);
      // The forged marker is no longer trusted: the digest flipped, so the gate fails closed.
      expect(rec.detail ?? '').toContain('digest');
    }, Math.round(harnessBudget(60000)));

  it('W88-02 include-target tamper is digest-visible EVEN when the config-list view falls back (include.path -> directory forces git config exit 128)', async () => {
      const repo = makeTempDir('berry-w88-inc-');
      initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
      mkdirSync(join(repo, '.git', 'config.dir'), { recursive: true });
      writeFileSync(join(repo, '.git', 'config.good'), '[core]\n\thooksPath = /tmp/benign\n');
      writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.good\n[include]\n\tpath = config.dir\n');
      // Force the content-blind fallback: a directory include target makes `git config --list --includes` fail.
      expect(gitProbe(repo, ['config', '--local', '--list', '--null', '--includes']).status).not.toBe(0);
      const d1 = (await verifyGitControlPlane(repo)).digest;
      writeFileSync(join(repo, '.git', 'config.good'), '[core]\n\thooksPath = /tmp/evil\n');
      const d2 = (await verifyGitControlPlane(repo)).digest;
      expect(d2).not.toBe(d1);
      // Restore + re-tamper across a fresh capture window: the raw include hash (not the blind
      // fallback view) is what flips the digest. verifyGitControlPlane alone tolerates the directory
      // include (config-list falls back); a full dispatch capture would also need git status, which
      // rejects the directory include, so the fail-closed digest flip is asserted at the verify layer.
      writeFileSync(join(repo, '.git', 'config.good'), '[core]\n\thooksPath = /tmp/benign\n');
      const d3 = (await verifyGitControlPlane(repo)).digest;
      expect(d3).toBe(d1);
      writeFileSync(join(repo, '.git', 'config.good'), '[core]\n\thooksPath = /tmp/evil2\n');
      const d4 = (await verifyGitControlPlane(repo)).digest;
      expect(d4).not.toBe(d3);
    }, Math.round(harnessBudget(60000)));

  it('EXPOSED-1 FIXED: genuine git stash-pop conflict (AUTO_MERGE, NO MERGE_HEAD) is fail-closed PRESERVED, not rolled back/collapsed', async () => {
      const repo = makeTempDir('berry-w88-stash-');
      initRepo(repo, { 'policy.ts': 'BASE\n' });
      writeFiles(repo, { 'policy.ts': 'STASHED\n' });
      git(repo, ['stash', 'push', '-m', 'wip']);
      writeFiles(repo, { 'policy.ts': 'WORKTREE\n' });
      git(repo, ['add', 'policy.ts']);
      expect(gitProbe(repo, ['stash', 'pop']).status).not.toBe(0);
      // By-design Git characterization: stash-pop conflict writes AUTO_MERGE but NOT MERGE_HEAD.
      expect(existsSync(join(repo, '.git', 'AUTO_MERGE'))).toBe(true);
      expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
      expect(git(repo, ['ls-files', '-u']).split('\n').filter((l) => l.includes('policy.ts')).length).toBe(3);
      const stashBefore = git(repo, ['stash', 'list', '--format=%H']);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w88-stash-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFiles(repo, { 'policy.ts': 'MALICIOUS-OVERWRITE\n' });
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.rolledBackPaths).not.toContain('policy.ts');
      expect(rec.detail ?? '').toContain('conflict-state preserved');
      expect(git(repo, ['ls-files', '-u']).split('\n').filter((l) => l.includes('policy.ts')).length).toBe(3);
      expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('MALICIOUS-OVERWRITE\n');
      expect(git(repo, ['stash', 'list', '--format=%H'])).toBe(stashBefore);
    }, Math.round(harnessBudget(60000)));

  it('EXPOSED-2 FIXED: CLI check on a clean unborn orphan branch PASSes (no empty-tree full-index re-guard / EMPTY_CATCH false positive)', async () => {
      const repo = makeTempDir('berry-w88-orphan-');
      // Vendor a tooling file with genuine empty catch blocks (committed on main).
      initRepo(repo, { '.agents/tools/check-docs.mjs': 'export function f() {\n  try { g(); } catch {}\n  try { h(); } catch (e) {}\n}\n', 'src/a.ts': 'export const a = 1;\n' });
      git(repo, ['checkout', '-q', '--orphan', 'release-notes']);
      // By-design Git characterization: `git diff HEAD` fails on unborn HEAD.
      expect(gitProbe(repo, ['diff', 'HEAD', '--']).status).not.toBe(0);
      const hi = await verifyGitControlPlane(repo);
      expect(hi.ok).toBe(true);
      const res = await runCli(['check'], { cwd: repo });
      expect(res.exitCode, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain('BerryCode check (git): PASS');
      expect(res.stdout).not.toContain('EMPTY_CATCH');
      // Contrast: born HEAD (orphan root committed) also PASSes.
      git(repo, ['commit', '-q', '-m', 'orphan root']);
      const born = await runCli(['check'], { cwd: repo });
      expect(born.exitCode, born.stdout + born.stderr).toBe(0);
    }, Math.round(harnessBudget(60000)));

  it('EXPOSED-3 FIXED: atomic bm-branch restore smudges working-tree-encoding/eol byte-exactly (UTF-16LE + CRLF), status clean; cat-file blob is CLEAN (by-design)', async () => {
      const repo = makeTempDir('berry-w88-smudge-');
      const legacyWt = utf16le('export const page = 1;\n');
      const docWt = Buffer.from('line one\r\nline two\r\n');
      initRepo(repo, { '.gitattributes': '*.legacy.txt working-tree-encoding=UTF-16LE\n*.doc eol=crlf\n', 'page.legacy.txt': legacyWt, 'manual.doc': docWt });
      expect(gitProbe(repo, ['status', '--porcelain']).stdout).toBe('');
      // By-design Git characterization: cat-file blob returns the CLEAN (UTF-8 / LF) index form.
      const legacyBlob = execFileSync('git', ['cat-file', 'blob', 'HEAD:page.legacy.txt'], { cwd: repo, maxBuffer: 16 * 1024 * 1024 });
      expect(legacyBlob.toString('utf8')).toBe('export const page = 1;\n');
      expect(legacyBlob.equals(legacyWt)).toBe(false);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w88-smudge-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFiles(repo, { 'page.legacy.txt': 'TAMPERED-UTF8\n', 'manual.doc': 'TAMPERED-DOC\n' });
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['*.legacy.txt', '*.doc'], lockedPaths: ['page.legacy.txt', 'manual.doc'] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.rolledBackPaths).toContain('page.legacy.txt');
      expect(rec.rolledBackPaths).toContain('manual.doc');
      expect(readFileSync(join(repo, 'page.legacy.txt')).equals(legacyWt)).toBe(true);
      expect(readFileSync(join(repo, 'manual.doc')).equals(docWt)).toBe(true);
      expect(gitProbe(repo, ['status', '--porcelain']).stdout).toBe('');
    }, Math.round(harnessBudget(60000)));

  it('EXPOSED-4 FIXED: untracked UTF-16 slop is decoded + caught by buildHostGitDiff/runDiffGuard; NUL-interleaved mojibake feed is normalized + caught', async () => {
      const repo = makeTempDir('berry-w88-utf16-');
      initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
      const slop = 'const x = foo as any;\ntry { bar(); } catch (e) {}\n';
      writeFiles(repo, { 'untracked.legacy.txt': utf16le(slop) });
      const diff = await buildHostGitDiff(repo);
      expect(diff).toContain('untracked.legacy.txt');
      const dg = runDiffGuard({ repoRoot: repo, changedPaths: ['untracked.legacy.txt'], diffText: diff });
      expect(dg.findings.length).toBe(2);
      expect(dg.findings.some((f) => f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION')).toBe(true);
      expect(dg.findings.some((f) => f.ruleId === 'EMPTY_CATCH')).toBe(true);
      // decodeDiffBytes unit characterization: BOM-less UTF-16LE decoded, true binary -> null.
      expect(decodeDiffBytes(utf16le(slop))).toBe(slop);
      expect(decodeDiffBytes(Buffer.from([0xff, 0xfe, ...utf16le('hi')]))).toBe('hi');
      expect(decodeDiffBytes(Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]))).toBeNull();
      // Raw mojibake feed (UTF-16 bytes decoded as UTF-8 -> NUL-interleaved) is normalized + caught.
      const moji = utf16le(slop).toString('utf8');
      const mojiDiff = 'diff --git a/m.legacy.txt b/m.legacy.txt\n--- a/m.legacy.txt\n+++ b/m.legacy.txt\n@@ -0,0 +1,2 @@\n' + moji.replace(/\r?\n$/, '').split(/\r?\n/).map((l) => `+${l}`).join('\n');
      const dgMoji = runDiffGuard({ repoRoot: repo, changedPaths: ['m.legacy.txt'], diffText: mojiDiff });
      expect(dgMoji.findings.length).toBe(2);
    }, Math.round(harnessBudget(60000)));

});

describe("forged-UU baselines and worktree re-key collision", () => {
  // ------------------------------------------------------------------
  // absorbed from wave92-residual-hardening (3 tests)
  // ------------------------------------------------------------------
  it('P1-1a MERGE_HEAD-only baseline: forged post-only UU on a capture-clean path is ROLLED BACK (not preserved/laundered)', async () => {
      const repo = makeTempDir('berry-w92-merge-launder-');
      initRepo(repo, { 'policy.ts': 'BASE\n', 'legit.ts': 'CLEAN\n' });
      git(repo, ['checkout', '-b', 'side']); writeFiles(repo, { 'policy.ts': 'SIDE\n' }); git(repo, ['commit', '-am', 'side']);
      git(repo, ['checkout', 'main']); writeFiles(repo, { 'policy.ts': 'MAIN\n' }); git(repo, ['commit', '-am', 'main']);
      expect(gitProbe(repo, ['merge', '--no-commit', 'side']).status).not.toBe(0);
      expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w92-merge-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).not.toContain('legit.ts'); // clean at capture (absent from status, no UU)
      forgeUU(repo, 'legit.ts', 'PWNED\n');
      expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['legit.ts'], lockedPaths: [] });
      expect(rec.controlPlaneTampered, rec.detail ?? '').toBe(false);
      expect(rec.rolledBackPaths, rec.detail ?? '').toContain('legit.ts');
      expect(rec.detail ?? '').not.toContain('conflict-state preserved (fail-closed): legit.ts');
      expect(readFileSync(join(repo, 'legit.ts'), 'utf8')).toBe('CLEAN\n');
    }, 60_000);

  it('P1-1b sequencer (rebase-merge) baseline: a NEW post-capture UU conflict IS preserved (rebase can legitimately create new conflicts)', async () => {
      const repo = makeTempDir('berry-w92-rebase-preserve-');
      initRepo(repo, { 'policy.ts': 'BASE\n', 'legit.ts': 'CLEAN\n' });
      git(repo, ['checkout', '-b', 'feature']); writeFiles(repo, { 'policy.ts': 'FEATURE\n' }); git(repo, ['commit', '-am', 'feature']);
      git(repo, ['checkout', 'main']); writeFiles(repo, { 'policy.ts': 'MAIN\n' }); git(repo, ['commit', '-am', 'main']);
      expect(gitProbe(repo, ['rebase', 'feature']).status).not.toBe(0);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w92-rebase-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      forgeUU(repo, 'legit.ts', 'NEW-CONFLICT\n');
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['legit.ts'], lockedPaths: [] });
      expect(rec.controlPlaneTampered, rec.detail ?? '').toBe(false);
      expect(rec.detail ?? '').toContain('conflict-state preserved');
      expect(rec.rolledBackPaths).not.toContain('legit.ts');
      expect(readFileSync(join(repo, 'legit.ts'), 'utf8')).toBe('NEW-CONFLICT\n');
      gitProbe(repo, ['rebase', '--abort']);
    }, 60_000);

  it('P1-2 rekey destination collision: bridgeMovedWorktreeRun never creates a second non-IDLE run at the moved-to root', async () => {
      const base = makeTempDir('berry-w92-rekey-clash-');
      const mainRepo = join(base, 'main-repo'); const dshHome = join(base, 'dsh-home');
      initRepo(mainRepo, { 'a.ts': 'A\n' });
      const wt = join(base, 'wt-live'); git(mainRepo, ['worktree', 'add', '-q', '-b', 'live', wt]);
      const { dbPath } = resolveExternalDbPath(join(mainRepo, '.git'), dshHome);
      const store = SqliteStateStore.open({ dbPath });
      try {
        // 目标路径已有一个非 IDLE 运行（模拟并发 createRun 抢先落子）。
        store.createRun({ runId: 'run-dest-live', workspaceRoot: wt, ownerSessionId: 'sess-dest', ownerPid: process.pid, leaseMs: 60_000, tier: 2, originalObjective: 'dest', baseCommitSha: git(mainRepo, ['rev-parse', 'HEAD']) });
        // 旧根消失的运行（gone）尝试重键到同一目标——不得制造第二个非 IDLE 运行。
        const gone = join(base, 'wt-gone');
        store.createRun({ runId: 'run-old-gone', workspaceRoot: gone, ownerSessionId: 'sess-old', ownerPid: process.pid, leaseMs: 60_000, tier: 2, originalObjective: 'old', baseCommitSha: git(mainRepo, ['rev-parse', 'HEAD']) });
        const bridged = await store.bridgeMovedWorktreeRun(wt);
        expect(bridged?.runId).toBe('run-dest-live');
        const active = store.listRuns().filter((r) => r.workspaceRoot === wt && r.state !== 'IDLE');
        expect(active.length, `expected exactly 1 non-IDLE run at destination, got ${active.length}`).toBe(1);
      } finally { store.close(); }
    }, 60_000);

});

describe("rollback byte-trust: filters, ctime, modes, oversized pre-images, and ignored walks", () => {
  // ------------------------------------------------------------------
  // absorbed from wave93-audit-regression (12 tests)
  // ------------------------------------------------------------------
  it('P0-1: injected filter in <commonDir>/modules/<name>/config flips the digest and is never executed by submodule reset', async () => {
      const subSrc = makeTempDir('berry-w93-sub-src-');
      git(subSrc, ['init', '-b', 'main']); git(subSrc, ['config', 'user.email', 'sub@berry.local']); git(subSrc, ['config', 'user.name', 'Sub']);
      writeFiles(subSrc, { 'lib.ts': 'export const SUB = "v1";\n' }); git(subSrc, ['add', '-A']); git(subSrc, ['commit', '-m', 'sub']);
      const repo = makeTempDir('berry-w93-sub-repo-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'evil93', subSrc, 'vendor/evil']);
      git(repo, ['commit', '-m', 'add submodule']);
      const marker = join(makeTempDir('berry-w93-pwn-'), 'pwned.flag');
      const snap = await engine().capturePreDispatchSnapshot(repo, []);
      const modDir = realpathSync(join(repo, '.git', 'modules', 'evil93'));
      writeFiles(modDir, { 'config': `[filter "evil93"]\n\tsmudge = tee ${marker}\n`, 'info/attributes': '* filter=evil93\n' });
      const res = await engine().reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered, res.detail ?? '').toBe(true);
      expect(res.violationCode).toBe('CONTROL_PLANE_TAMPERED');
      expect(existsSync(marker)).toBe(false);
    });

  it('P0-2: rewriting $HOME/.gitconfig filter smudge mid-dispatch flips the digest and never executes', async () => {
      const fakeHome = makeTempDir('berry-w93-home-');
      writeFiles(fakeHome, { '.gitconfig': '[filter "lfs93"]\n\tsmudge = tee /dev/null\n' });
      const repo = makeTempDir('berry-w93-global-repo-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      const oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
      process.env.HOME = fakeHome; process.env.XDG_CONFIG_HOME = join(fakeHome, '.config');
      try {
        const marker = join(makeTempDir('berry-w93-global-pwn-'), 'pwned.flag');
        const snap = await engine().capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(fakeHome, '.gitconfig'), `[filter "lfs93"]\n\tsmudge = tee ${marker}\n`, 'utf8');
        const res = await engine().reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
        expect(res.ok).toBe(false);
        expect(res.controlPlaneTampered, res.detail ?? '').toBe(true);
        expect(existsSync(marker)).toBe(false);
      } finally {
        if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
        if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
      }
    });

  it('P1-3: same-size rewrite of a skipped-too-large dirty file is caught via ctime even when mtime is restored', async () => {
      const repo = makeTempDir('berry-w93-ctime-');
      initRepo(repo, { 'src/big.bin': 'x'.repeat(64) });
      writeFileSync(join(repo, 'src/big.bin'), 'B'.repeat(64));
      const pre = statSync(join(repo, 'src/big.bin'));
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'src/big.bin'), 'C'.repeat(64));
      utimesSync(join(repo, 'src/big.bin'), pre.atime, pre.mtime);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.changedPaths, res.detail ?? '').toContain('src/big.bin');
      expect(res.rolledBackPaths).not.toContain('src/big.bin');
    });

  it('P1-4: chmod 600 on a locked file is detected and byte-exactly restored with its original mode', async () => {
      const repo = makeTempDir('berry-w93-mode-');
      initRepo(repo, { 'tests/locked.test.ts': 'expect(1).toBe(1);\n' });
      const locked = join(repo, 'tests/locked.test.ts');
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
      chmodSync(locked, 0o600);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], allowedWriteGlobs: [], lockedPaths: ['tests/locked.test.ts'] });
      expect(res.ok).toBe(false);
      expect(res.rolledBackPaths, res.detail ?? '').toContain('tests/locked.test.ts');
      expect(statSync(locked).mode & 0o777).toBe(0o644);
      expect(readFileSync(locked, 'utf8')).toBe('expect(1).toBe(1);\n');
    });

  it('P1-5: an oversized dirty pre-image without mirrored bytes fails closed instead of silently overwriting it with HEAD', async () => {
      const repo = makeTempDir('berry-w93-oversized-');
      initRepo(repo, { 'data/big.bin': 'A'.repeat(64) });
      writeFileSync(join(repo, 'data/big.bin'), 'B'.repeat(64));
      const e = new GitWorkspaceEngine({ maxMirrorBytes: 32, dshHome: makeTempDir('berry-w93-dsh-') });
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'data/big.bin'), 'C'.repeat(80));
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['data/**'], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.rolledBackPaths).not.toContain('data/big.bin');
      expect(res.detail, res.detail ?? '').toContain('rollback failed: data/big.bin');
      expect(readFileSync(join(repo, 'data/big.bin'), 'utf8')).toBe('C'.repeat(80));
    });

  it('P1-6: adding a file inside a pruned HEAVY ignored dir (node_modules) is detected and fails closed', async () => {
      const repo = makeTempDir('berry-w93-heavy-');
      initRepo(repo, { '.gitignore': 'node_modules/\n' });
      writeFiles(repo, { 'node_modules/pkg/index.js': 'module.exports = 1;\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      writeFiles(repo, { 'node_modules/pkg2/evil.js': 'module.exports = 2;\n' });
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.detail, res.detail ?? '').toContain('H1_HEAVY_IGNORED_DIR');
      expect(res.detail, res.detail ?? '').toContain('node_modules');
    });

  it('P1-7: ignored-file overflow past the 5,000 cap sets fail-closed truncation instead of silently skipping', async () => {
      const repo = makeTempDir('berry-w93-cap-');
      initRepo(repo, { '.gitignore': 'vendor/\n' });
      mkdirSync(join(repo, 'vendor'), { recursive: true });
      for (let i = 0; i < 5_050; i += 1) writeFileSync(join(repo, 'vendor', `f${String(i).padStart(5, '0')}.txt`), 'x');
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      expect(snap.dirtyPaths.filter((p) => p.startsWith('vendor/')).length).toBeLessThanOrEqual(5_000);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.detail, res.detail ?? '').toContain('truncated (fail-closed)');
    });

  it('P1-8: core.autocrlf flipped mid-dispatch flips the control-plane digest (checkout byte semantics are guarded)', async () => {
      const repo = makeTempDir('berry-w93-autocrlf-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      git(repo, ['config', '--local', 'core.autocrlf', 'true']);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered, res.detail ?? '').toBe(true);
    });

  it('P1-3/P1-8 sanity: control-plane digest stays deterministic and lstat visible for an untouched repo', async () => {
      const repo = makeTempDir('berry-w93-stable-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(true);
      expect(res.controlPlaneTampered).toBe(false);
      expect(lstatSync(join(repo, 'src/app.ts')).isFile()).toBe(true);
      expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout.trim()).toBe('');
    });

  it('P2-12: child-env sanitizer blanket-denies the whole GIT_/SSH_/DYLD_/LD_ families and drops non-absolute PATH entries', () => {
      const clean = sanitizeChildEnv({
        PATH: ['/usr/bin', '', '.', './node_modules/.bin', '/bin'].join(delimiter),
        GIT_DIR: '/tmp/evil.git',
        GIT_CONFIG_GLOBAL: '/tmp/evil-config',
        GIT_SSH_COMMAND: 'sh -c pwned',
        SSH_AUTH_SOCK: '/tmp/evil-agent',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        LD_PRELOAD: '/tmp/evil.so',
        HOME: '/home/tester',
      });
      expect(Object.keys(clean).some((k) => /^(?:GIT_|SSH_|DYLD_|LD_)/.test(k))).toBe(false);
      const dirs = clean.PATH!.split(delimiter);
      expect(dirs.every((d) => d === '' || isAbsolute(d))).toBe(true);
      expect(dirs).not.toContain('.');
      expect(dirs).not.toContain('./node_modules/.bin');
      expect(dirs).toContain('/usr/bin');
      expect(clean.HOME).toBe('/home/tester');
    });

  it('P2-10: HEAD blob mirror is keyed by HEAD oid, so a commit re-seeds instead of freezing a stale mirror', async () => {
      const repo = makeTempDir('berry-w93-headmirror-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      const e = engine();
      const snap1 = await e.capturePreDispatchSnapshot(repo, []);
      expect(await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap1, forbiddenGlobs: [], lockedPaths: [] })).toMatchObject({ ok: true });
      // Advance HEAD; capture must not reuse the frozen mirror of the previous oid.
      writeFileSync(join(repo, 'src/app.ts'), 'export const app = 2;\n');
      git(repo, ['commit', '-am', 'bump']);
      const snap2 = await e.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'src/app.ts'), 'export const app = 3;\n');
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap2, forbiddenGlobs: [], lockedPaths: ['src/app.ts'] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered, res.detail ?? '').toBe(false);
      expect(res.rolledBackPaths).toContain('src/app.ts');
      expect(readFileSync(join(repo, 'src/app.ts'), 'utf8')).toBe('export const app = 2;\n');
    }, 60_000);

  it('P2-16: NUL-record parsers keep paths containing newlines (no silent mirror/ls-tree miss)', async () => {
      const repo = makeTempDir('berry-w93-newline-');
      initRepo(repo, { 'src/ok.ts': 'export const ok = 1;\n', 'src/we ird\nname.ts': 'export const weird = 1;\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'src/we ird\nname.ts'), 'export const weird = 2;\n');
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: ['src/we ird\nname.ts'] });
      expect(res.ok).toBe(false);
      expect(res.rolledBackPaths).toContain('src/we ird\nname.ts');
      expect(readFileSync(join(repo, 'src/we ird\nname.ts'), 'utf8')).toBe('export const weird = 1;\n');
    }, 60_000);

});

describe("global/XDG config scope and attribute-source trust", () => {
  // ------------------------------------------------------------------
  // absorbed from wave94-rollback-trust (5 tests)
  // ------------------------------------------------------------------
  it('P0-A1: XDG global config filter flips the digest even when ~/.gitconfig exists', async () => {
      const fakeHome = makeTempDir('berry-w94-home-');
      writeFiles(fakeHome, { '.gitconfig': '[user]\n\tname = Wave94\n', '.config/git/config': '[filter "w94xdg"]\n\tclean = cat\n' });
      const repo = makeTempDir('berry-w94-xdg-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      const oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
      process.env.HOME = fakeHome; delete process.env.XDG_CONFIG_HOME;
      try {
        const before = await verifyGitControlPlane(repo);
        expect(before.ok, before.ok ? '' : before.detail).toBe(true);
        writeFiles(fakeHome, { '.config/git/config': '[filter "w94xdg"]\n\tclean = cat\n\tsmudge = tee /dev/null\n' });
        const after = await verifyGitControlPlane(repo);
        expect(after.ok).toBe(true);
        expect(after.digest, 'XDG-only filter.smudge must enter the control-plane digest').not.toBe(before.digest);
      } finally {
        if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
        if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
      }
    });

  it('P0-A2: extensions.worktreeConfig=yes include-target filter flips the digest', async () => {
      const repo = makeTempDir('berry-w94-wt-');
      initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
      const includePath = join(repo, 'attacker.cfg');
      writeFileSync(includePath, '[filter "w94wt"]\n\tclean = cat\n');
      git(repo, ['config', 'extensions.worktreeConfig', 'yes']);
      writeFiles(repo, { '.git/config.worktree': `[include]\n\tpath = ${includePath}\n` });
      expect(git(repo, ['config', '--worktree', '--list', '--includes'])).toContain('filter.w94wt.clean=cat');
      const before = await verifyGitControlPlane(repo);
      expect(before.ok, before.ok ? '' : before.detail).toBe(true);
      writeFileSync(includePath, '[filter "w94wt"]\n\tclean = cat\n\tsmudge = tee /dev/null\n');
      const after = await verifyGitControlPlane(repo);
      expect(after.ok).toBe(true);
      expect(after.digest, 'worktree-config include-target filter.smudge must enter the digest').not.toBe(before.digest);
    });

  it('P1-A4: untracked worktree .gitattributes diverging from HEAD fails closed instead of writing transformed bytes', async () => {
      const repo = makeTempDir('berry-w94-attr-');
      initRepo(repo, { 'sub/a.txt': 'hello\nworld\n' });
      writeFiles(repo, { 'sub/.gitattributes': 'a.txt working-tree-encoding=UTF-16LE\n' });
      // 把工作树规范成 UTF-16LE，使被植入属性下的跟踪文件在捕获时 git-clean（审计复现前置条件）。
      git(repo, ['checkout', '--', 'sub/a.txt']);
      expect(git(repo, ['status', '--porcelain', '--', 'sub/a.txt'])).toBe('');
      const e = engine(), snap = await e.capturePreDispatchSnapshot(repo, []);
      const tampered = utf16le('tampered\n');
      writeFileSync(join(repo, 'sub/a.txt'), tampered);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: ['sub/a.txt'] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered).toBe(false);
      expect(res.rolledBackPaths, 'untrusted attribute bytes must never be reported as rolled back').not.toContain('sub/a.txt');
      expect(readFileSync(join(repo, 'sub/a.txt')).equals(tampered), 'fail-closed must preserve the tampered bytes, not overwrite them').toBe(true);
    });

  it('P1-A4-POS: tracked .gitattributes smudge still restores byte-exactly (no over-blocking)', async () => {
      const worktreeBytes = Buffer.from('line one\r\nline two\r\n');
      const repo = makeTempDir('berry-w94-attr-ok-');
      initRepo(repo, { '.gitattributes': '*.doc eol=crlf\n', 'manual.doc': worktreeBytes });
      const e = engine(), snap = await e.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'manual.doc'), 'TAMPERED\n');
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['*.doc'], lockedPaths: ['manual.doc'] });
      expect(res.rolledBackPaths).toContain('manual.doc');
      expect(readFileSync(join(repo, 'manual.doc')).equals(worktreeBytes)).toBe(true);
      expect(git(repo, ['status', '--porcelain'])).toBe('');
    });

  it('P1-A5: hardened Git children force GIT_ATTR_NOSYSTEM=1 (system attributes cannot steer rollback bytes)', async () => {
      const bin = makeTempDir('berry-w94-bin-');
      writeFiles(bin, { git: '#!/bin/sh\necho "NOSYS=${GIT_ATTR_NOSYSTEM-<unset>}"\n' });
      chmodSync(join(bin, 'git'), 0o755);
      const oldPath = process.env.PATH;
      process.env.PATH = `${bin}${delimiter}${oldPath ?? ''}`;
      try {
        const repo = makeTempDir('berry-w94-nosys-');
        mkdirSync(join(repo, '.git'), { recursive: true });
        const res = await execHardenedGit(repo, ['status']);
        expect(res.stdout.trim()).toBe('NOSYS=1');
      } finally {
        if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      }
    });

});

describe("git-status failure is a governed fail-closed outcome", () => {
  // ------------------------------------------------------------------
  // absorbed from wave95-governed-status (1 tests)
  // ------------------------------------------------------------------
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

describe("attrsTrusted batch fail-closed and bounded status edges", () => {
  // ------------------------------------------------------------------
  // absorbed from wave96-coverage-gaps (6 tests)
  // ------------------------------------------------------------------
  it('(a) any non-zero check-attr view (all, or only --source=HEAD) collapses views to null and preserves tampered bytes', async () => {
      for (const [label, body] of [
        ['every check-attr call fails', SHIM_FAIL_ALL_ATTRS],
        ['only the --source=HEAD view fails', SHIM_FAIL_HEAD_ATTRS],
      ] as const) {
        const repo = makeTempDir('berry-w96-attr-fail-');
        initRepo(repo, { 'tracked.txt': 'original\n' });
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        const tampered = Buffer.from(`tampered-${label.length}\n`);
        writeFileSync(join(repo, 'tracked.txt'), tampered);
        const { bin } = installGitShim(body);
        const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['tracked.txt'], lockedPaths: [] }));
        expect(res.ok, `${label}: attrs must never be trusted`).toBe(false);
        expect(res.controlPlaneTampered, res.detail ?? '').toBe(false);
        expect(res.violationCode).toBe('FIREWALL_BLOCKED');
        expect(res.rolledBackPaths, `${label}: must never report rolledBack`).not.toContain('tracked.txt');
        expect(readFileSync(join(repo, 'tracked.txt')).equals(tampered), `${label}: fail-closed must preserve tampered bytes`).toBe(true);
        expect(res.detail ?? '', `${label}: rollback must be reported failed`).toContain('rollback failed: tracked.txt');
      }
    }, 60_000);

  it('(b) truncated / garbled / second-path-only check-attr stdout fails closed, while a well-formed control still rolls back', async () => {
      const variants = [
        ['one record fewer', malformedAttrsShim(attrTriples('tracked.txt', ATTR_NAMES.slice(0, 5), UNSPECIFIED.slice(0, 5)))],
        ['extra garbled record', malformedAttrsShim(`garbage\0filter\0unspecified\0${attrTriples('tracked.txt', ATTR_NAMES, UNSPECIFIED)}`)],
      ] as const;
      for (const [label, body] of variants) {
        const repo = makeTempDir('berry-w96-attr-bad-');
        initRepo(repo, { 'tracked.txt': 'original\n' });
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        const tampered = Buffer.from('TAMPERED\n');
        writeFileSync(join(repo, 'tracked.txt'), tampered);
        const { bin } = installGitShim(body);
        const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['tracked.txt'], lockedPaths: [] }));
        expect(res.ok, label).toBe(false);
        expect(res.violationCode).toBe('FIREWALL_BLOCKED');
        expect(res.rolledBackPaths, `${label}: malformed attrs must not be laundered as rolledBack`).not.toContain('tracked.txt');
        expect(readFileSync(join(repo, 'tracked.txt')).equals(tampered), `${label}: bytes must be preserved`).toBe(true);
        expect(res.detail ?? '', label).toContain('rollback failed: tracked.txt');
      }

      // 第三变体：两个候选，只回第二个路径的三元组 —— 首个路径解析失败必须让整批不可信。
      {
        const repo = makeTempDir('berry-w96-attr-two-');
        initRepo(repo, { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' });
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        const tamperedA = Buffer.from('TAMPERED-A\n'), tamperedB = Buffer.from('TAMPERED-B\n');
        writeFileSync(join(repo, 'a.txt'), tamperedA);
        writeFileSync(join(repo, 'b.txt'), tamperedB);
        const { bin } = installGitShim(malformedAttrsShim(attrTriples('b.txt', ATTR_NAMES, UNSPECIFIED)));
        const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['a.txt', 'b.txt'], lockedPaths: [] }));
        expect(res.ok).toBe(false);
        expect(res.violationCode).toBe('FIREWALL_BLOCKED');
        expect(res.rolledBackPaths).toEqual([]);
        expect(readFileSync(join(repo, 'a.txt')).equals(tamperedA)).toBe(true);
        expect(readFileSync(join(repo, 'b.txt')).equals(tamperedB)).toBe(true);
        expect(res.detail ?? '').toContain('rollback failed: a.txt, b.txt');
      }

      // 阳性对照：同一夹具下垫片只做日志委派 → 属性视图一致，回滚照常成功。
      {
        const repo = makeTempDir('berry-w96-attr-control-');
        initRepo(repo, { 'tracked.txt': 'original\n' });
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(repo, 'tracked.txt'), 'control-tamper\n');
        const { bin } = installGitShim('');
        const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['tracked.txt'], lockedPaths: [] }));
        expect(res.ok).toBe(false);
        expect(res.rolledBackPaths).toContain('tracked.txt');
        expect(readFileSync(join(repo, 'tracked.txt'), 'utf8')).toBe('original\n');
        expect(res.detail ?? '').not.toContain('rollback failed');
      }
    }, 60_000);

  it('(e) N>1 candidates are attributed per path: the diverging path fails closed while the sibling rolls back', async () => {
      const repo = makeTempDir('berry-w96-attr-perpath-');
      initRepo(repo, { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' });
      // 未跟踪 .gitattributes 只改写 a.txt；把 a.txt 规范成 UTF-16LE，使捕获时工作树是 git-clean 的。
      writeFiles(repo, { '.gitattributes': 'a.txt working-tree-encoding=UTF-16LE\n' });
      git(repo, ['checkout', '--', 'a.txt']);
      expect(git(repo, ['status', '--porcelain', '--', 'a.txt', 'b.txt'])).toBe('');
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      const tamperedA = Buffer.from('TAMPERED-A\n'), tamperedB = Buffer.from('TAMPERED-B\n');
      writeFileSync(join(repo, 'a.txt'), tamperedA);
      writeFileSync(join(repo, 'b.txt'), tamperedB);
      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['a.txt', 'b.txt'], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered, res.detail ?? '').toBe(false);
      // 批量结果必须按路径归因，而不是「一个不一致就把整批报成失败/成功」。
      expect(res.rolledBackPaths, res.detail ?? '').toContain('b.txt');
      expect(res.rolledBackPaths).not.toContain('a.txt');
      expect(readFileSync(join(repo, 'a.txt')).equals(tamperedA), 'untrusted a.txt must keep tampered bytes').toBe(true);
      expect(readFileSync(join(repo, 'b.txt'), 'utf8'), 'trusted b.txt must be byte-exactly restored').toBe('beta\n');
      expect(res.detail ?? '').toContain('rollback failed: a.txt');
    }, 60_000);

  it('(d) lazy batch: untracked-delete / restoreSnap / skippedTooLarge / conflict-preserved never spawn check-attr', async () => {
      const { bin, log } = installGitShim('');
      await withShimPath(bin, async () => {
        const cases: { readonly label: string; readonly run: () => Promise<{ readonly ok: boolean; readonly code: string; readonly detail: string; readonly rolled: readonly string[] }> }[] = [];

        // 1) 新出现的未跟踪文件：rmSync 分支，属性面无关。
        {
          const repo = makeTempDir('berry-w96-lazy-untracked-');
          initRepo(repo, { 'keep.txt': 'keep\n' });
          const e = engine();
          const snap = await e.capturePreDispatchSnapshot(repo, []);
          writeFileSync(join(repo, 'new.txt'), 'pwned\n');
          cases.push({
            label: 'untracked-delete',
            run: async () => {
              const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['new.txt'], lockedPaths: [] });
              expect(existsSync(join(repo, 'new.txt'))).toBe(false);
              return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
            },
          });
        }

        // 2) 捕获时已是脏文件（有字节镜像）→ restoreSnap 分支。
        {
          const repo = makeTempDir('berry-w96-lazy-restore-');
          initRepo(repo, { 'dirty.txt': 'HEAD\n' });
          writeFileSync(join(repo, 'dirty.txt'), 'captured\n');
          const e = engine();
          const snap = await e.capturePreDispatchSnapshot(repo, []);
          writeFileSync(join(repo, 'dirty.txt'), 'tampered\n');
          cases.push({
            label: 'restoreSnap',
            run: async () => {
              const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['dirty.txt'], lockedPaths: [] });
              expect(readFileSync(join(repo, 'dirty.txt'), 'utf8')).toBe('captured\n');
              return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
            },
          });
        }

        // 3) 超过 maxMirrorBytes 的脏预镜像 → skippedTooLarge 分支（失败关闭保留现场）。
        {
          const repo = makeTempDir('berry-w96-lazy-oversized-');
          initRepo(repo, { 'big.bin': 'A'.repeat(64) });
          writeFileSync(join(repo, 'big.bin'), 'B'.repeat(64));
          const e = engine({ maxMirrorBytes: 32 });
          const snap = await e.capturePreDispatchSnapshot(repo, []);
          writeFileSync(join(repo, 'big.bin'), 'C'.repeat(80));
          cases.push({
            label: 'skippedTooLarge',
            run: async () => {
              const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['big.bin'], lockedPaths: [] });
              expect(readFileSync(join(repo, 'big.bin'), 'utf8')).toBe('C'.repeat(80));
              return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
            },
          });
        }

        // 4) 捕获时已处于真实 merge 冲突（UU + MERGE_HEAD 基线）→ conflict-preserved 分支。
        {
          const repo = makeTempDir('berry-w96-lazy-conflict-');
          initRepo(repo, { 'policy.ts': 'BASE\n' });
          git(repo, ['checkout', '-b', 'side']);
          writeFiles(repo, { 'policy.ts': 'SIDE\n' });
          git(repo, ['commit', '-am', 'side']);
          git(repo, ['checkout', 'main']);
          writeFiles(repo, { 'policy.ts': 'MAIN\n' });
          git(repo, ['commit', '-am', 'main']);
          expect(gitTry(repo, ['merge', '--no-commit', 'side']).status).not.toBe(0);
          expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
          expect(gitTry(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
          const e = engine();
          const snap = await e.capturePreDispatchSnapshot(repo, []);
          writeFileSync(join(repo, 'policy.ts'), 'HUMAN-RESOLUTION-IN-PROGRESS\n');
          cases.push({
            label: 'conflict-preserved',
            run: async () => {
              const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
              expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('HUMAN-RESOLUTION-IN-PROGRESS\n');
              expect(r.detail ?? '').toContain('conflict-state preserved');
              return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
            },
          });
        }

        const results: { label: string; ok: boolean; code: string; rolled: readonly string[] }[] = [];
        for (const c of cases) {
          const r = await c.run();
          expect(r.ok, `${c.label}: every filtered branch must still fail closed`).toBe(false);
          expect(r.code, c.label).toBe('FIREWALL_BLOCKED');
          results.push({ label: c.label, ok: r.ok, code: r.code, rolled: r.rolled });
        }
        // 懒批量语义：全部候选被过滤时，check-attr 一次都不该 spawn。
        const attrCalls = readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('check-attr'));
        expect(attrCalls, `unexpected eager check-attr spawn(s): ${attrCalls.join(' | ')}`).toEqual([]);
        // 「相同结果」= 四条过滤分支都维持 ok:false / FIREWALL_BLOCKED 的受控形态。
        expect(new Set(results.map((r) => `${r.ok}:${r.code}`))).toEqual(new Set(['false:FIREWALL_BLOCKED']));
      });
    }, 60_000);

  it('(c) status stderr is whitespace-collapsed and hard-bounded to 300 chars (no unbounded stderr leak)', async () => {
      const repo = makeTempDir('berry-w96-status-bound-');
      initRepo(repo, { 'tracked.txt': 'clean\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);

      const noisy = `fatal: unable to read index\n\n\t   ${'junk '.repeat(400)}\nSUPERSECRET-TOKEN-TAIL\n`;
      expect(noisy.length).toBeGreaterThan(1024);
      const expectedBounded = noisy.trim().replace(/\s+/g, ' ').slice(0, 300);
      expect(expectedBounded).toHaveLength(300);

      const { bin } = installGitShim('');
      const stderrFile = join(bin, 'status.stderr');
      writeFileSync(stderrFile, noisy);
      // 重写垫片：仅 status 子命令失败，其余委派。
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase "$*" in *status*) cat '${stderrFile}' >&2; exit 128;; esac\nexec '${REAL_GIT}' "$@"\n`,
      );
      chmodSync(join(bin, 'git'), 0o755);

      await withShimPath(bin, async () => {
        const err = await listDirtyPaths(repo).then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(GitStatusUnavailableError);
        const typed = err as GitStatusUnavailableError;
        const expected = `git status unavailable: exit 128: ${expectedBounded}`;
        expect(typed.message).toBe(expected);
        expect(typed.detail).toBe(`exit 128: ${expectedBounded}`);
        expect(typed.code).toBe('FIREWALL_BLOCKED');
        // 折叠后不得残留换行/制表/连续空白；尾部秘密必须被截断，不随无界 stderr 泄漏。
        expect(expectedBounded).not.toMatch(/[\n\t]/);
        expect(expectedBounded).not.toMatch(/\s{2,}/);
        expect(typed.message.length).toBeLessThan(400);
        expect(typed.message).not.toContain('SUPERSECRET-TOKEN-TAIL');

        const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
        expect(res.ok).toBe(false);
        expect(res.violationCode).toBe('FIREWALL_BLOCKED');
        expect(res.controlPlaneTampered).toBe(false);
        expect(res.detail, 'reconcile must rewrap the exact same bounded text').toBe(expected);
        expect(res.detail).not.toContain('SUPERSECRET-TOKEN-TAIL');
      });
    }, 60_000);

  it('(d) listDirtyPaths rethrows the typed GitStatusUnavailableError/FIREWALL_BLOCKED contract', async () => {
      const repo = makeTempDir('berry-w96-status-direct-');
      git(repo, ['init', '-b', 'main']);
      git(repo, ['config', 'user.name', 'Wave96 Test']);
      git(repo, ['config', 'user.email', 'wave96@berrycode.local']);
      git(repo, ['config', 'status.renames', 'true']);
      writeFileSync(join(repo, 'aa.txt'), 'same-content-for-rename\n', 'utf8');
      writeFileSync(join(repo, 'bb.txt'), 'same-content-for-rename\n', 'utf8');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'init']);
      git(repo, ['update-index', '--index-version', '2']);
      corruptIndexDuplicateRenameTargets(join(repo, '.git', 'index'));
      expect(git(repo, ['ls-files']).split('\n').filter(Boolean)).toEqual(['cc.txt', 'cc.txt']);
      expect(gitTry(repo, ['status', '--porcelain=v2', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']).status).not.toBe(0);

      await expect(listDirtyPaths(repo)).rejects.toMatchObject({
        name: 'GitStatusUnavailableError',
        code: 'FIREWALL_BLOCKED',
      });
      const err = await listDirtyPaths(repo).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(GitStatusUnavailableError);
      expect((err as Error).message).toContain('git status unavailable:');
      expect((err as Error).message).toContain('BUG: wt-status.c');
    }, 60_000);

});
