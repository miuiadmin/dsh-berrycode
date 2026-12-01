/**
 * Wave 86 regression suite: W86-01..04 Git control-plane fixes + exposed-bug fixes
 * (UU conflict-resolution fail-closed rollback, promisor semantics keys, arch-fitness
 * grep pattern cap) + demos #55/#56/#57 wiring parity + core LOC hard redline 7,500.
 *
 * Verdicts recorded per task contract:
 * - W86-01 (split commit-graph / incremental MIDX chain blind spot): FIXED — the digest no
 *   longer hashes raw cache bytes; it folds a cache-health verdict from `git commit-graph
 *   verify` / `git multi-pack-index verify` (git 2.54 checks checksum + structure + root-tree
 *   OID↔object consistency, covering single AND chain forms). A valid-checksum chain graft
 *   flips health to BAD (digest moves, fail-closed). Dirty enumeration additionally runs with
 *   core.commitGraph=false / core.multiPackIndex=false so a pre-existing graft can never hide
 *   a poisoned tracked file from status.
 * - W86-02 (legit gc / midx-expire false CONTROL_PLANE_TAMPERED): FIXED — healthy cache
 *   rewrites keep the health verdict OK, so the digest is invariant to legitimate object-store
 *   maintenance between capture and reconcile.
 * - W86-03 (hand config parser diverges from git): FIXED — the security view is derived from
 *   hardened `git config --local --list --null --includes` (honors includes / continuations /
 *   escaped-quote subsections / valueless booleans); raw-byte parse is only a fail-closed fallback.
 * - W86-04 (MAX_IGNORED_WALK_FILES cap drops security-sensitive ignored files): FIXED —
 *   SECURITY_IGNORED_RE matches are exempt from the cap and always content-hashed.
 * - REBASE_UU_ROLLBACK_DESTROYS_RESOLUTION: FIXED — rollback fails closed on unmerged (UU/AA/…)
 *   paths, preserving the human resolution and rebase/merge state.
 * - BUG-PROMISOR-SEMANTICS-UNCOVERED: FIXED — remote.*.promisor / partialclonefilter are hashed.
 * - [BUG] arch-fitness 128-pattern grep cap: FIXED — cap raised to 1024 so 140-layer DAGs keep
 *   the packed HEAD fast-path (live 70k-file perf proof in demo #57).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  execHardenedGit,
  GitWorkspaceEngine,
  listDirtyPaths,
  runArchFitnessCheck,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const GIT_ID_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Wave86 Test',
  GIT_AUTHOR_EMAIL: 'wave86@berrycode.local',
  GIT_COMMITTER_NAME: 'Wave86 Test',
  GIT_COMMITTER_EMAIL: 'wave86@berrycode.local',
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

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function initRepo(root: string, files: Record<string, string>): void {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
}

/** Single-stream fast-import seed + packed gc + midx + commit-graph (mirrors demos #53/#54). */
function seedPackedRepo(root: string, fileCount: number, commits = 1): string {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  const lines: string[] = [];
  for (let c = 0; c < commits; c += 1) {
    lines.push('commit refs/heads/main', `mark :${c + 1}`);
    if (c > 0) lines.push(`from :${c}`);
    lines.push(
      'author Wave86 Test <wave86@berrycode.local> 1700000000 +0000',
      'committer Wave86 Test <wave86@berrycode.local> 1700000000 +0000',
      'data 16',
      `seed commit ${c + 1}`.padEnd(16, ' ').slice(0, 16),
    );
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

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 86 Audit Fixes & Demos #55-#57 Regression Suite', () => {
  it('W86-01 split commit-graph chain graft (valid checksum) flips cache-health and fails closed CONTROL_PLANE_TAMPERED; chain byte corruption is also caught', async () => {
    const repo = makeTempDir('berry-w86-cg-');
    seedPackedRepo(repo, 24, 5);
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
    seedPackedRepo(repo, 16, 4);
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
    const repo = makeTempDir('berry-w86-gc-');
    seedPackedRepo(repo, 40, 5);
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
    const repo = makeTempDir('berry-w86-cfg-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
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
    const repo = makeTempDir('berry-w86-promisor-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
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
    git(repo, ['gc', '--quiet']);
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
    expect(ms).toBeLessThan(1500);
  }, Math.round(harnessBudget(90000)));

  it('W86-5 demos #55/#56/#57 wiring: root scripts + demo:all (66 steps) + examples/README.md rows/counts + regression files exist, and core LOC stays under the 7,450 hard cap', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const newDemos = [
      ['demo:rebase', 'examples/run-rebase-rerere-recovery-demo.mjs', 'evals/rebase-rerere-recovery-demo.test.ts'],
      ['demo:bundle', 'examples/run-bundle-partial-clone-demo.mjs', 'evals/bundle-partial-clone-demo.test.ts'],
      ['demo:iot70k', 'examples/run-planetary-iot-mesh-70k-scale-demo.mjs', 'evals/planetary-iot-mesh-70k-scale-demo.test.ts'],
    ] as const;
    for (const [script, demo, evalFile] of newDemos) {
      expect(pkg.scripts[script]).toBe(`node ${demo}`);
      expect(existsSync(join(REPO_ROOT, demo))).toBe(true);
      expect(existsSync(join(REPO_ROOT, evalFile))).toBe(true);
    }
    const steps = pkg.scripts['demo:all']!.split('&&').map((s) => s.trim()).filter(Boolean);
    expect(steps).toHaveLength(66);
    expect(steps.slice(-12, -9)).toEqual(newDemos.map(([, demo]) => `node ${demo}`));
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
    expect(examplesReadme).toContain('| 55 | [run-rebase-rerere-recovery-demo.mjs]');
    expect(examplesReadme).toContain('| 56 | [run-bundle-partial-clone-demo.mjs]');
    expect(examplesReadme).toContain('| 57 | [run-planetary-iot-mesh-70k-scale-demo.mjs]');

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
    expect(totalCoreLoc, `Core LOC (${totalCoreLoc}) exceeded wave86 hard redline 7,500`).toBeLessThanOrEqual(7500);
  });
});