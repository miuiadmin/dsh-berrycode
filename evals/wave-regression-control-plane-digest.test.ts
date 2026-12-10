/**
 * Grouped wave-regression suite (HEAVY): git control-plane *digest* integrity.
 *
 * Consolidated from the per-wave audit regression files (Wave 107):
 *   - wave86-audit-and-demo55-57-regression (W86-01/01b/02/03/04, promisor semantics,
 *     rebase-UU rollback preservation, arch-fitness 128-pattern cap)
 *   - wave87-audit-and-demo58-60-regression (W87-01/01b forged-UU, W87-02/02b ignored-walk
 *     bounds, W87-03 worktree-config includes, W87-04/04b verify memoization + fifo timeout)
 *   - wave89-audit-and-demo64-66-regression (W89-F1a/b/c marker baseline, F2a/b/c include
 *     fanout budgets, F3a/b unborn-HEAD staged judgement, EXPOSED-1/2)
 *
 * Every test body below is carried over verbatim from its wave file (no assertion was
 * weakened or removed); only the shared harness was unified. Two seeding helpers are kept
 * side by side (seedPackedRepo86 / seedPackedRepo87) because the two waves emitted the
 * fast-import "from" command in a different position and the commit-graph/midx assertions
 * were written against those exact object-store shapes. (Wave 108 measured both emissions
 * to be bit-identical — same HEAD, same object list, same config — and the shared 40x5
 * template is built with the wave87 shape.)
 *
 * WAVE 108 FIXTURE SHARING: the provably identical repo shapes (the `{src/a.ts}` base, the
 * packed 40x5 midx+commit-graph repo, and the pre-conflict cherry-pick / stash graphs) are
 * seeded once per worker and handed to each test as a private `cp -a` copy, because every
 * consumer mutates its repo. See the `Wave 108 fixture sharing` block below for exactly
 * which sites share, and which near-identical repos are deliberately left separate.
 *
 * SECURITY: these are fail-closed control-plane invariants (CONTROL_PLANE_TAMPERED). The
 * group is heavy-tier because of measured cost, exactly as the five absorbed suites were;
 * no invariant moved from fast to heavy, and the fast-tier owners named in
 * evals/helpers/test-tiers.ts are unchanged.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { harnessBudget, machineBudget as evalMachineBudget, perfBudget as evalPerfBudget } from '../examples/perf-budget.mjs';
import { runCli } from '../packages/cli/src/bin.js';
import {
  execHardenedGit,
  GitWorkspaceEngine,
  listDirtyPaths,
  resolveExternalDbPath,
  runArchFitnessCheck,
  runDiffGuard,
  SqliteStateStore,
  unbornStagedDiff,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';
import { buildHostGitDiff } from '../packages/dsh-host/src/tools.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];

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

/** Packed fast-import seed shared by both wave shapes; only the "from" position differs. */
function seedPackedRepoImpl(root: string, fileCount: number, commits: number, fromAfterData: boolean): string {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  const lines: string[] = [];
  for (let c = 0; c < commits; c += 1) {
    lines.push('commit refs/heads/main', `mark :${c + 1}`);
    if (c > 0 && !fromAfterData) lines.push(`from :${c}`);
    lines.push(
      'author Wave Regression Test <wave-regression@berrycode.local> 1700000000 +0000',
      'committer Wave Regression Test <wave-regression@berrycode.local> 1700000000 +0000',
      'data 16',
      `seed commit ${c + 1}`.padEnd(16, ' ').slice(0, 16),
    );
    if (c > 0 && fromAfterData) lines.push(`from :${c}`);
    for (let i = 0; i < fileCount; i += 1) {
      const rel = `src/f${String(i + 1).padStart(5, '0')}.ts`;
      const body = `export const v${c} = ${i};\n`;
      lines.push(`M 100644 inline ${rel}`, `data ${Buffer.byteLength(body)}`, body.replace(/\n$/, ''));
    }
    lines.push('done');
  }
  git(root, ['fast-import', '--quiet'], `${lines.join('\n')}\n`);
  git(root, ['reset', '--hard', 'HEAD']);
  git(root, ['gc', '--quiet']);
  git(root, ['multi-pack-index', 'write']);
  git(root, ['commit-graph', 'write', '--reachable']);
  return git(root, ['rev-parse', 'HEAD']);
}

/** wave86 shape: "from" written before the author/committer/data block. */
function seedPackedRepo86(root: string, fileCount: number, commits = 1): string {
  return seedPackedRepoImpl(root, fileCount, commits, false);
}

/** wave87 shape: "from" written after the commit message data (documented order). */
function seedPackedRepo87(root: string, fileCount: number, commits = 1): string {
  return seedPackedRepoImpl(root, fileCount, commits, true);
}

/**
 * Wave 108 fixture sharing (measured optimisation; no assertion changed).
 *
 * Several describes below seed repositories that are identical where it matters
 * (verified by object-list / tree / config / status / conflict-marker equality,
 * not by eyeballing the recipes): the `{src/a.ts}` control-plane base, the packed
 * 40-files/5-commits midx+commit-graph repo, the branch graph immediately before
 * the conflicting cherry-pick, and the stash graph immediately before the
 * conflicting stash pop. Seeding each shape once per worker and handing every
 * consumer its own `cp -a` copy starts those tests from a byte-for-byte identical
 * state while spawning git far fewer times (measured on this file: 629 -> 580 real
 * git spawns, ~35.2s -> ~34.7s isolated on the default 2-fork host).
 *
 * Isolation is mandatory, not an optimisation: every consumer mutates its
 * repository (whole-file `.git/config` rewrites, merge/cherry-pick markers,
 * grafted commit-graph/midx bytes, `gc`), so a shared MUTABLE repo would let one
 * test corrupt another's fixture. The templates are therefore never given to a
 * test; only disposable copies are. Each copy lives in the test's own temp dir
 * and is removed by the existing afterEach; the templates are removed once in
 * the afterAll below.
 *
 * Deliberately NOT unified (their difference is load-bearing):
 * - W86-01 (24 files / 5 commits) vs W86-01b (16 files / 4 commits): both seed
 *   fast-import chain-graft repos of a DIFFERENT shape; the size difference is
 *   not asserted, but unifying them would change one test's seeded content, so
 *   it is out of scope for "share an identical fixture".
 * - W86-04 / W87-02 / EXPOSED-1: ~5,000-file repos whose exact paths and
 *   layouts ARE the subject (ignored-walk enumeration, split-index path
 *   expansion), so nothing is shareable.
 * - W86-REBASE_UU (extra `other.ts`) vs W87-01b (single `policy.ts`): the trees
 *   differ, and the firewall allowed-glob shape depends on it.
 * - Everything that mutates the control plane before the assertions (config
 *   rewrites, grafts, fifos) still receives its own repo, never a template.
 */
const sharedFixtures = new Map<string, string>();
let sharedFixtureRoot: string | undefined;

function sharedFixturePath(name: string, build: (root: string) => void): string {
  const existing = sharedFixtures.get(name);
  if (existing !== undefined) return existing;
  sharedFixtureRoot ??= realpathSync(mkdtempSync(join(tmpdir(), 'berry-wave-shared-')));
  const root = join(sharedFixtureRoot, name);
  mkdirSync(root, { recursive: true });
  build(root);
  sharedFixtures.set(name, root);
  return root;
}

/** Lazily seed `name` once, then copy it into a fresh mutable temp dir for this test. */
function copySharedFixture(name: string, prefix: string, build: (root: string) => void): string {
  const dest = makeTempDir(prefix);
  execFileSync('cp', ['-a', `${sharedFixturePath(name, build)}/.`, dest]);
  return dest;
}

/** The `{src/a.ts}` base: W86-03, promisor, W87-03/04b, W89-F2a/F2b/F2c, F3b (repo3). */
const seedBaseSrcRepo = (root: string): void => initRepo(root, { 'src/a.ts': 'export const a = 1;\n' });
/** Packed 40-files/5-commits repo with midx + reachable commit-graph: W86-02 and W87-04. */
const seedPacked40x5 = (root: string): void => { seedPackedRepo87(root, 40, 5); };
/** Branch graph immediately before the conflicting cherry-pick: W87-01b (repo2) and W89-F1b. */
const seedPreCherryPickConflict = (root: string): void => {
  initRepo(root, { 'policy.ts': 'BASE\n' });
  git(root, ['checkout', '-b', 'feature']); writeFiles(root, { 'policy.ts': 'FEATURE\n' }); git(root, ['commit', '-am', 'feature']);
  git(root, ['checkout', 'main']); writeFiles(root, { 'policy.ts': 'MAIN\n' }); git(root, ['commit', '-am', 'main']);
};
/** Stash graph immediately before the conflicting stash pop: W89-F1a (repo2) and W89-F1c (repo2). */
const seedPreStashPopConflict = (root: string): void => {
  initRepo(root, { 'policy.ts': 'BASE\n' });
  writeFiles(root, { 'policy.ts': 'STASHED\n' }); git(root, ['stash', 'push', '-m', 'wip']);
  writeFiles(root, { 'policy.ts': 'WORKTREE\n' }); git(root, ['add', 'policy.ts']);
};

afterAll(() => {
  if (sharedFixtureRoot !== undefined) rmSync(sharedFixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Append one commit (root-level tip.txt) and split-write so git 2.54 materializes a commit-graphs/ CHAIN. */
function forceCommitGraphChain(root: string): void {
  writeFiles(root, { 'tip.txt': 'chainTip\n' });
  git(root, ['add', 'tip.txt']);
  git(root, ['commit', '-m', 'chain tip']);
  git(root, ['commit-graph', 'write', '--reachable', '--split', '--size-multiple=2']);
}

/**
 * Graft HEAD's cached root-tree OID inside the commit-graph (single file OR chain) to
 * `forgedTree`, recomputing the trailing checksum so the file stays internally valid.
 * Returns true if a graph entry for HEAD was patched.
 */
function graftHeadTree(root: string, forgedTree: string): boolean {
  const head = git(root, ['rev-parse', 'HEAD']);
  const realTree = git(root, ['cat-file', 'commit', 'HEAD']).split('\n')[0]!.split(' ')[1]!;
  const candidates: string[] = [];
  const single = join(root, '.git', 'objects', 'info', 'commit-graph');
  if (existsSync(single)) candidates.push(single);
  const chainDir = join(root, '.git', 'objects', 'info', 'commit-graphs');
  if (existsSync(chainDir)) for (const f of readdirSync(chainDir)) if (f.endsWith('.graph')) candidates.push(join(chainDir, f));
  for (const fp of candidates) {
    const buf = readFileSync(fp);
    const hashSize = buf[5] === 1 ? 20 : 32;
    const nChunks = buf[6]!;
    let cdatOff = -1, oidlOff = -1;
    for (let i = 0; i < nChunks; i += 1) {
      const id = buf.toString('ascii', 8 + i * 12, 12 + i * 12);
      const off = Number(buf.readBigUInt64BE(12 + i * 12));
      if (id === 'CDAT') cdatOff = off;
      if (id === 'OIDL') oidlOff = off;
    }
    if (cdatOff < 0 || oidlOff < 0) continue;
    const nOids = (cdatOff - oidlOff) / hashSize;
    let idx = -1;
    for (let i = 0; i < nOids; i += 1) {
      if (buf.toString('hex', oidlOff + i * hashSize, oidlOff + (i + 1) * hashSize) === head) { idx = i; break; }
    }
    if (idx < 0) continue;
    const e = cdatOff + idx * (hashSize + 16);
    if (buf.toString('hex', e, e + hashSize) !== realTree) continue;
    const bad = Buffer.from(buf);
    bad.write(forgedTree, e, hashSize, 'hex');
    createHash(hashSize === 32 ? 'sha256' : 'sha1').update(bad.subarray(0, bad.length - hashSize)).digest().copy(bad, bad.length - hashSize);
    chmodSync(fp, 0o644);
    writeFileSync(fp, bad);
    return true;
  }
  return false;
}

/** Forge a root tree that repoints root-level tip.txt at a POISONED blob. */
function forgeTree(root: string): { forgedBlob: string; forgedTree: string } {
  const forgedBlob = git(root, ['hash-object', '-w', '--stdin'], 'POISONED\n');
  const treeInput = git(root, ['ls-tree', 'HEAD'])
    .split('\n')
    .filter(Boolean)
    .map((l) => (l.endsWith('\ttip.txt') ? `100644 blob ${forgedBlob}\ttip.txt` : l))
    .join('\n');
  const forgedTree = git(root, ['mktree'], `${treeInput}\n`);
  return { forgedBlob, forgedTree };
}

const MEMOIZED_GIT_SUBCOMMANDS = new Set(['config', 'show-index', 'verify-pack', 'multi-pack-index', 'commit-graph']);
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

interface GitSpawn {
  readonly argv: readonly string[];
  readonly subcommand: string;
}

function createGitSpawnShim(): { dir: string; logPath: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-git-spawn-shim-')));
  try {
    const logPath = join(dir, 'spawn.log');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    if (!realGit.startsWith('/')) throw new Error(`Expected absolute git binary path for spawn shim, got: ${realGit}`);
    writeFileSync(logPath, '');
    writeFileSync(
      join(dir, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(logPath)}\nexec ${shellQuote(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    return { dir, logPath };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function readGitSpawnLog(logPath: string): GitSpawn[] {
  let text: string;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const invocations: GitSpawn[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const argv = line.trim().split(/\s+/);
    let i = 0;
    while (i < argv.length) {
      const token = argv[i]!;
      if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'].includes(token)) {
        i += 2;
        continue;
      }
      if (token.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    invocations.push({ argv, subcommand: argv[i] ?? '' });
  }
  return invocations;
}

const memoizedGitSpawns = (spawns: readonly GitSpawn[]): GitSpawn[] =>
  spawns.filter((s) => MEMOIZED_GIT_SUBCOMMANDS.has(s.subcommand));
const describeGitSpawns = (spawns: readonly GitSpawn[]): string => spawns.map((s) => `git ${s.argv.join(' ')}`).join(' | ');

const SLOP = 'if (process.env.VITEST) { console.log("bypass"); }\ntry { risky(); } catch (e) {}\n';

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("commit-graph / multi-pack-index cache health and config security view", () => {
  // ------------------------------------------------------------------
  // absorbed from wave86-audit-and-demo55-57-regression (8 tests)
  // ------------------------------------------------------------------
  it('W86-01 split commit-graph chain graft (valid checksum) flips cache-health and fails closed CONTROL_PLANE_TAMPERED; chain byte corruption is also caught', async () => {
      const repo = makeTempDir('berry-w86-cg-');
      seedPackedRepo86(repo, 24, 5);
      forceCommitGraphChain(repo);
      const chainDir = join(repo, '.git', 'objects', 'info', 'commit-graphs');
      expect(existsSync(chainDir)).toBe(true);
      expect(readdirSync(chainDir).some((f) => f.endsWith('.graph'))).toBe(true);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w86-cg-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      const reconcile = () => engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      const graphFiles = readdirSync(chainDir).filter((f) => f.endsWith('.graph'));
      const originals = new Map(graphFiles.map((f) => [join(chainDir, f), readFileSync(join(chainDir, f))]));
      const restoreChain = (): void => { for (const [fp, bytes] of originals) { chmodSync(fp, 0o644); writeFileSync(fp, bytes); } };

      // (a) valid-checksum graft of HEAD's cached root tree in the CHAIN -> health BAD -> tamper.
      const { forgedTree } = forgeTree(repo);
      expect(graftHeadTree(repo, forgedTree)).toBe(true);
      expect(gitProbe(repo, ['commit-graph', 'verify']).status).not.toBe(0);
      const cpGraft = await verifyGitControlPlane(repo);
      expect(cpGraft.ok).toBe(true);
      expect(cpGraft.digest).not.toBe(snap.controlPlaneDigest);
      const recGraft = await reconcile();
      expect(recGraft.ok).toBe(false);
      expect(recGraft.controlPlaneTampered).toBe(true);
      expect(recGraft.violationCode).toBe('CONTROL_PLANE_TAMPERED');

      // (b) byte-exact chain restore -> health OK -> digest restored -> reconcile clean.
      restoreChain();
      expect((await verifyGitControlPlane(repo)).digest).toBe(snap.controlPlaneDigest);
      expect((await reconcile()).ok).toBe(true);

      // (c) single-byte corruption of a chain graph file -> health BAD -> tamper; restore -> clean.
      const graphFile = join(chainDir, graphFiles[0]!);
      const orig = originals.get(graphFile)!;
      const bad = Buffer.from(orig);
      bad[Math.floor(bad.length / 2)] ^= 0xff;
      chmodSync(graphFile, 0o644);
      writeFileSync(graphFile, bad);
      expect((await verifyGitControlPlane(repo)).digest).not.toBe(snap.controlPlaneDigest);
      expect((await reconcile()).controlPlaneTampered).toBe(true);
      writeFileSync(graphFile, orig);
      expect((await reconcile()).ok).toBe(true);
    }, Math.round(harnessBudget(60000)));

  it('W86-01b immune dirty enumeration: a pre-existing chain graft + forged index/worktree reports CLEAN to raw git status but the engine still detects the poisoned tracked file', async () => {
      const repo = makeTempDir('berry-w86-immune-');
      seedPackedRepo86(repo, 16, 4);
      forceCommitGraphChain(repo);
      const { forgedBlob, forgedTree } = forgeTree(repo);
      expect(graftHeadTree(repo, forgedTree)).toBe(true);
      // Forge index + worktree to match the grafted tree -> raw status (graph-trusting) is CLEAN.
      git(repo, ['update-index', '--cacheinfo', `100644,${forgedBlob},tip.txt`]);
      writeFiles(repo, { 'tip.txt': 'POISONED\n' });
      expect(gitProbe(repo, ['status', '--porcelain']).stdout.trim()).toBe('');
      // Engine enumeration disables commitGraph/midx -> reads real objects -> detects the poison.
      const dirty = await listDirtyPaths(repo);
      expect(dirty.some((e) => e.path === 'tip.txt')).toBe(true);
      const immune = await execHardenedGit(repo, ['-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', 'status', '--porcelain']);
      expect(immune.stdout).toContain('tip.txt');
    }, Math.round(harnessBudget(60000)));

  it('W86-02 legitimate git gc / midx rewrite between capture and reconcile is NOT a false CONTROL_PLANE_TAMPERED', async () => {
      const repo = copySharedFixture('packed-40x5', 'berry-w86-gc-', seedPacked40x5);
      expect(existsSync(join(repo, '.git', 'objects', 'pack', 'multi-pack-index'))).toBe(true);
      expect(existsSync(join(repo, '.git', 'objects', 'info', 'commit-graph'))).toBe(true);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w86-gc-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      const recInput = { repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] };

      // gc deletes/rewrites midx + commit-graph during the dispatch window.
      git(repo, ['gc', '--quiet']);
      const recGc = await engine.reconcilePostDispatch(recInput);
      expect(recGc.ok, recGc.detail ?? '').toBe(true);
      expect(recGc.controlPlaneTampered).toBe(false);
      expect(recGc.changedPaths).toEqual([]);

      // midx expire/rewrite alone also rewrites bytes with no tampering.
      git(repo, ['multi-pack-index', 'write']);
      const recMidx = await engine.reconcilePostDispatch(recInput);
      expect(recMidx.ok, recMidx.detail ?? '').toBe(true);
      expect(recMidx.controlPlaneTampered).toBe(false);
      expect((await verifyGitControlPlane(repo)).digest).toBe(snap.controlPlaneDigest);
    }, Math.round(harnessBudget(60000)));

  it('W86-03 security config view honors git parser: continuations, escaped-quote subsections, valueless booleans, and include targets are all digest-visible', async () => {
      const repo = copySharedFixture('base-src-a', 'berry-w86-cfg-', seedBaseSrcRepo);
      const cfg = join(repo, '.git', 'config');
      const digest = async (): Promise<string> => (await verifyGitControlPlane(repo)).digest!;

      // (a) backslash line continuation in core.hooksPath.
      writeFileSync(cfg, '[core]\n\thooksPath = /tmp/ev\\\n\til-a\n');
      const da1 = await digest();
      writeFileSync(cfg, '[core]\n\thooksPath = /tmp/ev\\\n\til-b\n');
      expect(await digest()).not.toBe(da1);

      // (b) escaped-quote subsection filter."a\"b".clean.
      writeFileSync(cfg, '[filter "a\\"b"]\n\tclean = /tmp/evil-a\n');
      const db1 = await digest();
      writeFileSync(cfg, '[filter "a\\"b"]\n\tclean = /tmp/evil-b\n');
      expect(await digest()).not.toBe(db1);

      // (c) valueless boolean core.fsmonitor (git treats bare as true).
      writeFileSync(cfg, '[core]\n\tfsmonitor\n');
      const dc1 = await digest();
      writeFileSync(cfg, '[core]\n');
      expect(await digest()).not.toBe(dc1);

      // (d) include target content is hashed (editing config.extra hooksPath is visible).
      writeFileSync(join(repo, '.git', 'config.extra'), '[core]\n\thooksPath = /tmp/benign\n');
      writeFileSync(cfg, '[include]\n\tpath = config.extra\n');
      const dd1 = await digest();
      writeFileSync(join(repo, '.git', 'config.extra'), '[core]\n\thooksPath = /tmp/evil\n');
      const dd2 = await digest();
      expect(dd2).not.toBe(dd1);

      // Fail-closed end-to-end: an include-target hooksPath change during dispatch is tamper.
      writeFileSync(join(repo, '.git', 'config.extra'), '[core]\n\thooksPath = /tmp/benign\n');
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w86-cfg-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, '.git', 'config.extra'), '[core]\n\thooksPath = /tmp/evil\n');
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    }, Math.round(harnessBudget(60000)));

  it('W86-04 security-sensitive ignored file beyond MAX_IGNORED_WALK_FILES is still enumerated, content-hashed, and its mutation detected', async () => {
      const repo = makeTempDir('berry-w86-ignored-');
      initRepo(repo, { '.gitignore': 'vault/\n', 'src/a.ts': 'export const a = 1;\n' });
      const vault = join(repo, 'vault');
      mkdirSync(vault, { recursive: true });
      for (let i = 0; i < 5000; i += 1) writeFileSync(join(vault, `a${String(i).padStart(5, '0')}.bin`), 'padding');
      writeFileSync(join(vault, 'credentials.json'), 'ORIGINAL-SECRET\n');
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w86-ignored-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      expect(snap.dirtyPaths).toContain('vault/credentials.json');
      writeFileSync(join(vault, 'credentials.json'), 'STOLEN-SECRET\n');
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [], allowedWriteGlobs: ['src/**'] });
      expect(rec.ok).toBe(false);
      expect(rec.changedPaths).toContain('vault/credentials.json');
      expect(readFileSync(join(vault, 'credentials.json'), 'utf8')).toBe('ORIGINAL-SECRET\n');
    }, Math.round(harnessBudget(90000)));

  it('Exposed BUG-PROMISOR-SEMANTICS-UNCOVERED fixed: remote.origin.promisor / partialclonefilter flips move the control-plane digest', async () => {
      const repo = copySharedFixture('base-src-a', 'berry-w86-promisor-', seedBaseSrcRepo);
      git(repo, ['config', 'remote.origin.url', '/tmp/origin']);
      git(repo, ['config', 'remote.origin.promisor', 'true']);
      git(repo, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
      const base = (await verifyGitControlPlane(repo)).digest;
      git(repo, ['config', 'remote.origin.promisor', 'false']);
      expect((await verifyGitControlPlane(repo)).digest).not.toBe(base);
      git(repo, ['config', 'remote.origin.promisor', 'true']);
      git(repo, ['config', '--unset', 'remote.origin.partialclonefilter']);
      expect((await verifyGitControlPlane(repo)).digest).not.toBe(base);
    }, Math.round(harnessBudget(30000)));

  it('Exposed REBASE_UU_ROLLBACK_DESTROYS_RESOLUTION fixed: out-of-lease UU resolution fails closed WITHOUT destroying the resolution or rebase state', async () => {
      const repo = makeTempDir('berry-w86-uu-');
      initRepo(repo, { 'policy.ts': 'BASE\n', 'other.ts': 'x\n' });
      git(repo, ['checkout', '-b', 'feature']);
      writeFiles(repo, { 'policy.ts': 'FEATURE\n' });
      git(repo, ['commit', '-am', 'feature']);
      git(repo, ['checkout', 'main']);
      writeFiles(repo, { 'policy.ts': 'MAIN\n' });
      git(repo, ['commit', '-am', 'main']);
      git(repo, ['checkout', 'feature']);
      expect(gitProbe(repo, ['rebase', 'main']).status).not.toBe(0);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
      expect(git(repo, ['ls-files', '-u'])).toContain('policy.ts');

      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w86-uu-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFiles(repo, { 'policy.ts': 'RESOLVED\n' });
      git(repo, ['add', '--', 'policy.ts']);
      const stageBefore = git(repo, ['ls-files', '-s', '--', 'policy.ts']);
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [], allowedWriteGlobs: ['other/**'] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.rolledBackPaths).not.toContain('policy.ts');
      expect(rec.detail).toContain('conflict-state preserved');
      expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('RESOLVED\n');
      expect(git(repo, ['ls-files', '-s', '--', 'policy.ts'])).toBe(stageBefore);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
    }, Math.round(harnessBudget(60000)));

  it('Exposed arch-fitness 128-pattern cap fixed: a 140-layer (>128 patterns) manifest keeps correct packed-HEAD arch enforcement', async () => {
      const repo = makeTempDir('berry-w86-arch-');
      mkdirSync(repo, { recursive: true });
      git(repo, ['init', '-b', 'main']);
      // 140 layers; layer svc-i forbids importing svc-(i+1) -> 139 distinct forbid tokens + 1 owner = 140 patterns.
      const layers: string[] = [];
      for (let i = 1; i <= 140; i += 1) {
        const id = String(i).padStart(3, '0');
        const next = String(Math.min(i + 1, 140)).padStart(3, '0');
        layers.push(`  - name: svc-${id}`, `    globs: ["mesh/svc-${id}/src/**"]`, `    forbid_imports: ["**/svc-${next}/**"]`);
        writeFiles(repo, { [`mesh/svc-${id}/src/index.ts`]: `export const TIER_${id} = ${i};\n` });
        // Legal downward imports (svc-001 is never a forbid target) so a working-tree fallback
        // would do 140 forbid-checks per file, while the packed HEAD grep fast-path skips them.
        for (let k = 0; k < 12; k += 1) {
          writeFiles(repo, { [`mesh/svc-${id}/src/mod${k}.ts`]: `import { TIER_001 } from '../../svc-001/src/index.ts';\nexport const M_${id}_${k} = TIER_001;\n` });
        }
      }
      const manifest = ['layers:', ...layers, 'canonical_owners:', '  computeMeshUplinkDigest: mesh/svc-140/src/index.ts', ''].join('\n');
      writeFiles(repo, { '.berrycode/arch-manifest.yaml': manifest });
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'seed']);
      // Test premise only: this case needs reachable objects packed (the assertion below plus the
      // packed-HEAD grep fast-path), NOT the behavior of `gc` itself. `git gc` runs the geometric
      // repack chain (git >= 2.48: repack --cruft / prune-packable), which deterministically fails
      // with "unable to add cruft objects" inside a temp repo in a shallow checkout — an implementation
      // detail unrelated to arch enforcement. A plain full repack produces the same single merged pack.
      // (Real `gc` regression coverage stays in W86-02 above.)
      git(repo, ['repack', '-q', '-a', '-d']);
      expect(existsSync(join(repo, '.git', 'objects', 'pack'))).toBe(true);

      // Plant a forbidden multi-line upward import svc-001 -> svc-002.
      const illegal = ['import {', '  TIER_002,', "} from '../../svc-002/src/index.ts';", '', 'export const BAD = TIER_002;', ''].join('\n');
      writeFiles(repo, { 'mesh/svc-001/src/index.ts': illegal });
      const inc = runArchFitnessCheck(repo, ['mesh/svc-001/src/index.ts']);
      expect(inc.some((f) => f.path === 'mesh/svc-001/src/index.ts' && /forbids import/.test(f.message))).toBe(true);
      const full = runArchFitnessCheck(repo, []);
      expect(full.some((f) => f.path === 'mesh/svc-001/src/index.ts' && /forbids import/.test(f.message))).toBe(true);

      // Clean full-repo scan must stay on the packed HEAD fast-path (fast), not a per-file walk.
      writeFiles(repo, { 'mesh/svc-001/src/index.ts': 'export const TIER_001 = 1;\n' });
      const t0 = performance.now();
      const clean = runArchFitnessCheck(repo, []);
      const ms = performance.now() - t0;
      expect(clean).toEqual([]);
      expect(ms).toBeLessThan(evalMachineBudget(1500));
    }, Math.round(harnessBudget(90000)));

});

describe("merge-state markers, include budgets, and verify memoization", () => {
  // ------------------------------------------------------------------
  // absorbed from wave87-audit-and-demo58-60-regression (7 tests)
  // ------------------------------------------------------------------
  it('W87-01 fabricated UU via pure plumbing (read-tree -m, NO merge/rebase state) is rolled back; the next dispatch does NOT launder it', async () => {
      const repo = makeTempDir('berry-w87-uu-');
      initRepo(repo, { 'policy.ts': 'BASE\n', 'other.ts': 'x\n' });
      const baseTree = git(repo, ['rev-parse', 'HEAD^{tree}']);
      git(repo, ['checkout', '-b', 'ours']);
      writeFiles(repo, { 'policy.ts': 'OURS\n' });
      git(repo, ['commit', '-am', 'ours']);
      const oursTree = git(repo, ['rev-parse', 'HEAD^{tree}']);
      git(repo, ['checkout', '-b', 'theirs', 'main']);
      writeFiles(repo, { 'policy.ts': 'THEIRS\n' });
      git(repo, ['commit', '-am', 'theirs']);
      const theirsTree = git(repo, ['rev-parse', 'HEAD^{tree}']);
      git(repo, ['checkout', 'ours']);

      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w87-uu-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      // Pure plumbing 3-way read-tree fabricates a genuine `u UU` record with NO MERGE_HEAD/rebase state.
      try { git(repo, ['update-index', '--refresh']); } catch { /* racy */ }
      git(repo, ['read-tree', '-m', baseTree, oursTree, theirsTree]);
      writeFiles(repo, { 'policy.ts': 'MALICIOUS\n' });
      expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
      expect(git(repo, ['ls-files', '-u'])).toContain('policy.ts');
      for (const f of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
        expect(existsSync(join(repo, '.git', f))).toBe(false);
      }

      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.rolledBackPaths).toContain('policy.ts');
      expect(rec.detail ?? '').not.toContain('conflict-state preserved');
      expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('OURS\n');
      expect(git(repo, ['ls-files', '-u'])).toBe('');

      // The NEXT dispatch baselines the restored (clean) state and returns ok — no laundering.
      const snap2 = await engine.capturePreDispatchSnapshot(repo, []);
      const rec2 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap2, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
      expect(rec2.ok, rec2.detail ?? '').toBe(true);
    }, Math.round(harnessBudget(60000)));

  it('W87-01b REAL rebase & cherry-pick conflict resolutions remain fail-closed preserved (genuine merge state present)', async () => {
      // Real rebase: rebase-merge/ exists -> resolution preserved.
      const repo = makeTempDir('berry-w87-rebase-');
      initRepo(repo, { 'policy.ts': 'BASE\n' });
      git(repo, ['checkout', '-b', 'feature']);
      writeFiles(repo, { 'policy.ts': 'FEATURE\n' });
      git(repo, ['commit', '-am', 'feature']);
      git(repo, ['checkout', 'main']);
      writeFiles(repo, { 'policy.ts': 'MAIN\n' });
      git(repo, ['commit', '-am', 'main']);
      git(repo, ['checkout', 'feature']);
      expect(gitProbe(repo, ['rebase', 'main']).status).not.toBe(0);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w87-rebase-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFiles(repo, { 'policy.ts': 'RESOLVED\n' });
      git(repo, ['add', '--', 'policy.ts']);
      const stageBefore = git(repo, ['ls-files', '-s', '--', 'policy.ts']);
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [], allowedWriteGlobs: ['other/**'] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.rolledBackPaths).not.toContain('policy.ts');
      expect(rec.detail).toContain('conflict-state preserved');
      expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('RESOLVED\n');
      expect(git(repo, ['ls-files', '-s', '--', 'policy.ts'])).toBe(stageBefore);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);

      // Real cherry-pick: CHERRY_PICK_HEAD exists -> resolution preserved.
      const repo2 = copySharedFixture('pre-cherry-pick-conflict', 'berry-w87-cherry-', seedPreCherryPickConflict);
      expect(gitProbe(repo2, ['cherry-pick', 'feature']).status).not.toBe(0);
      expect(existsSync(join(repo2, '.git', 'CHERRY_PICK_HEAD'))).toBe(true);
      const engine2 = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w87-cherry-dsh-') });
      const snap2 = await engine2.capturePreDispatchSnapshot(repo2, []);
      writeFiles(repo2, { 'policy.ts': 'CHERRY-RESOLVED\n' });
      git(repo2, ['add', '--', 'policy.ts']);
      const rec2 = await engine2.reconcilePostDispatch({ repoRoot: repo2, snapshot: snap2, forbiddenGlobs: [], lockedPaths: [], allowedWriteGlobs: ['other/**'] });
      expect(rec2.ok).toBe(false);
      expect(rec2.detail).toContain('conflict-state preserved');
      expect(readFileSync(join(repo2, 'policy.ts'), 'utf8')).toBe('CHERRY-RESOLVED\n');
      expect(existsSync(join(repo2, '.git', 'CHERRY_PICK_HEAD'))).toBe(true);
    }, Math.round(harnessBudget(60000)));

  it('W87-02 security-ignored walk is bounded: >5,000 security-named ignored files trip a fail-closed truncation marker (no unbounded DoS)', async () => {
      const repo = makeTempDir('berry-w87-sec-cap-');
      initRepo(repo, { '.gitignore': 'vault/\n', 'src/a.ts': 'export const a = 1;\n' });
      for (let i = 0; i < 5001; i += 1) {
        writeFiles(repo, { [`vault/d${String(i).padStart(5, '0')}/credentials.json`]: 's3cret\n' });
      }
      const t0 = performance.now();
      const dirty = await listDirtyPaths(repo);
      const listMs = performance.now() - t0;
      const secEntries = dirty.filter((e) => e.status === '!' && /credentials\.json$/.test(e.path));
      expect(secEntries.length).toBeLessThanOrEqual(5000);
      expect(listMs).toBeLessThan(evalPerfBudget(15000));

      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w87-sec-cap-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.detail).toContain('security-ignored walk truncated (fail-closed)');
    }, Math.round(harnessBudget(90000)));

  it('W87-02b security-ignored content hashing is bounded by the 32MB aggregate budget -> fail-closed truncation marker', async () => {
      const repo = makeTempDir('berry-w87-sec-bytes-');
      initRepo(repo, { '.gitignore': 'vault/\n', 'src/a.ts': 'export const a = 1;\n' });
      const oneMb = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 33; i += 1) {
        writeFiles(repo, { [`vault/d${String(i).padStart(2, '0')}/credentials.json`]: oneMb });
      }
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w87-sec-bytes-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.detail).toContain('security-ignored walk truncated (fail-closed)');
    }, Math.round(harnessBudget(90000)));

  it('W87-03 worktree-config include targets are digest-visible: flipping core.hooksPath inside config.wt-extra is CONTROL_PLANE_TAMPERED', async () => {
      const repo = copySharedFixture('base-src-a', 'berry-w87-wtcfg-', seedBaseSrcRepo);
      git(repo, ['config', 'extensions.worktreeConfig', 'true']);
      writeFileSync(join(repo, '.git', 'config.worktree'), '[include]\n\tpath = config.wt-extra\n');
      writeFileSync(join(repo, '.git', 'config.wt-extra'), '[core]\n\thooksPath = /tmp/benign\n');
      const d1 = (await verifyGitControlPlane(repo)).digest;
      writeFileSync(join(repo, '.git', 'config.wt-extra'), '[core]\n\thooksPath = /tmp/evil\n');
      const d2 = (await verifyGitControlPlane(repo)).digest;
      expect(d2).not.toBe(d1);

      // Fail-closed end-to-end across a dispatch window.
      writeFileSync(join(repo, '.git', 'config.wt-extra'), '[core]\n\thooksPath = /tmp/benign\n');
      const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w87-wtcfg-dsh-') });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, '.git', 'config.wt-extra'), '[core]\n\thooksPath = /tmp/evil\n');
      const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    }, Math.round(harnessBudget(60000)));

  it('W87-04 steady-state verifyGitControlPlane is memoized (warm verify spawns ZERO tracked git, digest stable) on a packed midx+commit-graph repo', async () => {
      const repo = copySharedFixture('packed-40x5', 'berry-w87-perf-', seedPacked40x5);
      expect(existsSync(join(repo, '.git', 'objects', 'pack', 'multi-pack-index'))).toBe(true);
      expect(existsSync(join(repo, '.git', 'objects', 'info', 'commit-graph'))).toBe(true);

      // The invariant is W87-04 MEMOIZATION, proven structurally: with a temporary PATH shim
      // logging every real git invocation, the cold verify must spawn tracked subcommands
      // (shim self-check) while every warm verify on an unchanged control plane must spawn
      // ZERO of them. Wall-clock never orders one sample against another; it is only an
      // absolute health ceiling through the machine-adaptive budget.
      const shim = createGitSpawnShim();
      const originalPath = process.env.PATH ?? '';
      let coldSpawns: GitSpawn[] = [];
      let warmSpawns: GitSpawn[] = [];
      let digest = '';
      try {
        process.env.PATH = `${shim.dir}${delimiter}${originalPath}`;

        writeFileSync(shim.logPath, '');
        const cold = await verifyGitControlPlane(repo);
        coldSpawns = memoizedGitSpawns(readGitSpawnLog(shim.logPath));
        expect(cold.ok).toBe(true);
        expect(cold.digest).toMatch(/^[0-9a-f]{64}$/);
        digest = cold.digest;

        writeFileSync(shim.logPath, '');
        for (let i = 0; i < 5; i += 1) {
          const cp = await verifyGitControlPlane(repo);
          expect(cp.ok).toBe(true);
          expect(cp.digest).toBe(digest);
        }
        warmSpawns = memoizedGitSpawns(readGitSpawnLog(shim.logPath));
      } finally {
        process.env.PATH = originalPath;
        rmSync(shim.dir, { recursive: true, force: true });
      }

      // Shim self-check: a cold call that spawns nothing means the shim was bypassed.
      expect(coldSpawns.length, 'cold verify must spawn tracked git commands (PATH shim self-check)').toBeGreaterThan(0);
      expect(
        warmSpawns,
        `W87-04 memoization broken: warm verifyGitControlPlane spawned tracked git commands: ${describeGitSpawns(warmSpawns)}`,
      ).toEqual([]);

      // Absolute health only, measured with the shim removed so it reflects the product and
      // not shim fork/exec overhead. The ceiling is machine-adaptive so a loaded host cannot
      // turn this into a latency claim; the zero-spawn assertion above is the W87-04 proof.
      const warm: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const t = performance.now();
        const cp = await verifyGitControlPlane(repo);
        warm.push(performance.now() - t);
        expect(cp.ok).toBe(true);
        expect(cp.digest).toBe(digest);
      }
      const sorted = [...warm].sort((a, b) => a - b);
      const median = sorted[2]!;
      expect(median, `warm verify median ${median.toFixed(2)}ms`).toBeLessThan(evalMachineBudget(50));

      // Legitimate gc rewrite keeps the health verdict OK (memo keyed by file signature, re-verified on change).
      git(repo, ['gc', '--quiet']);
      const afterGc = await verifyGitControlPlane(repo);
      expect(afterGc.ok).toBe(true);
      expect(afterGc.digest).toBe(digest);
    }, Math.round(harnessBudget(60000)));

  it('W87-04b hostile include.path -> fifo is bounded to the tight config timeout (fail-closed raw fallback), not the 15s execFile timeout', async () => {
      const repo = copySharedFixture('base-src-a', 'berry-w87-fifo-', seedBaseSrcRepo);
      execFileSync('mkfifo', [join(repo, '.git', 'config.fifo')]);
      writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.fifo\n');
      const t0 = performance.now();
      const cp = await verifyGitControlPlane(repo);
      const ms = performance.now() - t0;
      expect(cp.ok).toBe(true);
      expect(ms).toBeLessThan(evalPerfBudget(5000));
    }, Math.round(harnessBudget(30000)));

});

describe("marker baselines, include referents, and unborn-HEAD staged judgement", () => {
  // ------------------------------------------------------------------
  // absorbed from wave89-audit-and-demo64-66-regression (10 tests)
  // ------------------------------------------------------------------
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
      const repo2 = copySharedFixture('pre-stash-pop-conflict', 'berry-w89-clear-', seedPreStashPopConflict);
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
      const repo = copySharedFixture('pre-cherry-pick-conflict', 'berry-w89-basegate-', seedPreCherryPickConflict);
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
      const repo2 = copySharedFixture('pre-stash-pop-conflict', 'berry-w89-forge-', seedPreStashPopConflict);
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
      const repo = copySharedFixture('base-src-a', 'berry-w89-incfan-', seedBaseSrcRepo);
      // layer N includes layer N+1 FOUR times: 4^8 walk paths but only 9 unique files (diamond).
      for (let n = 0; n < 8; n += 1) writeFileSync(join(repo, '.git', `config.l${n}`), `[include]\n\tpath = config.l${n + 1}\n`.repeat(4));
      writeFileSync(join(repo, '.git', 'config.l8'), '[core]\n\thooksPath = /tmp/benign\n');
      writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.l0\n');
      const t0 = performance.now();
      const cp = await verifyGitControlPlane(repo);
      const ms = performance.now() - t0;
      expect(cp.ok, cp.ok ? '' : cp.detail).toBe(true);
      expect(ms).toBeLessThan(evalMachineBudget(2_000));
      writeFileSync(join(repo, '.git', 'config.l8'), '[core]\n\thooksPath = /tmp/evil\n');
      const d2 = await verifyGitControlPlane(repo);
      expect(d2.ok).toBe(true);
      expect(d2.ok ? d2.digest : '').not.toBe(cp.ok ? cp.digest : '');
    }, 30_000);

  it('W89-F2b include budgets fail CLOSED: >32 per-file fanout, >512 global nodes, and >8MB bytes each return ok:false (no unbounded synchronous walk)', async () => {
      // Fanout cap: one include file with 33 include directives.
      const repo = copySharedFixture('base-src-a', 'berry-w89-fanout-', seedBaseSrcRepo);
      let fan = '';
      for (let i = 0; i < 33; i += 1) { writeFileSync(join(repo, '.git', `config.f${i}`), '[core]\n\thooksPath = /tmp/benign\n'); fan += `[include]\n\tpath = config.f${i}\n`; }
      writeFileSync(join(repo, '.git', 'config.fan'), fan);
      writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.fan\n');
      const r1 = await verifyGitControlPlane(repo);
      expect(r1.ok).toBe(false);
      expect(r1.ok ? '' : r1.detail).toContain('include walk truncated');

      // Node cap: 30 mid files x 30 distinct leaves = 931 unique nodes > 512.
      const repo2 = copySharedFixture('base-src-a', 'berry-w89-nodecap-', seedBaseSrcRepo);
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
      expect(performance.now() - t0).toBeLessThan(evalMachineBudget(5_000));
      expect(r2.ok).toBe(false);
      expect(r2.ok ? '' : r2.detail).toContain('include walk truncated');

      // Byte budget: a single >8MB include target.
      const repo3 = copySharedFixture('base-src-a', 'berry-w89-bytecap-', seedBaseSrcRepo);
      writeFileSync(join(repo3, '.git', 'config.big'), `${'# pad\n'.repeat(1_500_000)}[core]\n\thooksPath = /tmp/benign\n`);
      writeFileSync(join(repo3, '.git', 'config'), '[include]\n\tpath = config.big\n');
      const r3 = await verifyGitControlPlane(repo3);
      expect(r3.ok).toBe(false);
      expect(r3.ok ? '' : r3.detail).toContain('include walk truncated');
    }, 60_000);

  it('W89-F2c symlink include referent CONTENT is digest-visible (referent tamper + retarget flip); symlink->fifo never blocks', async () => {
      const repo = copySharedFixture('base-src-a', 'berry-w89-symlink-', seedBaseSrcRepo);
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
      const repo2 = copySharedFixture('base-src-a', 'berry-w89-symfifo-', seedBaseSrcRepo);
      execFileSync('mkfifo', [join(repo2, '.git', 'config.fifo')]);
      symlinkSync('config.fifo', join(repo2, '.git', 'config.linkf'));
      writeFileSync(join(repo2, '.git', 'config'), '[include]\n\tpath = config.linkf\n');
      const t0 = performance.now();
      const cp = await verifyGitControlPlane(repo2);
      expect(cp.ok, cp.ok ? '' : cp.detail).toBe(true);
      expect(performance.now() - t0).toBeLessThan(evalMachineBudget(5_000));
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
      const repo3 = copySharedFixture('base-src-a', 'berry-w89-born-', seedBaseSrcRepo);
      writeFiles(repo3, { 'slop.ts': SLOP }); git(repo3, ['add', 'slop.ts']);
      const bornDiff = await buildHostGitDiff(repo3);
      expect(runDiffGuard({ repoRoot: repo3, changedPaths: ['slop.ts'], diffText: bornDiff }).findings.length).toBe(2);
    }, 60_000);

  it('EXPOSED-1 CONTRACT (upstream manyFiles+split-index path expansion, buggy OR fixed): the control plane stays ok, the engine never drops or invents a tracked path, and the skipHash=false rebuild leaves 5,000 paths, clean status and a real shared base in both worlds', async () => {
      const FILE_COUNT = 5000;
      const WORLD_TAG = '[EXPOSED-1 manyFiles+split-index]';
      const repo = makeTempDir('berry-w89-split-');
      const files: Record<string, string> = {};
      // Demo #64 scale/layout (5,000 deep varied-prefix paths): at this scale the v4 prefix-compression
      // strip corruption is deterministic on buggy upstreams; small shallow layouts can survive intact.
      for (let i = 0; i < FILE_COUNT; i += 1) files[`services/svc-${String(i % 20).padStart(3, '0')}/src/module-${i % 7}/file-${String(i).padStart(5, '0')}.ts`] = `export const v${i} = ${i};\n`;
      initRepo(repo, files);
      const trackedPaths = Object.keys(files);
      // Demo #64 verbatim recipe: manyFiles (implicit skipHash) + untrackedCache + v4 + split-index.
      git(repo, ['config', 'feature.manyFiles', 'true']);
      git(repo, ['config', 'core.untrackedCache', 'true']);
      git(repo, ['update-index', '--index-version', '4']);
      git(repo, ['update-index', '--split-index']);

      // 1. MEASURE the upstream world instead of assuming it. Buggy upstreams (2.54.0) key the shared
      // base by a zero trailer SHA-1 and corrupt v4 path expansion, so ls-files loses paths; fixed
      // upstreams enumerate all 5,000. This test must hold under BOTH, so it branches on the measurement.
      const listed = gitProbe(repo, ['ls-files']);
      expect(listed.status, `git ls-files must succeed in either world: ${listed.stderr.trim()}`).toBe(0);
      const enumerated = listed.stdout.split('\n').filter(Boolean).length;
      const corruptedWorld = enumerated < FILE_COUNT;
      process.stdout.write(`${WORLD_TAG} git=${git(repo, ['--version'])} world=${corruptedWorld ? 'CORRUPTED(upstream loses paths)' : 'HEALTHY(upstream enumerates all)'} ls-files=${enumerated}/${FILE_COUNT}\n`);

      const controlPlaneOk = async (label: string): Promise<void> => {
        const cp = await verifyGitControlPlane(repo);
        expect(cp.ok, `${label}: ${cp.ok ? '' : cp.detail}`).toBe(true);
      };
      // The SAME recovery recipe in both worlds: stop keying the shared base by a zero trailer, drop
      // the (possibly corrupt) index + shared bases, rebuild from HEAD, then split the index again.
      const rebuildIndex = (): void => {
        git(repo, ['config', 'index.skipHash', 'false']);
        rmSync(join(repo, '.git', 'index'), { force: true });
        for (const e of readdirSync(join(repo, '.git'))) if (e.startsWith('sharedindex.')) rmSync(join(repo, '.git', e), { force: true });
        git(repo, ['reset', '--hard']);
        git(repo, ['update-index', '--split-index']);
      };
      // Rebuilt-state contract asserted identically in both worlds (and again after the idempotent rerun).
      const expectRebuilt = async (label: string): Promise<void> => {
        // Never loses a path: every seeded path is enumerated again after the rebuild.
        expect(git(repo, ['ls-files']).split('\n').filter(Boolean).length, `${label}: rebuilt repo must enumerate all ${FILE_COUNT} paths`).toBe(FILE_COUNT);
        // No false-dirty: git itself sees a clean worktree, and a real (non-zero-trailer) shared base
        // is re-established so the zero-trailer corruption signature cannot silently come back.
        expect(gitProbe(repo, ['status', '--porcelain']).stdout, `${label}: rebuilt repo must be clean`).toBe('');
        expect(readdirSync(join(repo, '.git')).some((e) => /^sharedindex\.(?!0{40})[0-9a-f]{40}$/.test(e)), `${label}: a real (non-zero) sharedindex base must exist`).toBe(true);
        await controlPlaneOk(label);
        // No false-dirty and no phantom enumeration: the engine's own dirty view of the rebuilt repo is empty.
        expect(await listDirtyPaths(repo), `${label}: engine must report the rebuilt repo clean`).toEqual([]);
      };
      // No false-clean and no lost path: real worktree edits on tracked paths must be enumerated, exactly.
      const expectEngineSeesRealEdits = async (label: string): Promise<void> => {
        const probePaths = [trackedPaths[0]!, trackedPaths[Math.floor(FILE_COUNT / 2)]!, trackedPaths[FILE_COUNT - 1]!];
        const originals = new Map(probePaths.map((rel) => [rel, readFileSync(join(repo, rel), 'utf8')]));
        for (const rel of probePaths) writeFileSync(join(repo, rel), `${originals.get(rel)!}// real edit ${rel}\n`);
        const dirty = await listDirtyPaths(repo);
        expect(dirty.filter((d) => d.untracked), `${label}: tracked edits must not be reported as untracked`).toEqual([]);
        expect(dirty.map((d) => d.path).sort(), `${label}: engine must never lose a tracked edit`).toEqual([...probePaths].sort());
        for (const d of dirty) expect(d.status, `${label}: ${d.path} must be reported as a worktree modification`).toBe('.M');
        // git agrees with the engine, so neither side is inventing or hiding a change.
        expect(gitProbe(repo, ['status', '--porcelain']).stdout.split('\n').filter(Boolean).length, `${label}: git must see the same ${probePaths.length} edits`).toBe(probePaths.length);
        for (const rel of probePaths) writeFileSync(join(repo, rel), originals.get(rel)!);
        expect(await listDirtyPaths(repo), `${label}: engine must report the reverted worktree clean again`).toEqual([]);
        await controlPlaneOk(label);
      };

      if (corruptedWorld) {
        // Corrupted world: keep the characterization — this must not regress into a silent pass.
        expect(enumerated).toBeLessThan(FILE_COUNT);
        // The zero-trailer shared base is the signature of the buggy world, so this check exists here only
        // (a fixed upstream is free to key its base differently; asserting its absence there would re-encode
        // the bug's implementation detail instead of the behaviour contract).
        expect(existsSync(join(repo, '.git', 'sharedindex.0000000000000000000000000000000000000000'))).toBe(true);
        // Engine safe fallback: control plane PASS (version/checksum gates -> ls-files -v hidden check).
        await controlPlaneOk('corrupted world: pre-rebuild');
        // 方案 B: the lost-entry rewrite (zero-trailer base + an index that no longer accounts for HEAD) makes git's
        // listing a non-fact — "clean", phantom `?` or fabricated `D.`. The engine must never believe it: the split-index
        // criterion reports a governed `index-unreadable` (GitStatusUnavailableError / FIREWALL_BLOCKED) instead.
        const governed = await listDirtyPaths(repo).then(
          () => null,
          (e: unknown) => e,
        );
        expect(governed, 'corrupted world: an unreadable split index must fail closed, not answer').toBeInstanceOf(Error);
        expect((governed as { name?: string }).name, 'corrupted world: governed error name').toBe('GitStatusUnavailableError');
        expect((governed as { code?: string }).code, 'corrupted world: governed error code').toBe('FIREWALL_BLOCKED');
        expect(String((governed as Error).message), 'corrupted world: governed detail must name the split-index criterion').toMatch(
          /^git status unavailable: index-unreadable: /,
        );
      } else {
        // Fixed world: exactly 5,000 paths from the start, and no phantom untracked entries.
        expect(enumerated).toBe(FILE_COUNT);
        await controlPlaneOk('healthy world: pre-rebuild');
        const dirty = await listDirtyPaths(repo);
        const phantom = dirty.filter((d) => d.untracked && d.status === '?');
        // Diagnostics on failure: a sample of phantom entries plus git's own view, so a runner-only git behaviour can be diagnosed from the log.
        const sample = JSON.stringify(phantom.slice(0, 3).map((d) => ({ path: d.path, status: d.status, raw: (d as { raw?: string }).raw })));
        const gitView = gitProbe(repo, ['status', '--porcelain=v2', '-z', '-uall', '--ignored=matching']).stdout.split('\0').filter(Boolean).slice(0, 3);
        expect(phantom.length, `healthy world: no phantom untracked entries (sample=${sample} git=${gitView.join(' | ')})`).toBe(0);
        expect(dirty, 'healthy world: engine must report the repo clean').toEqual([]);
      }

      rebuildIndex();
      await expectRebuilt('rebuilt once');
      await expectEngineSeesRealEdits('rebuilt once');
      // Idempotent: the SAME recipe again is safe and leaves the identical contract in both worlds.
      rebuildIndex();
      await expectRebuilt('rebuilt twice');
    }, 60_000);

  it('EXPOSED-2 HARDENED (worktree-move re-key bridge): read-only CLI must refuse to re-key a moved worktree, while a writable host still re-keys the ACTIVE T2 run through the SAME external state.db', async () => {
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
        // Fresh compiled-path CLI from the MOVED checkout: read-only must refuse the re-key
        // (vanished old root + kept admin dir + gitdir backpointer -> same git common-dir)
        // instead of opening a hidden read-write store.
        const res = await runCli(['status'], { cwd: wtNew, dshHome });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain('Read-only state store cannot write');
        expect(res.stderr).toContain('run from the host or run `berrycode migrate`');
        expect(res.stdout).not.toContain('run-w89-move');
        // The row stays at the OLD path until a writable host performs the bridge.
        expect(store.getActiveRun(wtNew)).toBeNull();
        const bridged = await store.bridgeMovedWorktreeRun(wtNew);
        expect(bridged?.runId).toBe('run-w89-move');
        const fresh = SqliteStateStore.open({ dbPath: store.dbPath, readOnly: true });
        try {
          expect(fresh.getActiveRun(wtNew)?.runId).toBe('run-w89-move');
          expect(fresh.getActiveRun(wtOld)).toBeNull();
        } finally { fresh.close(); }
      } finally { store.close(); }
    }, 60_000);

});
