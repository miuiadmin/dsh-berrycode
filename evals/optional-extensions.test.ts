import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as cockpitPlugin from '../extensions/dsh-berrycode-cockpit/src/index.js';
import * as mutatorPlugin from '../extensions/dsh-berrycode-mutator/src/index.js';
import * as parallelPlugin from '../extensions/dsh-berrycode-parallel/src/index.js';
import type { BerrycodeService } from '../packages/core/src/ports.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../packages/dsh-host/src/service.js';
import { SqliteStateStore } from '../packages/engines/src/sqlite-store.js';

const tempDirs: string[] = [];
const activeStates: BerrycodeRuntimeState[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Run `fn` with this process's temp root pointed at a private directory.
 *
 * The mutator creates its sandbox via `mkdtempSync(join(tmpdir(), 'berry-mutator-'))`,
 * i.e. it follows `TMPDIR`/`TMP`/`TEMP` at call time. Scanning that private root
 * instead of the shared global `os.tmpdir()` keeps the leak assertion exact while
 * making it immune to another fork's fixtures (e.g. `large-scale-bugfixes-regression`
 * creates `berry-mutator-env-*` in the global temp dir). Same pattern as
 * `extensions-security-and-stress`, `extensions-pack-and-load` and
 * `full-stack-extensions-integration`.
 */
async function withIsolatedTmpDir<T>(fn: (isoTmp: string) => Promise<T>): Promise<T> {
  const isoTmp = makeTempDir('berry-ext-optional-isotmp-');
  const prevTmpdir = process.env.TMPDIR;
  const prevTmp = process.env.TMP;
  const prevTemp = process.env.TEMP;
  process.env.TMPDIR = isoTmp;
  process.env.TMP = isoTmp;
  process.env.TEMP = isoTmp;
  try {
    return await fn(isoTmp);
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
    if (prevTmp === undefined) delete process.env.TMP;
    else process.env.TMP = prevTmp;
    if (prevTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = prevTemp;
  }
}

function createHostHarness(workspaceRoot: string) {
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  activeStates.push(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(workspaceRoot, store);
  state.latchSessionRun('sess-ext', 'run-ext', workspaceRoot, 3);

  store.createRun({
    runId: 'run-ext',
    workspaceRoot,
    ownerSessionId: 'sess-ext',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 3,
    state: 'EXECUTING',
    originalObjective: 'Validate optional extensions',
    baseCommitSha: '0000000000000000000000000000000000000000',
  });
  store.updateRunFields('run-ext', { activeUnitId: 'U-2' });
  store.upsertRequirements('run-ext', [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Guard boundary verified', revisionIntroduced: 1 },
    { reqId: 'REQ-2', kind: 'EDGE', status: 'active', statement: 'Slot integration verified', revisionIntroduced: 1 },
  ]);
  store.upsertUnits('run-ext', [
    {
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'Unit 1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'],
      retryRung: 0, status: 'done', commitSha: '1111111',
    },
    {
      unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false,
      title: 'Unit 2', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/**'],
      retryRung: 0, status: 'in_progress', commitSha: null,
    },
  ]);
  store.upsertOracles('run-ext', [
    {
      oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', 'check.mjs'],
      proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    },
    {
      oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'integration', argv: ['node', 'check.mjs'],
      proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
    },
  ]);

  const service = new BerrycodeServiceImpl(state);
  const ctx = {
    berrycode: service,
    get: <T = unknown>(svc: string): T | undefined => (svc === 'berrycode' ? (service as unknown as T) : undefined),
  };
  return { state, store, service, ctx };
}

function initGitRepo(repoRoot: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.name', 'berry-test']);
  git(['config', 'user.email', 'berry-test@local']);
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  writeFileSync(join(repoRoot, 'src/feature.txt'), 'v1\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

afterEach(() => {
  while (activeStates.length > 0) activeStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('official optional extensions (outside 7,200 LOC core budget)', () => {
  it('dsh-berrycode-mutator catches surviving mutants, passes killed mutants, and never mutates live files', async () => {
    expect(mutatorPlugin.name).toBe('dsh-berrycode-mutator');
    expect(mutatorPlugin.inject).toEqual(['berrycode']);

    const repoRoot = makeTempDir('berry-ext-mutator-');
    const guardCode = 'export function isAdult(age) {\n  return age >= 18;\n}\n';
    writeFileSync(join(repoRoot, 'guard.mjs'), guardCode, 'utf8');

    const { service, ctx } = createHostHarness(repoRoot);
    const dispose = mutatorPlugin.apply(ctx, { targetPaths: ['guard.mjs'] });

    const verifiers = service.getVerifiers();
    expect(verifiers).toHaveLength(1);
    const verifier = verifiers[0]!;
    expect(verifier.id).toBe('dsh-berrycode-mutator');

    const baseInput = {
      repoRoot,
      oracleId: 'O-MUT-1',
      kind: 'unit' as const,
      argv: [process.execPath, 'check.mjs'],
      timeoutTier: 'fast_30s' as const,
      lockedClosureHashes: {},
      candidateTreeDigest: 'digest-1',
    };

    // Weak test does not pin the >= 18 boundary -> mutant (>= -> >) survives!
    writeFileSync(
      join(repoRoot, 'check.mjs'),
      "import { isAdult } from './guard.mjs'; if (!isAdult(25)) process.exit(1);\n",
      'utf8',
    );
    const survived = await verifier.verify(baseInput);
    expect(survived.ok).toBe(false);
    expect(survived.failedCount).toBe(1);
    expect(survived.passedCount).toBe(0);
    expect(survived.errorCode).toBe('ORACLE_FAILED');
    expect(survived.failureCategory).toBe('DETERMINISTIC_CODE_DEFECT');
    expect(survived.summary).toContain('guard.mjs:2(>= -> >)');
    expect(readFileSync(join(repoRoot, 'guard.mjs'), 'utf8')).toBe(guardCode);

    // Strong test pins exact boundary 18 -> mutant is killed!
    writeFileSync(
      join(repoRoot, 'check.mjs'),
      "import { isAdult } from './guard.mjs'; if (!isAdult(18) || isAdult(17)) process.exit(1);\n",
      'utf8',
    );
    const killed = await verifier.verify(baseInput);
    expect(killed.ok).toBe(true);
    expect(killed.exitCode).toBe(0);
    expect(killed.passedCount).toBe(1);
    expect(killed.failedCount).toBe(0);
    expect(readFileSync(join(repoRoot, 'guard.mjs'), 'utf8')).toBe(guardCode);

    dispose();
    dispose();
    expect(service.getVerifiers()).toEqual([]);
  });

  it('dsh-berrycode-cockpit serves read-only /api/berrycode.v1/status consuming ONLY getActiveRunSummary', () => {
    expect(cockpitPlugin.name).toBe('dsh-berrycode-cockpit');
    expect(cockpitPlugin.inject).toEqual(['berrycode']);

    const repoRoot = makeTempDir('berry-ext-cockpit-');
    const { service } = createHostHarness(repoRoot);

    // Narrow proxy proves cockpit consumes ONLY getActiveRunSummary(sessionId)
    const readOnlyBerrycode: BerrycodeService = {
      getActiveRunSummary: (sid) => service.getActiveRunSummary(sid),
      registerGuard: () => { throw new Error('cockpit must not call registerGuard'); },
      registerVerifier: () => { throw new Error('cockpit must not call registerVerifier'); },
      registerAnalyzer: () => { throw new Error('cockpit must not call registerAnalyzer'); },
      registerWorkspaceSlot: () => { throw new Error('cockpit must not call registerWorkspaceSlot'); },
    };

    const routes = new Map<string, cockpitPlugin.CockpitRouteHandler>();
    const cockpit = cockpitPlugin.apply(
      { berrycode: readOnlyBerrycode },
      {
        registerRoute: (path, handler) => {
          routes.set(path, handler);
          return () => routes.delete(path);
        },
      },
    );

    expect(cockpit.endpoint).toBe('/api/berrycode.v1/status');
    expect(routes.has('/api/berrycode.v1/status')).toBe(true);

    const res = cockpit.handleStatusRequest({ method: 'GET', path: cockpit.endpoint, query: { sessionId: 'sess-ext' } });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    const body = JSON.parse(res.body) as {
      ok: boolean;
      apiVersion: string;
      readOnly: boolean;
      active: boolean;
      summary: { runId: string; provenReqs: number; totalReqs: number; state: string };
      drawer: cockpitPlugin.SidebarDrawerPayload;
    };
    expect(body.ok).toBe(true);
    expect(body.apiVersion).toBe('berrycode.v1');
    expect(body.readOnly).toBe(true);
    expect(body.active).toBe(true);
    expect(body.summary.runId).toBe('run-ext');
    expect(body.summary.provenReqs).toBe(1);
    expect(body.summary.totalReqs).toBe(2);
    expect(body.drawer.visible).toBe(true);
    expect(body.drawer.progress.percent).toBe(50);

    // Enforces read-only method, missing sessionId, and idle sessions
    expect(cockpit.handleStatusRequest({ method: 'POST', query: { sessionId: 'sess-ext' } }).status).toBe(405);
    expect(cockpit.handleStatusRequest({ method: 'GET', query: {} }).status).toBe(400);
    expect(cockpit.getSidebarDrawer('unknown-session').visible).toBe(false);

    cockpit.dispose();
    expect(routes.has('/api/berrycode.v1/status')).toBe(false);
    expect(cockpit.handleStatusRequest({ method: 'GET', query: { sessionId: 'sess-ext' } }).status).toBe(503);
  });

  it('dsh-berrycode-parallel acquires isolated worktree slot, enforces verify() before integration, and releases cleanly', async () => {
    expect(parallelPlugin.name).toBe('dsh-berrycode-parallel');
    expect(parallelPlugin.inject).toEqual(['berrycode']);

    const repoRoot = makeTempDir('berry-ext-parallel-');
    initGitRepo(repoRoot);

    const { service, ctx } = createHostHarness(repoRoot);
    const dispose = parallelPlugin.apply(ctx, { repoRoot });

    const slotPort = service.getWorkspaceSlot();
    expect(slotPort).not.toBeNull();

    const slot = await slotPort!.acquireSlot('run-ext', 'U-2');
    expect(slot.slotPath).not.toBe(repoRoot);
    expect(existsSync(join(slot.slotPath, 'src/feature.txt'))).toBe(true);

    // Mutate inside isolated slot only — live repoRoot stays untouched
    writeFileSync(join(slot.slotPath, 'src/feature.txt'), 'v2-from-slot\n', 'utf8');
    mkdirSync(join(slot.slotPath, 'src/nested'), { recursive: true });
    writeFileSync(join(slot.slotPath, 'src/nested/added.txt'), 'hello\n', 'utf8');
    expect(readFileSync(join(repoRoot, 'src/feature.txt'), 'utf8')).toBe('v1\n');
    expect(existsSync(join(repoRoot, 'src/nested/added.txt'))).toBe(false);

    // Failed verifier must block integration and leave repoRoot untouched
    const rejected = await slotPort!.integrateSlot(slot.slotPath, async () => false);
    expect(rejected).toEqual({ ok: false });
    expect(readFileSync(join(repoRoot, 'src/feature.txt'), 'utf8')).toBe('v1\n');

    // Passing verifier runs against slotPath and integrates cleanly with a real commit SHA
    let verifiedCwd: string | null = null;
    const integrated = await slotPort!.integrateSlot(slot.slotPath, async (cwd) => {
      verifiedCwd = cwd;
      return readFileSync(join(cwd, 'src/feature.txt'), 'utf8') === 'v2-from-slot\n';
    });
    expect(verifiedCwd).toBe(slot.slotPath);
    expect(integrated.ok).toBe(true);
    expect(integrated.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repoRoot, 'src/feature.txt'), 'utf8')).toBe('v2-from-slot\n');
    expect(readFileSync(join(repoRoot, 'src/nested/added.txt'), 'utf8')).toBe('hello\n');

    await slot.release();
    expect(existsSync(slot.slotPath)).toBe(false);

    dispose();
    expect(service.getWorkspaceSlot()).toBeNull();
  });

  it('mounts all 3 optional extensions concurrently on one BerrycodeServiceImpl and cleans up all disposers', () => {
    const repoRoot = makeTempDir('berry-ext-all-');
    const { service, ctx } = createHostHarness(repoRoot);

    const disposeMutator = mutatorPlugin.apply(ctx);
    const cockpit = cockpitPlugin.apply(ctx);
    const disposeParallel = parallelPlugin.apply(ctx, { repoRoot });

    expect(service.getVerifiers().map((v) => v.id)).toEqual(['dsh-berrycode-mutator']);
    expect(service.getWorkspaceSlot()).not.toBeNull();
    expect(cockpit.getSidebarDrawer('sess-ext').visible).toBe(true);

    disposeMutator();
    cockpit.dispose();
    disposeParallel();

    expect(service.getVerifiers()).toEqual([]);
    expect(service.getWorkspaceSlot()).toBeNull();
    expect(cockpit.getSidebarDrawer('sess-ext').visible).toBe(false);
  });

  it('dsh-berrycode-mutator enforces strict repo containment and cleans up temp sandbox on failure', async () => {
    const outer = makeTempDir('berry-ext-mut-outer-');
    const repoRoot = join(outer, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    const outsideFile = join(outer, 'secret.mjs');
    const outsideOrig = 'export const check = (n) => n >= 10;\n';
    writeFileSync(outsideFile, outsideOrig, 'utf8');
    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const ok = (x) => x >= 1;\n', 'utf8');
    symlinkSync(outsideFile, join(repoRoot, 'escape-link.mjs'));
    symlinkSync(outer, join(repoRoot, 'escape-dir'));

    const baseInput = {
      repoRoot,
      oracleId: 'O-MUT-CONTAIN',
      kind: 'unit' as const,
      argv: [process.execPath, '-e', 'process.exit(1)'],
      timeoutTier: 'fast_30s' as const,
      lockedClosureHashes: {},
      candidateTreeDigest: 'digest-contain',
    };

    for (const badTarget of ['../secret.mjs', outsideFile, 'escape-link.mjs', 'escape-dir/secret.mjs']) {
      const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: [badTarget] });
      const res = await verifier.verify(baseInput);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('FIREWALL_BLOCKED');
      expect(readFileSync(outsideFile, 'utf8')).toBe(outsideOrig);
    }

    // Temp sandbox directory is removed even when verification runs and completes or aborts.
    // Scope the leak scan to this process's private temp root: the mutator follows TMPDIR, so a
    // zero-entry diff here proves our own code leaked nothing without seeing another fork's
    // `berry-mutator-*` fixtures in the shared global temp dir.
    await withIsolatedTmpDir(async (isoTmp) => {
      // Guard the scoping itself: if the env plumbing ever regresses, fail here instead of
      // silently scanning the global dir again (which is what made the assertion racy).
      expect(tmpdir()).toBe(isoTmp);
      const before = new Set(readdirSync(isoTmp).filter((f) => f.startsWith('berry-mutator-')));
      const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });
      const aborted = await verifier.verify(baseInput, { aborted: true });
      expect(aborted.skippedCount).toBe(1);
      const after = readdirSync(isoTmp).filter((f) => f.startsWith('berry-mutator-') && !before.has(f));
      expect(after).toEqual([]);
    });
  });

  it('dsh-berrycode-parallel blocks symlink escape in integrateSlot and cleans up temp worktrees on error and cleanupAll', async () => {
    const outer = makeTempDir('berry-ext-par-outer-');
    const repoRoot = join(outer, 'repo');
    const baseDir = join(outer, 'slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    initGitRepo(repoRoot);

    const outsideSecret = join(outer, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'TOP_SECRET\n', 'utf8');

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir });
    const slot = await slotPort.acquireSlot('run-par', 'U-sym');
    // Symlink inside slot pointing outside slot/repo must be rejected without copying
    symlinkSync(outsideSecret, join(slot.slotPath, 'src/leak.txt'));
    const blocked = await slotPort.integrateSlot(slot.slotPath, async () => true);
    expect(blocked).toEqual({ ok: false });
    expect(existsSync(join(repoRoot, 'src/leak.txt'))).toBe(false);
    rmSync(join(slot.slotPath, 'src/leak.txt'), { force: true });

    // Symlink destination in repoRoot pointing outside repo must be rejected without overwriting target
    symlinkSync(outsideSecret, join(repoRoot, 'src/dst-link.txt'));
    writeFileSync(join(slot.slotPath, 'src/dst-link.txt'), 'OVERWRITTEN\n', 'utf8');
    expect(await slotPort.integrateSlot(slot.slotPath, async () => true)).toEqual({ ok: false });
    expect(readFileSync(outsideSecret, 'utf8')).toBe('TOP_SECRET\n');
    rmSync(join(repoRoot, 'src/dst-link.txt'), { force: true });
    rmSync(join(slot.slotPath, 'src/dst-link.txt'), { force: true });

    // cleanupAll removes temp slot dirs AND prunes git worktree metadata
    slotPort.cleanupAll();
    expect(existsSync(slot.slotPath)).toBe(false);
    const worktreesDir = join(repoRoot, '.git', 'worktrees');
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir) : []).toEqual([]);

    // acquireSlot cleans up temp berry-slot-* dir when repoRoot is invalid
    const badBase = join(outer, 'bad-slots');
    mkdirSync(badBase, { recursive: true });
    const badPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot: join(outer, 'nonexistent'), baseDir: badBase });
    await expect(badPort.acquireSlot('run-err', 'U-err')).rejects.toThrow();
    expect(readdirSync(badBase)).toEqual([]);
  });

  it('dsh-berrycode-cockpit rejects mismatched path, clamps percent, and strips control chars in badge', () => {
    const repoRoot = makeTempDir('berry-ext-cockpit-edge-');
    const { service } = createHostHarness(repoRoot);
    const cockpit = cockpitPlugin.apply({ berrycode: service });
    expect(cockpit.handleStatusRequest({ method: 'GET', path: '/api/other', query: { sessionId: 'sess-ext' } }).status).toBe(404);
    const drawer = cockpitPlugin.buildSidebarDrawer('sess-ext', {
      runId: 'r1', tier: 2, state: 'PAUSED', outcome: null, objectiveRevision: 1, workspaceTreeEpoch: 1,
      activeUnitId: 'U1', provenReqs: 5, totalReqs: 3, staleOracles: 0, pauseReason: 'BAD\nREASON\x00',
    });
    expect(drawer.progress.percent).toBe(100);
    expect(drawer.badge).toBe('T2 · PAUSED (BAD REASON)');
    cockpit.dispose();
  });
});
