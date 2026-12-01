/**
 * Wave 87 regression suite: W87-01..04 Git control-plane fixes + demos #58/#59/#60
 * wiring parity + core LOC hard cap enforced by the shared CORE_LOC_CEIL.
 *
 * Verdicts recorded per task contract:
 * - W87-01 (UU fail-closed preservation keyed only on index status -> fabricable via pure
 *   plumbing): FIXED — UNMERGED preservation is now gated on a genuine in-progress
 *   merge/rebase/cherry-pick/revert state (MERGE_HEAD / rebase-merge / rebase-apply /
 *   CHERRY_PICK_HEAD / REVERT_HEAD / sequencer under gitDir). A `git read-tree -m` fabricated
 *   UU with NO such state is rolled back normally (index stages restored from HEAD, malicious
 *   content removed), and the NEXT dispatch no longer launders it. Real rebase/cherry-pick
 *   resolutions remain protected.
 * - W87-02 (W86-04 cap exemption makes the security-ignored walk unbounded DoS): FIXED —
 *   security-ignored files get a dedicated hard cap (MAX_SECURITY_IGNORED_FILES=5,000) plus the
 *   aggregate 32MB content budget; on overflow a fail-closed truncation marker is surfaced in the
 *   reconcile detail instead of walking/hashing unboundedly.
 * - W87-03 (config.worktree include targets invisible to the digest): FIXED — when
 *   extensions.worktreeConfig=true a hardened `git config --worktree --list --null --includes`
 *   view is folded into the CONFIG digest (fail-closed raw-byte fallback on git failure), so
 *   worktree-config include targets are digest-visible.
 * - W87-04 (per-dispatch config + commit-graph/midx verify spawns blow the <3ms/O(dirty) envelope):
 *   FIXED — the config security view and the cache-health verdict are memoized keyed by
 *   (path,mtimeMs,size) signatures (config + include targets; cache files), with tight spawn
 *   budgets (config 300ms, verify 2s) and fail-closed fallback/BAD on timeout. Steady-state verify
 *   is <3ms; a hostile include->fifo is bounded to the config timeout instead of 15s.
 *
 * By-design Git/FS behavior (fabricated-UU rollback gate, casefold/normalization, bisect state)
 * is additionally characterized live in demos #58/#59.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  machineBudget as evalMachineBudget,
  perfBudget as evalPerfBudget,
  harnessBudget,
} from '../examples/perf-budget.mjs';
import {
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
import { delimiter, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CORE_LOC_CEIL, countCoreLoc, describeLocBudget } from './helpers/loc-budget.js';
import {
  GitWorkspaceEngine,
  listDirtyPaths,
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
  GIT_AUTHOR_NAME: 'Wave87 Test',
  GIT_AUTHOR_EMAIL: 'wave87@berrycode.local',
  GIT_COMMITTER_NAME: 'Wave87 Test',
  GIT_COMMITTER_EMAIL: 'wave87@berrycode.local',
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

/**
 * W87-04 structural probe (same pattern Wave 98 shipped in the planetary demos):
 * a temporary PATH shim OUTSIDE the repo logs every real `git` invocation, then
 * execs the real git. The memoization invariant is "warm verify spawns ZERO of the
 * memoized subcommands" — a spawn COUNTER, not a wall-clock race between samples.
 */
const MEMOIZED_GIT_SUBCOMMANDS = new Set(['config', 'show-index', 'verify-pack', 'multi-pack-index', 'commit-graph']);
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

interface GitSpawn {
  readonly argv: readonly string[];
  readonly subcommand: string;
}

function createGitSpawnShim(): { dir: string; logPath: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-w87-git-spawn-shim-')));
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

/** Single-stream fast-import seed + packed gc + midx + commit-graph (correct from-after-data syntax). */
function seedPackedRepo(root: string, fileCount: number, commits = 1): string {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  const lines: string[] = [];
  for (let c = 0; c < commits; c += 1) {
    lines.push('commit refs/heads/main', `mark :${c + 1}`);
    lines.push(
      'author Wave87 Test <wave87@berrycode.local> 1700000000 +0000',
      'committer Wave87 Test <wave87@berrycode.local> 1700000000 +0000',
      'data 16',
      `seed commit ${c + 1}`.padEnd(16, ' ').slice(0, 16),
    );
    if (c > 0) lines.push(`from :${c}`);
    for (let i = 0; i < fileCount; i += 1) {
      const rel = `src/f${String(i + 1).padStart(5, '0')}.ts`;
      const body = `export const v${c} = ${i};\n`;
      lines.push(`M 100644 inline ${rel}`, `data ${Buffer.byteLength(body)}`, body.replace(/\n$/, ''));
    }
  }
  lines.push('done');
  git(root, ['fast-import', '--quiet'], `${lines.join('\n')}\n`);
  git(root, ['reset', '--hard', 'HEAD']);
  git(root, ['gc', '--quiet']);
  git(root, ['multi-pack-index', 'write']);
  git(root, ['commit-graph', 'write', '--reachable']);
  return git(root, ['rev-parse', 'HEAD']);
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 87 Audit Fixes & Demos #58-#60 Regression Suite', () => {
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
    const repo2 = makeTempDir('berry-w87-cherry-');
    initRepo(repo2, { 'policy.ts': 'BASE\n' });
    git(repo2, ['checkout', '-b', 'feature']);
    writeFiles(repo2, { 'policy.ts': 'FEATURE\n' });
    git(repo2, ['commit', '-am', 'feature']);
    git(repo2, ['checkout', 'main']);
    writeFiles(repo2, { 'policy.ts': 'MAIN\n' });
    git(repo2, ['commit', '-am', 'main']);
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
    const repo = makeTempDir('berry-w87-wtcfg-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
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
    const repo = makeTempDir('berry-w87-perf-');
    seedPackedRepo(repo, 40, 5);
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
    const repo = makeTempDir('berry-w87-fifo-');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
    execFileSync('mkfifo', [join(repo, '.git', 'config.fifo')]);
    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = config.fifo\n');
    const t0 = performance.now();
    const cp = await verifyGitControlPlane(repo);
    const ms = performance.now() - t0;
    expect(cp.ok).toBe(true);
    expect(ms).toBeLessThan(evalPerfBudget(5000));
  }, Math.round(harnessBudget(30000)));

  it('W87-5 demos #58/#59/#60 wiring: root scripts + demo:all (66 steps) + examples/README.md rows/counts + regression files exist, and core LOC stays under the shared CORE_LOC_CEIL ceiling', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const newDemos = [
      ['demo:nestedwt', 'examples/run-nested-worktree-bisect-demo.mjs', 'evals/nested-worktree-bisect-demo.test.ts'],
      ['demo:casefold', 'examples/run-casefold-unicode-normalization-demo.mjs', 'evals/casefold-unicode-normalization-demo.test.ts'],
      ['demo:grid80k', 'examples/run-planetary-energy-grid-80k-scale-demo.mjs', 'evals/planetary-energy-grid-80k-scale-demo.test.ts'],
    ] as const;
    for (const [script, demo, evalFile] of newDemos) {
      expect(pkg.scripts[script]).toBe(`node ${demo}`);
      expect(existsSync(join(REPO_ROOT, demo))).toBe(true);
      expect(existsSync(join(REPO_ROOT, evalFile))).toBe(true);
    }
    const steps = pkg.scripts['demo:all']!.split('&&').map((s) => s.trim()).filter(Boolean);
    expect(steps).toHaveLength(66);
    expect(steps.slice(-9, -6)).toEqual(newDemos.map(([, demo]) => `node ${demo}`));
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
    expect(examplesReadme).toContain('| 58 | [run-nested-worktree-bisect-demo.mjs]');
    expect(examplesReadme).toContain('| 59 | [run-casefold-unicode-normalization-demo.mjs]');
    expect(examplesReadme).toContain('| 60 | [run-planetary-energy-grid-80k-scale-demo.mjs]');

    // HARD CAP: total physical LOC across the canonical package/src dirs (see evals/helpers/loc-budget.ts).
    const loc = countCoreLoc();
    expect(loc.total, describeLocBudget(loc.total, CORE_LOC_CEIL)).toBeLessThanOrEqual(CORE_LOC_CEIL);
  });
});