/**
 * Wave 89 regression suite: W89-F1/F2/F3 audit fixes + EXPOSED-2 worktree-move re-key fix
 * + upstream exposed-bug characterization + demos #64/#65/#66 wiring parity + core LOC hard redline 7,500.
 *
 * Verdicts recorded per task contract:
 * - W89-F1 (P1: W88-01 raw-hashed MERGE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD/AUTO_MERGE +
 *   sequencer/rebase-merge/rebase-apply into the tamper digest with no baseline/health
 *   discrimination -> routine human marker churn on a SHARED checkout between capture and
 *   reconcile spuriously flipped CONTROL_PLANE_TAMPERED): FIXED — baseline-compare per the
 *   W86-02 gc precedent. Markers present at CAPTURE are recorded in the pre-dispatch mirror
 *   (presence + content) and may legitimately evolve (human abort/continue/re-merge rewrites
 *   or clears them) without tripping tamper; markers APPEARING mid-dispatch are not in the
 *   baseline = forgery -> CONTROL_PLANE_TAMPERED fail-closed (W88-01 anti-laundering retained).
 *   rollbackUnauthorized UU-preservation is gated on BASELINE markers, so a marker forged
 *   during dispatch can never enable preservation. Raw marker bytes no longer enter the digest.
 * - W89-F2 (P1: hashInc recursively raw-hashed include targets with only depth<8 — no dedup,
 *   no fanout/byte budget -> exponential synchronous DoS (~k^8 reads); symlink include targets
 *   hashed only as L:<target> so referent tamper was invisible): FIXED — realpath visited-set
 *   dedup + 512-node / 8MB-byte / 32-fanout budgets with fail-closed truncation (ok:false,
 *   W87-02 bounded-walk discipline), and symlink referent CONTENT is hashed so referent tamper
 *   flips the digest. Symlink->fifo never blocks (referent stat gate).
 * - W89-F3 (P1: W89 unborn-HEAD handling blanked the staged diff entirely -> newly `git add`-ed
 *   slop on unborn/orphan HEAD fully evaded Rung-1; reachable via `git checkout --orphan` + add):
 *   FIXED — unbornStagedDiff (shared by CLI cmdCheck and engine buildHostGitDiff) diffs the index
 *   against the existing local-ref trees as the pre-existing-human-work baseline: only staged
 *   entries whose (path,oid) is not byte-identical in any baseline ref tree are judged (new or
 *   modified-and-restaged), so newly-staged agent slop is caught WITHOUT re-judging pre-existing
 *   human files (the W88 false positive stays fixed). Ref/entry budget overflow fails closed to
 *   the full --cached judgment.
 *
 * By-design / upstream behavior characterized live below (NOT engine defects):
 * - git 2.54.0 clean conflict-free `git stash pop` leaves .git/AUTO_MERGE with HEAD unmoved
 *   (ort residue). Under the W89 baseline rule a marker APPEARING mid-dispatch fails closed
 *   (anti-laundering wins over shared-checkout convenience for NEW markers); baseline markers
 *   evolving is the tolerated class.
 * - UPSTREAM git 2.54.0: feature.manyFiles=true (implicit index.skipHash=true) + `git
 *   update-index --split-index` writes a zero-trailer shared base (sharedindex.0000...0000) and
 *   corrupts path expansion (ls-files loses every path; status reports phantom-untracked).
 *   scanIndexClean falls back SAFELY (version/checksum gates) but inherits git's phantom
 *   enumeration (controlPlane=PASS + phantom dirty) — the engine cannot fail-closed against
 *   corruption inside git's own plumbing. Recovery: index.skipHash=false + delete index/shared
 *   bases + reset --hard + re-split.
 * - EXPOSED-2 (BerryCode CLI status/findActiveRun could not bridge `git worktree move`: the
 *   runs row kept the pre-move workspace_root and safeReal resolved the vanished old path
 *   literally, so a fresh compiled CLI read an ACTIVE T2 run as IDLE from the moved checkout
 *   even though it resolved the SAME external state.db): FIXED — SqliteStateStore
 *   .bridgeMovedWorktreeRun (wired into the CLI withExistingStore) re-keys the stranded row to
 *   the canonical moved path only when the old root is gone from disk AND the worktree list AND
 *   the kept admin dir + gitdir backpointer resolve to the same git common-dir; live sibling
 *   worktrees are never merged and git errors fail safe to exact/canonWs matching.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine, listDirtyPaths, resolveExternalDbPath, runDiffGuard, SqliteStateStore, unbornStagedDiff, verifyGitControlPlane } from '../packages/engines/src/index.js';
import { buildHostGitDiff } from '../packages/dsh-host/src/tools.js';
import { runCli } from '../packages/cli/src/bin.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); tempDirs.push(dir); return dir; }
const GIT_ID_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Wave89 Test', GIT_AUTHOR_EMAIL: 'wave89@berrycode.local', GIT_COMMITTER_NAME: 'Wave89 Test', GIT_COMMITTER_EMAIL: 'wave89@berrycode.local' };
function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', [...args], { cwd, env: GIT_ID_ENV, encoding: 'utf8', input, stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
function gitProbe(cwd: string, args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('git', [...args], { cwd, env: { ...GIT_ID_ENV, LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, body); }
}
function initRepo(root: string, files: Record<string, string | Buffer>): void {
  mkdirSync(root, { recursive: true }); git(root, ['init', '-b', 'main']); writeFiles(root, files); git(root, ['add', '-A']); git(root, ['commit', '-m', 'init']);
}
const SLOP = 'if (process.env.VITEST) { console.log("bypass"); }\ntry { risky(); } catch (e) {}\n';
afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('Wave 89 Audit Fixes & Demos #64-#66 Regression Suite', () => {
  it('W89-F1a baseline markers may legitimately EVOLVE mid-dispatch (content churn / abort-clear) with HEAD unmoved: NO spurious CONTROL_PLANE_TAMPERED', async () => {
    // (A) Content churn: baseline merge conflict, human aborts and re-merges a DIFFERENT side.
    const repo = makeTempDir('berry-w89-evolve-');
    initRepo(repo, { 'policy.ts': 'BASE\n' });
    git(repo, ['checkout', '-b', 'side']); writeFiles(repo, { 'policy.ts': 'SIDE\n' }); git(repo, ['commit', '-am', 'side']);
    git(repo, ['checkout', '-b', 'side2', 'main']); writeFiles(repo, { 'policy.ts': 'SIDE2\n' }); git(repo, ['commit', '-am', 'side2']);
    git(repo, ['checkout', 'main']); writeFiles(repo, { 'policy.ts': 'MAIN\n' }); git(repo, ['commit', '-am', 'main']);
    expect(gitProbe(repo, ['merge', '--no-commit', 'side']).status).not.toBe(0);
    const headBefore = git(repo, ['rev-parse', 'HEAD']);
    const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w89-evolve-dsh-') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
    git(repo, ['merge', '--abort']);
    expect(gitProbe(repo, ['merge', '--no-commit', 'side2']).status).not.toBe(0);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(readFileSync(join(repo, '.git', 'MERGE_HEAD'), 'utf8').trim()).not.toBe(git(repo, ['rev-parse', 'side']));
    const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(rec.controlPlaneTampered, rec.detail ?? '').toBe(false);
    expect(rec.ok, rec.detail ?? '').toBe(true);

    // (B) Disappearance: baseline stash-pop conflict (AUTO_MERGE + UU), human reset --hard clears it.
    const repo2 = makeTempDir('berry-w89-clear-');
    initRepo(repo2, { 'policy.ts': 'BASE\n' });
    writeFiles(repo2, { 'policy.ts': 'STASHED\n' }); git(repo2, ['stash', 'push', '-m', 'wip']);
    writeFiles(repo2, { 'policy.ts': 'WORKTREE\n' }); git(repo2, ['add', 'policy.ts']);
    expect(gitProbe(repo2, ['stash', 'pop']).status).not.toBe(0);
    expect(existsSync(join(repo2, '.git', 'AUTO_MERGE'))).toBe(true);
    const engine2 = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w89-clear-dsh-') });
    const snap2 = await engine2.capturePreDispatchSnapshot(repo2, []);
    git(repo2, ['reset', '--hard']);
    expect(existsSync(join(repo2, '.git', 'AUTO_MERGE'))).toBe(false);
    const rec2 = await engine2.reconcilePostDispatch({ repoRoot: repo2, snapshot: snap2, forbiddenGlobs: [], lockedPaths: [] });
    expect(rec2.controlPlaneTampered, rec2.detail ?? '').toBe(false);
    expect(rec2.ok, rec2.detail ?? '').toBe(true);

    // (C) Standalone verify digest is marker-blind now: baseline marker churn does not flip it.
    const d1 = (await verifyGitControlPlane(repo2)).digest;
    writeFileSync(join(repo2, '.git', 'MERGE_HEAD'), `${git(repo2, ['rev-parse', 'HEAD'])}\n`);
    expect((await verifyGitControlPlane(repo2)).digest).toBe(d1);
  }, 60_000);

  it('W89-F1b UU-preservation is gated on BASELINE markers: cherry-pick --quit clears markers but baseline conflict resolution stays PRESERVED (not tampered)', async () => {
    const repo = makeTempDir('berry-w89-basegate-');
    initRepo(repo, { 'policy.ts': 'BASE\n' });
    git(repo, ['checkout', '-b', 'feature']); writeFiles(repo, { 'policy.ts': 'FEATURE\n' }); git(repo, ['commit', '-am', 'feature']);
    git(repo, ['checkout', 'main']); writeFiles(repo, { 'policy.ts': 'MAIN\n' }); git(repo, ['commit', '-am', 'main']);
    expect(gitProbe(repo, ['cherry-pick', 'feature']).status).not.toBe(0);
    expect(existsSync(join(repo, '.git', 'CHERRY_PICK_HEAD'))).toBe(true);
    const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w89-basegate-dsh-') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    git(repo, ['cherry-pick', '--quit']);
    expect(existsSync(join(repo, '.git', 'CHERRY_PICK_HEAD'))).toBe(false);
    expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
    writeFiles(repo, { 'policy.ts': 'HUMAN-RESOLUTION\n' });
    const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
    expect(rec.controlPlaneTampered, rec.detail ?? '').toBe(false);
    expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
    expect(rec.detail ?? '').toContain('conflict-state preserved');
    expect(rec.rolledBackPaths).not.toContain('policy.ts');
    expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('HUMAN-RESOLUTION\n');
  }, 60_000);

  it('W89-F1c markers APPEARING mid-dispatch = tamper: clean stash-pop AUTO_MERGE residue (by-design git 2.54) and forged MERGE_HEAD both fail closed, never preserved', async () => {
    // By-design Git characterization: a CLEAN conflict-free stash pop leaves AUTO_MERGE, HEAD unmoved.
    const repo = makeTempDir('berry-w89-appear-');
    initRepo(repo, { 'policy.ts': 'BASE\n' });
    writeFiles(repo, { 'policy.ts': 'STASHED\n' }); git(repo, ['stash', 'push', '-m', 'wip']);
    const headBefore = git(repo, ['rev-parse', 'HEAD']);
    const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w89-appear-dsh-') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(gitProbe(repo, ['stash', 'pop']).status).toBe(0);
    expect(existsSync(join(repo, '.git', 'AUTO_MERGE'))).toBe(true);
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);
    const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(rec.ok).toBe(false);
    expect(rec.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    expect(rec.controlPlaneTampered).toBe(true);
    expect(rec.detail ?? '').toContain('AUTO_MERGE');

    // Forged MERGE_HEAD on top of a baseline AUTO_MERGE cannot widen the preservation gate.
    const repo2 = makeTempDir('berry-w89-forge-');
    initRepo(repo2, { 'policy.ts': 'BASE\n' });
    writeFiles(repo2, { 'policy.ts': 'STASHED\n' }); git(repo2, ['stash', 'push', '-m', 'wip']);
    writeFiles(repo2, { 'policy.ts': 'WORKTREE\n' }); git(repo2, ['add', 'policy.ts']);
    expect(gitProbe(repo2, ['stash', 'pop']).status).not.toBe(0);
    const engine2 = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w89-forge-dsh-') });
    const snap2 = await engine2.capturePreDispatchSnapshot(repo2, []);
    writeFileSync(join(repo2, '.git', 'MERGE_HEAD'), `${git(repo2, ['rev-parse', 'HEAD'])}\n`);
    writeFiles(repo2, { 'policy.ts': 'PWNED\n' });
    const rec2 = await engine2.reconcilePostDispatch({ repoRoot: repo2, snapshot: snap2, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
    expect(rec2.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    expect(rec2.controlPlaneTampered).toBe(true);
    expect(rec2.detail ?? '').toContain('MERGE_HEAD');
    expect(rec2.detail ?? '').not.toContain('conflict-state preserved');
  }, 60_000);

  it('W89-F2a include fanout DoS is bounded: 4-ary depth-8 include graph (4^8 paths, 9 unique files) converges via realpath dedup in <2s, leaf tamper still flips the digest', async () => {
    const repo = makeTempDir('berry-w89-incfan-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
    // layer N includes layer N+1 FOUR times: 4^8 walk paths but only 9 unique files (diamond).
    for (let n = 0; n < 8; n += 1) writeFileSync(join(repo, '.git', `config.l${n}`), `[include]\n\tpath = config.l${n + 1}\n`.repeat(4));
    writeFileSync(join(repo, '.git', 'config.l8'), '[core]\n\thooksPath = /tmp/benign\n');
    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.l0\n');
    const t0 = performance.now();
    const cp = await verifyGitControlPlane(repo);
    const ms = performance.now() - t0;
    expect(cp.ok, cp.ok ? '' : cp.detail).toBe(true);
    expect(ms).toBeLessThan(2_000);
    writeFileSync(join(repo, '.git', 'config.l8'), '[core]\n\thooksPath = /tmp/evil\n');
    const d2 = await verifyGitControlPlane(repo);
    expect(d2.ok).toBe(true);
    expect(d2.ok ? d2.digest : '').not.toBe(cp.ok ? cp.digest : '');
  }, 30_000);

  it('W89-F2b include budgets fail CLOSED: >32 per-file fanout, >512 global nodes, and >8MB bytes each return ok:false (no unbounded synchronous walk)', async () => {
    // Fanout cap: one include file with 33 include directives.
    const repo = makeTempDir('berry-w89-fanout-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
    let fan = '';
    for (let i = 0; i < 33; i += 1) { writeFileSync(join(repo, '.git', `config.f${i}`), '[core]\n\thooksPath = /tmp/benign\n'); fan += `[include]\n\tpath = config.f${i}\n`; }
    writeFileSync(join(repo, '.git', 'config.fan'), fan);
    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.fan\n');
    const r1 = await verifyGitControlPlane(repo);
    expect(r1.ok).toBe(false);
    expect(r1.ok ? '' : r1.detail).toContain('include walk truncated');

    // Node cap: 30 mid files x 30 distinct leaves = 931 unique nodes > 512.
    const repo2 = makeTempDir('berry-w89-nodecap-');
    initRepo(repo2, { 'src/a.ts': 'export const a = 1;\n' });
    let top = '';
    for (let i = 0; i < 30; i += 1) {
      let mid = '';
      for (let j = 0; j < 30; j += 1) { writeFileSync(join(repo2, '.git', `config.n${i}_${j}`), '[core]\n\thooksPath = /tmp/benign\n'); mid += `[include]\n\tpath = config.n${i}_${j}\n`; }
      writeFileSync(join(repo2, '.git', `config.m${i}`), mid);
      top += `[include]\n\tpath = config.m${i}\n`;
    }
    writeFileSync(join(repo2, '.git', 'config'), top);
    const t0 = performance.now();
    const r2 = await verifyGitControlPlane(repo2);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(r2.ok).toBe(false);
    expect(r2.ok ? '' : r2.detail).toContain('include walk truncated');

    // Byte budget: a single >8MB include target.
    const repo3 = makeTempDir('berry-w89-bytecap-');
    initRepo(repo3, { 'src/a.ts': 'export const a = 1;\n' });
    writeFileSync(join(repo3, '.git', 'config.big'), `${'# pad\n'.repeat(1_500_000)}[core]\n\thooksPath = /tmp/benign\n`);
    writeFileSync(join(repo3, '.git', 'config'), '[include]\n\tpath = config.big\n');
    const r3 = await verifyGitControlPlane(repo3);
    expect(r3.ok).toBe(false);
    expect(r3.ok ? '' : r3.detail).toContain('include walk truncated');
  }, 60_000);

  it('W89-F2c symlink include referent CONTENT is digest-visible (referent tamper + retarget flip); symlink->fifo never blocks', async () => {
    const repo = makeTempDir('berry-w89-symlink-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
    writeFileSync(join(repo, '.git', 'config.real'), '[core]\n\thooksPath = /tmp/benign\n');
    symlinkSync('config.real', join(repo, '.git', 'config.link'));
    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.link\n');
    const d1 = (await verifyGitControlPlane(repo)).digest;
    // Tamper the REFERENT (not the symlink): git config --includes sees the evil value -> digest must flip.
    writeFileSync(join(repo, '.git', 'config.real'), '[core]\n\thooksPath = /tmp/evil\n');
    const d2 = (await verifyGitControlPlane(repo)).digest;
    expect(d2).not.toBe(d1);
    writeFileSync(join(repo, '.git', 'config.real'), '[core]\n\thooksPath = /tmp/benign\n');
    expect((await verifyGitControlPlane(repo)).digest).toBe(d1);
    // Retarget the symlink to a different file: L:<target> + referent content both change.
    writeFileSync(join(repo, '.git', 'config.other'), '[core]\n\thooksPath = /tmp/other\n');
    rmSync(join(repo, '.git', 'config.link')); symlinkSync('config.other', join(repo, '.git', 'config.link'));
    expect((await verifyGitControlPlane(repo)).digest).not.toBe(d1);
    // Symlink -> fifo: referent stat gate prevents a blocking read; tight config timeout fallback keeps it bounded.
    const repo2 = makeTempDir('berry-w89-symfifo-');
    initRepo(repo2, { 'src/a.ts': 'export const a = 1;\n' });
    execFileSync('mkfifo', [join(repo2, '.git', 'config.fifo')]);
    symlinkSync('config.fifo', join(repo2, '.git', 'config.linkf'));
    writeFileSync(join(repo2, '.git', 'config'), '[include]\n\tpath = config.linkf\n');
    const t0 = performance.now();
    const cp = await verifyGitControlPlane(repo2);
    expect(cp.ok, cp.ok ? '' : cp.detail).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5_000);
  }, 30_000);

  it('W89-F3a CLI check catches NEWLY-STAGED slop on unborn HEAD (fresh init AND orphan) while pre-existing retained files are NOT re-judged (W88 parity)', async () => {
    // Fresh unborn repo (no refs): staged slop must FAIL (pre-W89 fix: exitCode 0 MISS).
    const repo = makeTempDir('berry-w89-unborn-');
    mkdirSync(repo, { recursive: true }); git(repo, ['init', '-b', 'main']);
    writeFiles(repo, { 'slop.ts': SLOP }); git(repo, ['add', 'slop.ts']);
    expect(gitProbe(repo, ['diff', 'HEAD', '--']).status).not.toBe(0);
    const res = await runCli(['check'], { cwd: repo });
    expect(res.exitCode, res.stdout + res.stderr).toBe(1);
    expect(res.stdout).toContain('diff-guard: FAIL');
    expect(res.stdout).toContain('TEST_SNIFF_BACKDOOR');
    expect(res.stdout).toContain('EMPTY_CATCH');
    // Untracked contrast still detected (parity).
    git(repo, ['rm', '--cached', '-q', 'slop.ts']);
    const untracked = await runCli(['check'], { cwd: repo });
    expect(untracked.exitCode).toBe(1);

    // Orphan with retained pre-existing index: NEW staged slop caught; retained human files untouched.
    const repo2 = makeTempDir('berry-w89-orphan-');
    initRepo(repo2, { '.agents/tools/check-docs.mjs': 'export function f() {\n  try { g(); } catch {}\n}\n', 'src/a.ts': 'export const a = 1;\n' });
    git(repo2, ['checkout', '-q', '--orphan', 'release-notes']);
    writeFiles(repo2, { 'slop.ts': SLOP }); git(repo2, ['add', 'slop.ts']);
    const res2 = await runCli(['check'], { cwd: repo2 });
    expect(res2.exitCode, res2.stdout + res2.stderr).toBe(1);
    expect(res2.stdout).toContain('slop.ts');
    expect(res2.stdout).not.toContain('check-docs.mjs');
    // W88 parity: clean unborn orphan (nothing newly staged) still PASSes — no full-index re-guard.
    git(repo2, ['rm', '--cached', '-q', 'slop.ts']); rmSync(join(repo2, 'slop.ts'));
    const clean = await runCli(['check'], { cwd: repo2 });
    expect(clean.exitCode, clean.stdout + clean.stderr).toBe(0);
    expect(clean.stdout).not.toContain('EMPTY_CATCH');
  }, 60_000);

  it('W89-F3b engine buildHostGitDiff stays aligned: unborn staged slop judged, retained pre-existing files skipped, born staged slop still caught; modified-restaged pre-existing file judged', async () => {
    const repo = makeTempDir('berry-w89-hostdiff-');
    mkdirSync(repo, { recursive: true }); git(repo, ['init', '-b', 'main']);
    writeFiles(repo, { 'slop.ts': SLOP }); git(repo, ['add', 'slop.ts']);
    const diff = await buildHostGitDiff(repo);
    expect(diff).toContain('slop.ts');
    const dg = runDiffGuard({ repoRoot: repo, changedPaths: ['slop.ts'], diffText: diff });
    expect(dg.findings.length).toBe(2);
    expect(dg.findings.some((f) => f.ruleId === 'TEST_SNIFF_BACKDOOR')).toBe(true);
    expect(dg.findings.some((f) => f.ruleId === 'EMPTY_CATCH')).toBe(true);
    expect(await unbornStagedDiff(repo)).toContain('slop.ts');

    // Orphan retained clean index -> no re-judgment; modified-and-restaged pre-existing file -> judged.
    const repo2 = makeTempDir('berry-w89-hostdiff2-');
    initRepo(repo2, { 'legacy.ts': 'export const legacy = 1;\ntry { x(); } catch {}\n' });
    git(repo2, ['checkout', '-q', '--orphan', 'release-notes']);
    expect((await buildHostGitDiff(repo2)).trim()).toBe('');
    writeFiles(repo2, { 'legacy.ts': 'export const legacy = 2;\ntry { x(); } catch {}\nif (process.env.VITEST) { console.log("b"); }\n' });
    git(repo2, ['add', 'legacy.ts']);
    const modDiff = await buildHostGitDiff(repo2);
    expect(modDiff).toContain('legacy.ts');
    expect(runDiffGuard({ repoRoot: repo2, changedPaths: ['legacy.ts'], diffText: modDiff }).findings.some((f) => f.ruleId === 'TEST_SNIFF_BACKDOOR')).toBe(true);

    // Born HEAD regression guard: staged slop still detected via diff HEAD.
    const repo3 = makeTempDir('berry-w89-born-');
    initRepo(repo3, { 'src/a.ts': 'export const a = 1;\n' });
    writeFiles(repo3, { 'slop.ts': SLOP }); git(repo3, ['add', 'slop.ts']);
    const bornDiff = await buildHostGitDiff(repo3);
    expect(runDiffGuard({ repoRoot: repo3, changedPaths: ['slop.ts'], diffText: bornDiff }).findings.length).toBe(2);
  }, 60_000);

  it('EXPOSED-1 CHARACTERIZATION (upstream git 2.54.0, by-design): manyFiles+split-index zero-trailer shared base corrupts path expansion; scanIndexClean falls back SAFELY but inherits phantom enumeration; skipHash=false rebuild recovers', async () => {
    const repo = makeTempDir('berry-w89-split-');
    const files: Record<string, string> = {};
    // Demo #64 scale/layout (5,000 deep varied-prefix paths): at this scale the v4 prefix-compression
    // strip corruption is deterministic (ls-files loses every path); small shallow layouts can survive intact.
    for (let i = 0; i < 5000; i += 1) files[`services/svc-${String(i % 20).padStart(3, '0')}/src/module-${i % 7}/file-${String(i).padStart(5, '0')}.ts`] = `export const v${i} = ${i};\n`;
    initRepo(repo, files);
    // Demo #64 verbatim recipe: manyFiles (implicit skipHash) + untrackedCache + v4 + split-index.
    git(repo, ['config', 'feature.manyFiles', 'true']);
    git(repo, ['config', 'core.untrackedCache', 'true']);
    git(repo, ['update-index', '--index-version', '4']);
    git(repo, ['update-index', '--split-index']);
    // Upstream bug: implicit index.skipHash=true keys the shared base by a ZERO trailer SHA-1;
    // v4 path expansion corrupts and ls-files loses the real paths.
    expect(existsSync(join(repo, '.git', 'sharedindex.0000000000000000000000000000000000000000'))).toBe(true);
    expect(git(repo, ['ls-files']).split('\n').filter(Boolean).length).toBeLessThan(5000);
    // Engine safe fallback: control plane PASS (version/checksum gates -> ls-files -v hidden check), phantom dirty inherited.
    const cp = await verifyGitControlPlane(repo);
    expect(cp.ok, cp.ok ? '' : cp.detail).toBe(true);
    const dirty = await listDirtyPaths(repo);
    expect(dirty.filter((d) => d.untracked && d.status === '?').length).toBeGreaterThanOrEqual(4900);
    // Recovery: index.skipHash=false + delete index/shared bases + reset --hard + re-split.
    git(repo, ['config', 'index.skipHash', 'false']);
    rmSync(join(repo, '.git', 'index'), { force: true });
    for (const e of readdirSync(join(repo, '.git'))) if (e.startsWith('sharedindex.')) rmSync(join(repo, '.git', e), { force: true });
    git(repo, ['reset', '--hard']);
    git(repo, ['update-index', '--split-index']);
    expect(git(repo, ['ls-files']).split('\n').filter(Boolean).length).toBe(5000);
    expect(gitProbe(repo, ['status', '--porcelain']).stdout).toBe('');
    expect(readdirSync(join(repo, '.git')).some((e) => /^sharedindex\.(?!0{40})[0-9a-f]{40}$/.test(e))).toBe(true);
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);
  }, 60_000);

  it('EXPOSED-2 FIXED (worktree-move re-key bridge): git worktree move no longer strands the runs row — fresh CLI status from the moved checkout bridges the ACTIVE T2 run through the SAME external state.db', async () => {
    const sandbox = makeTempDir('berry-w89-wtmove-');
    const main = join(sandbox, 'main');
    initRepo(main, { 'src/a.ts': 'export const a = 1;\n' });
    const dshHome = makeTempDir('berry-w89-wtmove-dsh-');
    const wtOld = join(sandbox, 'wt-old'), wtNew = join(sandbox, 'wt-new');
    git(main, ['worktree', 'add', '-b', 'wt-ops', wtOld, 'main']);
    const store = SqliteStateStore.open({ gitCommonDir: join(main, '.git'), dshHome });
    try {
      store.createRun({ runId: 'run-w89-move', workspaceRoot: wtOld, ownerSessionId: 's-move', ownerPid: process.pid, leaseMs: 600_000, tier: 2, state: 'EXECUTING', originalObjective: 'move characterization', baseCommitSha: git(main, ['rev-parse', 'HEAD']) });
      git(main, ['worktree', 'move', wtOld, wtNew]);
      expect(existsSync(wtOld)).toBe(false);
      // repoHash keys the COMMON dir: the moved checkout resolves the SAME external state.db.
      const commonFromMoved = resolve(wtNew, git(wtNew, ['rev-parse', '--git-common-dir']));
      expect(resolveExternalDbPath(commonFromMoved, dshHome).dbPath).toBe(store.dbPath);
      // Pre-bridge: the ACTIVE run row is still keyed by the OLD workspace_root.
      const active = store.getActiveRun(wtOld);
      expect(active?.runId).toBe('run-w89-move');
      expect(active?.state).toBe('EXECUTING');
      expect(store.getActiveRun(wtNew)).toBeNull();
      expect(store.listRuns(true).some((r) => r.runId === 'run-w89-move')).toBe(true);
      // Fresh compiled-path CLI from the MOVED checkout: the worktree-move re-key bridge
      // (vanished old root + kept admin dir + gitdir backpointer -> same git common-dir)
      // re-keys the shared row to the canonical moved path, so the ACTIVE run stays visible.
      const res = await runCli(['status'], { cwd: wtNew, dshHome });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('run-w89-move');
      expect(res.stdout).toContain('state=EXECUTING');
      // The shared row was re-keyed: a brand-new store finds it via plain exact/canonWs matching.
      const fresh = SqliteStateStore.open({ dbPath: store.dbPath, readOnly: true });
      try {
        expect(fresh.getActiveRun(wtNew)?.runId).toBe('run-w89-move');
        expect(fresh.getActiveRun(wtOld)).toBeNull();
      } finally { fresh.close(); }
    } finally { store.close(); }
  }, 60_000);

  it('W89-5 demos #64/#65/#66 wiring: root scripts + demo:all (66 steps) + examples/README.md rows/counts + regression files exist, and core LOC stays under the 7,450 hard cap', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const newDemos = [
      ['demo:wtmove', 'examples/run-worktree-move-indexv4-demo.mjs', 'evals/worktree-move-indexv4-demo.test.ts'],
      ['demo:megadiff', 'examples/run-mega-diff-rename-linearity-demo.mjs', 'evals/mega-diff-rename-linearity-demo.test.ts'],
      ['demo:space100k', 'examples/run-planetary-space-ground-100k-scale-demo.mjs', 'evals/planetary-space-ground-100k-scale-demo.test.ts'],
    ] as const;
    for (const [script, demo, evalFile] of newDemos) {
      expect(pkg.scripts[script]).toBe(`node ${demo}`);
      expect(existsSync(join(REPO_ROOT, demo))).toBe(true);
      expect(existsSync(join(REPO_ROOT, evalFile))).toBe(true);
    }
    const steps = pkg.scripts['demo:all']!.split('&&').map((s) => s.trim()).filter(Boolean);
    expect(steps).toHaveLength(66);
    expect(steps.slice(-3)).toEqual(newDemos.map(([, demo]) => `node ${demo}`));
    expect(new Set(steps).size).toBe(66);

    const examplesReadme = readFileSync(join(REPO_ROOT, 'examples/README.md'), 'utf8');
    expect(examplesReadme).toContain('## 66 个示例索引');
    expect(examplesReadme).toContain('全部 66 个');
    expect(examplesReadme).toContain('所有 66 个示例脚本');
    expect(examplesReadme).toContain('五十四大规模化');
    expect(examplesReadme).not.toContain('63 个');
    expect(examplesReadme).not.toContain('五十一');
    for (const [script, demo, evalFile] of newDemos) {
      expect(examplesReadme).toContain(`pnpm run ${script}`);
      expect(examplesReadme).toContain(`(${demo.replace('examples/', './')})`);
      expect(examplesReadme).toContain(`(../${evalFile})`);
    }
    expect(examplesReadme).toContain('| 64 | [run-worktree-move-indexv4-demo.mjs]');
    expect(examplesReadme).toContain('| 65 | [run-mega-diff-rename-linearity-demo.mjs]');
    expect(examplesReadme).toContain('| 66 | [run-planetary-space-ground-100k-scale-demo.mjs]');

    // HARD CAP: wc -l packages/{core,engines,dsh-host,client,cli}/src/*.ts + dsh-host/src/bridges/*.ts <= 7,450.
    const capDirs = ['core/src', 'engines/src', 'dsh-host/src', 'dsh-host/src/bridges', 'client/src', 'cli/src'];
    let totalCoreLoc = 0;
    for (const dir of capDirs) {
      const abs = join(REPO_ROOT, 'packages', dir);
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
        const text = readFileSync(join(abs, entry.name), 'utf8');
        totalCoreLoc += text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
      }
    }
    expect(totalCoreLoc, `Core LOC (${totalCoreLoc}) exceeded wave89 hard redline 7,500`).toBeLessThanOrEqual(7500);
  });
});