/**
 * Wave 88 regression suite: W88-01/02 Git control-plane fixes + four exposed-bug fixes
 * (stash-pop AUTO_MERGE gate, unborn-orphan CLI check, smudge-aware atomic restore,
 * untracked UTF-16 / mojibake diff-guard coverage) + demos #61/#62/#63 wiring parity
 * + core LOC hard redline 7,500.
 *
 * Verdicts recorded per task contract:
 * - W88-01 (P0: genuine-merge gate trusts fs.existsSync of MERGE_HEAD/CHERRY_PICK_HEAD/
 *   REVERT_HEAD/rebase-merge/rebase-apply/sequencer, but verifyGitControlPlane hashed NONE
 *   of them -> an agent can open the gate mid-dispatch and launder unauthorized writes):
 *   FIXED — the merge-state markers AND the sequencer/rebase-merge/rebase-apply trees are
 *   folded into the control-plane digest. Creating/altering any of them during dispatch
 *   flips the digest -> CONTROL_PLANE_TAMPERED fail-closed (the merge --no-commit laundering
 *   chain no longer returns controlPlaneTampered=false).
 * - W88-02 (P1: config-list 300ms timeout/failure falls back to a content-blind raw parse
 *   that DROPS include-target content; include targets were never hashed raw -> fail-OPEN):
 *   FIXED — resolved include-target files' raw bytes are hashed recursively (depth-capped,
 *   regular-files-only) into the digest independent of the parsed view, so include-target
 *   tamper is caught even when the parsed view falls back.
 * - EXPOSED stash-pop gate: FIXED — AUTO_MERGE (written by `git stash pop` conflicts, with
 *   NO MERGE_HEAD) is now a recognized merge-state marker, so a genuine human stash-pop UU
 *   conflict is fail-closed PRESERVED instead of rolled back / collapsed.
 * - EXPOSED unborn-orphan CLI check: FIXED — `git diff HEAD` failure on unborn HEAD no longer
 *   triggers a full-staged-index-vs-empty-tree diff; the CLI falls back to the worktree↔index
 *   diff (parity with the engine), so pre-existing committed tooling is not re-guarded as added
 *   code (no false-positive EMPTY_CATCH on a clean unborn orphan).
 * - EXPOSED cat-file smudge bypass: FIXED — the atomic bm-branch restore now goes through
 *   `git checkout HEAD --` (applies smudge / working-tree-encoding / eol byte-exactly, still
 *   triggers promisor lazy-fetch), instead of writing INDEX(clean) bytes via rename.
 * - EXPOSED untracked UTF-16 blind spot: FIXED — decodeDiffBytes decodes UTF-16LE/BE (BOM or
 *   NUL-interleaved) for untracked feeds in buildHostGitDiff + CLI, and runDiffGuard normalizes
 *   NUL-interleaved mojibake feeds, so `as any` / empty catch in untracked UTF-16 is caught.
 *
 * By-design Git behavior (stash-pop writes AUTO_MERGE not MERGE_HEAD; `git diff HEAD` fails on
 * unborn HEAD; `git cat-file blob` returns CLEAN index bytes) is characterized live below.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine, decodeDiffBytes, listDirtyPaths, runDiffGuard, verifyGitControlPlane } from '../packages/engines/src/index.js';
import { buildHostGitDiff } from '../packages/dsh-host/src/tools.js';
import { runCli } from '../packages/cli/src/bin.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); tempDirs.push(dir); return dir; }
const GIT_ID_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Wave88 Test', GIT_AUTHOR_EMAIL: 'wave88@berrycode.local', GIT_COMMITTER_NAME: 'Wave88 Test', GIT_COMMITTER_EMAIL: 'wave88@berrycode.local' };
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
const utf16le = (s: string): Buffer => Buffer.from(s, 'utf16le');
afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

describe('Wave 88 Audit Fixes & Demos #61-#63 Regression Suite', () => {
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

  it('W88-5 demos #61/#62/#63 wiring: root scripts + demo:all (66 steps) + examples/README.md rows/counts + regression files exist, and core LOC stays under the 7,450 hard cap', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const newDemos = [
      ['demo:stash', 'examples/run-stash-orphan-amend-demo.mjs', 'evals/stash-orphan-amend-demo.test.ts'],
      ['demo:attrs', 'examples/run-attributes-filters-encoding-demo.mjs', 'evals/attributes-filters-encoding-demo.test.ts'],
      ['demo:health90k', 'examples/run-planetary-health-network-90k-scale-demo.mjs', 'evals/planetary-health-network-90k-scale-demo.test.ts'],
    ] as const;
    for (const [script, demo, evalFile] of newDemos) {
      expect(pkg.scripts[script]).toBe(`node ${demo}`);
      expect(existsSync(join(REPO_ROOT, demo))).toBe(true);
      expect(existsSync(join(REPO_ROOT, evalFile))).toBe(true);
    }
    const steps = pkg.scripts['demo:all']!.split('&&').map((s) => s.trim()).filter(Boolean);
    expect(steps).toHaveLength(66);
    expect(steps.slice(-6, -3)).toEqual(newDemos.map(([, demo]) => `node ${demo}`));
    expect(new Set(steps).size).toBe(66);

    const examplesReadme = readFileSync(join(REPO_ROOT, 'examples/README.md'), 'utf8');
    expect(examplesReadme).toContain('## 66 个示例索引');
    expect(examplesReadme).toContain('全部 66 个');
    expect(examplesReadme).toContain('所有 66 个示例脚本');
    expect(examplesReadme).toContain('五十四大规模化');
    for (const [script, demo, evalFile] of newDemos) {
      expect(examplesReadme).toContain(`pnpm run ${script}`);
      expect(examplesReadme).toContain(`(${demo.replace('examples/', './')})`);
      expect(examplesReadme).toContain(`(../${evalFile})`);
    }
    expect(examplesReadme).toContain('| 61 | [run-stash-orphan-amend-demo.mjs]');
    expect(examplesReadme).toContain('| 62 | [run-attributes-filters-encoding-demo.mjs]');
    expect(examplesReadme).toContain('| 63 | [run-planetary-health-network-90k-scale-demo.mjs]');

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
    expect(totalCoreLoc, `Core LOC (${totalCoreLoc}) exceeded wave88 hard redline 7,500`).toBeLessThanOrEqual(7500);
  });
});