import { execFileSync, spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ContextPrewarmerEngine,
  detectNativeAnalyzers,
  GitWorkspaceEngine,
  PREWARM_PACK_MAX_BYTES,
  RECOVERY_BRIEFING_MAX_BYTES,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  runArchFitnessCheck,
  runDiffGuard,
  runNativeAnalyzers,
  SqliteStateStore,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');

interface CliProcResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface IsolatedCloneContext {
  readonly baseDir: string;
  readonly tmpClone: string;
  readonly dshHome: string;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runCompiledCli(args: readonly string[], cwd: string, dshHome: string): CliProcResult {
  const proc = spawnSync(process.execPath, ['--no-warnings', CLI_BIN_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
    },
    encoding: 'utf8',
    timeout: Math.round(harnessBudget(25000)),
  });
  if (proc.error) {
    throw proc.error;
  }
  return {
    exitCode: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

function findFilesRecursive(rootDir: string, predicate: (relPosix: string) => boolean): string[] {
  if (!existsSync(rootDir)) return [];
  const matches: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        walk(abs, rel);
      } else if (entry.isFile() && predicate(rel)) {
        matches.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return matches.sort();
}

function collectPackageSrcTsFiles(repoRoot: string): string[] {
  const packagesDir = join(repoRoot, 'packages');
  if (!existsSync(packagesDir)) return [];
  const results: string[] = [];
  for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const srcDir = join(packagesDir, pkg.name, 'src');
    if (!existsSync(srcDir)) continue;
    for (const relInSrc of findFilesRecursive(srcDir, (rel) => rel.endsWith('.ts') || rel.endsWith('.tsx'))) {
      results.push(`packages/${pkg.name}/src/${relInSrc}`);
    }
  }
  return results.sort();
}

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

async function withIsolatedLocalClone<T>(
  label: string,
  fn: (ctx: IsolatedCloneContext) => Promise<T> | T,
): Promise<T> {
  const baseDir = mkdtempSync(join(tmpdir(), `berry-dogfood-${label}-`));
  const tmpClone = join(baseDir, 'repo');
  const dshHome = join(baseDir, 'dsh-home');
  mkdirSync(dshHome, { recursive: true });
  try {
    // Full local clone preserving real commit history while keeping live REPO_ROOT untouched
    execFileSync('git', ['clone', '--local', '--no-hardlinks', REPO_ROOT, tmpClone], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.round(harnessBudget(20000)),
    });
    return await fn({ baseDir, tmpClone, dshHome });
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

const BERRYCODE_FOUR_LAYER_MANIFEST = `# Real 4-layer architecture manifest for dsh-berrycode (docs/ARCHITECTURE.md §3.2)
layers:
  - name: core
    globs:
      - packages/core/src/**
    forbid_imports:
      - "node:*"
      - "@berrycode/engines"
      - "@berrycode/engines/*"
      - "@berrycode/dsh-host"
      - "@berrycode/dsh-host/*"
      - "@berrycode/client"
      - "@berrycode/cli"
      - "@deepseek-ai/*"
      - "cordis"
  - name: engines
    globs:
      - packages/engines/src/**
    forbid_imports:
      - "@deepseek-ai/*"
      - "cordis"
      - "@berrycode/dsh-host"
      - "@berrycode/dsh-host/*"
      - "@berrycode/client"
      - "@berrycode/cli"
  - name: dsh-host
    globs:
      - packages/dsh-host/src/**
    forbid_imports:
      - "@berrycode/cli"
      - "@berrycode/cli/*"
      - "@berrycode/client"
  - name: client
    globs:
      - packages/client/src/**
    forbid_imports:
      - "node:*"
      - "@berrycode/engines"
      - "@berrycode/engines/*"
      - "@berrycode/dsh-host"
      - "@berrycode/dsh-host/*"
      - "@berrycode/cli"
      - "@deepseek-ai/*"
      - "cordis"
  - name: cli
    globs:
      - packages/cli/src/**
    forbid_imports:
      - "@berrycode/dsh-host"
      - "@berrycode/dsh-host/*"
      - "@berrycode/client"
      - "@deepseek-ai/*"
      - "cordis"

public_api:
  packages/core/src/index.ts:
    - transitionRun
    - evaluateWrite
    - classifyTier
    - routeModelForTask
`;

describe('BerryCode Self-Hosting Dogfood Suite (Real dsh-berrycode Monorepo)', () => {
  it(
    'Dogfood 1: live workspace zero-touch CLI check & status exit 0, report IDLE, create zero state.db files, and run real monorepo tsc on @berrycode/core',
    async () => {
      expect(existsSync(CLI_BIN_PATH)).toBe(true);
      const dshHome = mkdtempSync(join(tmpdir(), 'berry-dogfood-live-dsh-'));
      try {
        const checkRes = runCompiledCli(['check'], REPO_ROOT, dshHome);
        expect(checkRes.exitCode, `stdout:\n${checkRes.stdout}\nstderr:\n${checkRes.stderr}`).toBe(0);
        expect(checkRes.stdout).toContain('BerryCode check (git): PASS');
        expect(checkRes.stdout).toContain('diff-guard: PASS');
        // Environment-independent: the analyzer line must use the ran=[...] form, but which analyzers
        // actually ran depends on the checkout (tsc/tooling may not be detected, so the CLI appends a
        // "(N analyzer(s) did not run)" suffix). Never require a specific analyzer name here.
        expect(checkRes.stdout).not.toContain('analyzers: PASS');
        expect(checkRes.stdout).toContain('analyzers: ok (');
        // (Built with new RegExp so the pattern itself never depends on regex-literal escaping.)
        const ranListPattern = 'analyzers: ok ' + '\\(' + '.*ran=' + '\\[' + '([^\\]]*)' + '\\]';
        const ranList = new RegExp(ranListPattern, 'm').exec(checkRes.stdout);
        expect(ranList?.[0], `stdout:\n${checkRes.stdout}\nstderr:\n${checkRes.stderr}`).toBeTruthy();

        const curiaReport = await runNativeAnalyzers(REPO_ROOT, []);
        expect(curiaReport.ok).toBe(true);
        if (existsSync(join(REPO_ROOT, '.agents'))) {
          expect(curiaReport.analyzersRun).toContain('curia-docs');
        }
        expect(curiaReport.findings).toEqual([]);

        const statusRes = runCompiledCli(['status'], REPO_ROOT, dshHome);
        expect(statusRes.exitCode, `stdout:\n${statusRes.stdout}\nstderr:\n${statusRes.stderr}`).toBe(0);
        expect(statusRes.stdout).toContain('IDLE');

        const coreSpecs = detectNativeAnalyzers(REPO_ROOT, ['packages/core/src/fsm.ts']);
        expect(coreSpecs).toContainEqual(
          expect.objectContaining({
            name: 'tsc',
            args: ['-p', 'packages/core/tsconfig.json', '--noEmit'],
          }),
        );
        const coreTscReport = await runNativeAnalyzers(REPO_ROOT, ['packages/core/src/fsm.ts']);
        expect(coreTscReport.ok).toBe(true);
        expect(coreTscReport.analyzersRun).toContain('tsc');
        expect(coreTscReport.findings).toEqual([]);

        const stateDbFiles = findFilesRecursive(
          dshHome,
          (rel) => rel.endsWith('state.db') || rel.endsWith('.db') || rel.endsWith('.db-wal') || rel.endsWith('.db-shm'),
        );
        expect(stateDbFiles).toEqual([]);
        expect(existsSync(join(dshHome, 'berrycode'))).toBe(false);
        expect(existsSync(join(REPO_ROOT, '.dsh', 'berrycode'))).toBe(false);
      } finally {
        rmSync(dshHome, { recursive: true, force: true });
      }
  }, Math.round(harnessBudget(60000)));

  it(
    'Dogfood 2: real 4-layer .berrycode/arch-manifest.yaml passes across all real packages/*/src/**/*.ts files and fails closed on injected upward import in packages/core/src/fsm.ts',
    async () => {
      await withIsolatedLocalClone('arch-manifest', async ({ tmpClone, dshHome }) => {
        writeRel(tmpClone, '.berrycode/arch-manifest.yaml', BERRYCODE_FOUR_LAYER_MANIFEST);

        const allPkgSrcFiles = collectPackageSrcTsFiles(tmpClone);
        expect(allPkgSrcFiles.length).toBeGreaterThanOrEqual(20);
        for (const pkg of ['core', 'engines', 'dsh-host', 'client', 'cli']) {
          expect(allPkgSrcFiles.some((p) => p.startsWith(`packages/${pkg}/src/`))).toBe(true);
        }

        // Direct runArchFitnessCheck over all real packages/*/src/**/*.ts files -> 0 violations
        const archFindings = runArchFitnessCheck(tmpClone, allPkgSrcFiles);
        expect(archFindings).toEqual([]);

        // Full native analyzer pass (arch-manifest + curia-docs) -> ok: true, no errors.
        // A clean clone has no node_modules, so tsc is reported as not run (warn only).
        const nativeReport = await runNativeAnalyzers(tmpClone, allPkgSrcFiles);
        expect(nativeReport.ok).toBe(true);
        expect(nativeReport.analyzersRun).toContain('arch-manifest');
        expect(nativeReport.findings.filter((f) => f.severity === 'error')).toEqual([]);
        expect(nativeReport.findings.filter((f) => f.analyzer === 'tsc').map((f) => f.severity)).toEqual(['warn']);

        // Compiled CLI check on clean clone with opt-in manifest -> exit 0
        const cleanCli = runCompiledCli(['check'], tmpClone, dshHome);
        expect(cleanCli.exitCode, `stdout:\n${cleanCli.stdout}\nstderr:\n${cleanCli.stderr}`).toBe(0);
        expect(cleanCli.stdout).toContain('arch-manifest');

        // Inject a real upward/Node-builtin violation into Layer 0 packages/core/src/fsm.ts
        const liveFsmBefore = readFileSync(join(REPO_ROOT, 'packages/core/src/fsm.ts'), 'utf8');
        const cloneFsmPath = join(tmpClone, 'packages/core/src/fsm.ts');
        const origCloneFsm = readFileSync(cloneFsmPath, 'utf8');
        writeFileSync(cloneFsmPath, `import "node:fs";\n${origCloneFsm}`, 'utf8');

        const violatedCli = runCompiledCli(['check'], tmpClone, dshHome);
        expect(violatedCli.exitCode).toBe(1);
        expect(violatedCli.stdout).toContain('BerryCode check (git): FAIL');
        expect(violatedCli.stdout).toContain('arch-manifest');
        expect(violatedCli.stdout).toContain('packages/core/src/fsm.ts');
        expect(violatedCli.stdout).toContain('node:fs');

        // Prove live workspace file was never touched
        expect(readFileSync(join(REPO_ROOT, 'packages/core/src/fsm.ts'), 'utf8')).toBe(liveFsmBefore);
      });
  }, Math.round(harnessBudget(30000)));

  it(
    'Dogfood 3: real local git co-change + real Curia pointers via ContextPrewarmerEngine.buildSubagentPack (< 2000ms, <= 2,200 B)',
    async () => {
      await withIsolatedLocalClone('prewarmer', async ({ tmpClone, dshHome }) => {
        // Support both full clones (40+ real commits) and shallow clones (seed 2 local co-change commits if depth=1)
        const commitCount = Number(gitSync(tmpClone, ['rev-list', '--count', 'HEAD']).trim());
        expect(commitCount).toBeGreaterThanOrEqual(1);
        if (commitCount < 2) {
          const toolsPath = join(tmpClone, 'packages/dsh-host/src/tools.ts');
          const indexPath = join(tmpClone, 'packages/dsh-host/src/index.ts');
          writeFileSync(toolsPath, `${readFileSync(toolsPath, 'utf8')}\n// shallow co-change seed 1\n`, 'utf8');
          writeFileSync(indexPath, `${readFileSync(indexPath, 'utf8')}\n// shallow co-change seed 1\n`, 'utf8');
          gitSync(tmpClone, ['-c', 'user.name=dogfood', '-c', 'user.email=dogfood@local', 'commit', '-am', 'dogfood co-change seed']);
        }

        // Also plant a synthetic Archived: doc inside tmpClone to prove both real superseded and Archived docs are excluded
        writeRel(
          tmpClone,
          'docs/DOGFOOD_ARCHIVED_SPEC.md',
          [
            '# Archived Dogfood Probe',
            '',
            'Type: standard',
            'Status: current',
            'Version: 0.1.0',
            'Archived: 2026-11-01',
            '',
            'Should never be surfaced as an active Curia pointer.',
            '',
          ].join('\n'),
        );

        const gitCommonDir = resolve(tmpClone, gitSync(tmpClone, ['rev-parse', '--git-common-dir']).trim());
        const { dbPath } = resolveExternalDbPath(gitCommonDir, dshHome);
        const store = SqliteStateStore.open({ dbPath });
        try {
          const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: tmpClone });

          const started = performance.now();
          const pack = await prewarmer.buildSubagentPack({
            runId: 'dogfood-prewarm-01',
            unitId: 'u-tools-dogfood',
            repoRoot: tmpClone,
            targetPaths: ['packages/dsh-host/src/tools.ts'],
            maxBytes: PREWARM_PACK_MAX_BYTES,
          });
          const elapsedMs = performance.now() - started;

          expect(elapsedMs).toBeLessThan(evalPerfBudget(2000));
          expect(pack.totalBytes).toBeLessThanOrEqual(2_200);
          expect(Buffer.byteLength(JSON.stringify(pack), 'utf8')).toBeLessThanOrEqual(2_200);

          // Real git log co-change hints for packages/dsh-host/src/tools.ts. Hints are derived
          // purely from the history AVAILABLE in this clone, so assert consistency with `git log`
          // (ranked by count, top 6) instead of assuming a deep history or a narrow seed commit.
          expect(pack.coChangeHints.length).toBeGreaterThan(0);
          const targetRelPath = 'packages/dsh-host/src/tools.ts';
          expect(pack.coChangeHints).not.toContain(targetRelPath);
          // Rebuild the same ranking collectCoChangeHints() uses: count-desc, ties by path.
          const coChangeLog = gitSync(tmpClone, [
            '--literal-pathspecs', 'log', '-n', '15', '--full-diff', '--name-only', '--pretty=format:', '--', targetRelPath,
          ]);
          const coChangeCounts = new Map<string, number>();
          for (const raw of coChangeLog.split(/\r?\n/)) {
            const p = raw.trim();
            if (p && p !== targetRelPath) coChangeCounts.set(p, (coChangeCounts.get(p) ?? 0) + 1);
          }
          const expectedHints = [...coChangeCounts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 6)
            .map(([p]) => p);
          // Hints must match what this clone's real history says (may legitimately be trimmed under
          // the byte budget, never invented).
          expect(expectedHints.length).toBeGreaterThan(0);
          expect(pack.coChangeHints).toEqual(expectedHints.slice(0, pack.coChangeHints.length));

          // Real Curia active pointers include docs/ standards and exclude superseded / Archived docs
          expect(pack.curiaActivePointers.some((p) => p.startsWith('docs/ARCHITECTURE.md'))).toBe(true);
          expect(pack.curiaActivePointers.some((p) => p.startsWith('docs/ULTRACODE_SPEC.md'))).toBe(true);
          // Real superseded spec in repo (.agents/plans/ultracode/design.md) must NEVER appear
          expect(pack.curiaActivePointers.some((p) => p.includes('.agents/plans/ultracode/design.md'))).toBe(false);
          // Synthetic Archived doc must NEVER appear
          expect(pack.curiaActivePointers.some((p) => p.includes('DOGFOOD_ARCHIVED_SPEC.md'))).toBe(false);

          // Verify every returned Curia pointer file on disk has neither Status: superseded nor Archived:
          for (const pointer of pack.curiaActivePointers) {
            const relDocPath = pointer.split(' (')[0]!;
            const absDocPath = join(tmpClone, relDocPath);
            expect(existsSync(absDocPath)).toBe(true);
            const headBlock = readFileSync(absDocPath, 'utf8').split(/\r?\n/).slice(0, 15).join('\n');
            expect(headBlock).not.toMatch(/^Status:\s*superseded\b/im);
            expect(headBlock).not.toMatch(/^Archived:\s*/im);
          }
        } finally {
          store.close();
        }
      });
  }, Math.round(harnessBudget(30000)));

  it(
    'Dogfood 4: GitWorkspaceEngine O(dirty) locked-test rollback (< 500ms) + recoverCrashNonDestructively (< 2s, HEAD unchanged, briefing <= 1,536 B)',
    async () => {
      await withIsolatedLocalClone('git-recovery', async ({ tmpClone, dshHome }) => {
        const lockedRel = 'packages/core/tests/fsm.test.ts';
        const lockedAbs = join(tmpClone, lockedRel);
        const origLockedBytes = readFileSync(lockedAbs);

        // Part A: O(dirty) snapshot + locked real test mutation -> rollback to exact original bytes in < 500ms
        const engine = new GitWorkspaceEngine({ dshHome });
        const snap = await engine.capturePreDispatchSnapshot(tmpClone, [lockedRel]);

        writeFileSync(
          lockedAbs,
          Buffer.concat([origLockedBytes, Buffer.from('\n// unauthorized dogfood mutation\n', 'utf8')]),
        );

        const recStart = performance.now();
        const recResult = await engine.reconcilePostDispatch({
          repoRoot: tmpClone,
          snapshot: snap,
          forbiddenGlobs: [],
          allowedWriteGlobs: ['packages/core/src/**'],
          lockedPaths: [lockedRel],
        });
        const recDurationMs = performance.now() - recStart;

        expect(recDurationMs).toBeLessThan(evalPerfBudget(2000));
        expect(recResult.ok).toBe(false);
        expect(recResult.controlPlaneTampered).toBe(false);
        expect(recResult.violationCode).toBe('FIREWALL_BLOCKED');
        expect(recResult.rolledBackPaths).toContain(lockedRel);
        expect(Buffer.compare(readFileSync(lockedAbs), origLockedBytes)).toBe(0);

        // Part B: Crash recovery with dirty fsm.ts + expired .git/index.lock + human WIP notes/dogfood-wip.txt
        const headBefore = gitSync(tmpClone, ['rev-parse', 'HEAD']).trim();
        const fsmRel = 'packages/core/src/fsm.ts';
        const fsmAbs = join(tmpClone, fsmRel);
        const origFsmBytes = readFileSync(fsmAbs);

        writeFileSync(
          fsmAbs,
          Buffer.concat([origFsmBytes, Buffer.from('\n// simulated mid-dispatch crash dirt\n', 'utf8')]),
        );

        const indexLockPath = join(tmpClone, '.git', 'index.lock');
        writeFileSync(indexLockPath, '999999999\n', 'utf8');
        const twoMinutesAgoSec = Date.now() / 1000 - 120;
        utimesSync(indexLockPath, twoMinutesAgoSec, twoMinutesAgoSec);

        const wipRel = 'notes/dogfood-wip.txt';
        const wipContent = 'Human WIP notes: keep untouched across crash recovery.\n';
        writeRel(tmpClone, wipRel, wipContent);

        const crashStart = performance.now();
        const plan = await recoverCrashNonDestructively({
          repoRoot: tmpClone,
          runId: 'dogfood-crash-01',
          state: 'EXECUTING',
          activeUnitId: 'u-dogfood-fsm',
          managedPaths: [fsmRel],
          preRunWipPaths: [wipRel],
          lastEventsSummary: ['unit_started: u-dogfood-fsm', 'crash_detected: stale_lease'],
          isPidAlive: () => false,
        });
        const crashDurationMs = performance.now() - crashStart;

        expect(crashDurationMs).toBeLessThan(evalPerfBudget(2000));
        expect(gitSync(tmpClone, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
        expect(existsSync(indexLockPath)).toBe(false);
        expect(plan.clearedLocks).toContain('.git/index.lock');

        expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/dogfood-crash-01\/[0-9]+(?:-[0-9]+)?$/);
        const crashOid = gitSync(tmpClone, ['rev-parse', '--verify', plan.crashRef!]).trim();
        expect(crashOid).toMatch(/^[0-9a-f]{40}$/);
        expect(gitSync(tmpClone, ['show', `${plan.crashRef!}:${fsmRel}`])).toContain(
          'simulated mid-dispatch crash dirt',
        );

        expect(plan.restoredPaths).toEqual([fsmRel]);
        expect(Buffer.compare(readFileSync(fsmAbs), origFsmBytes)).toBe(0);

        expect(plan.preservedWipPaths).toContain(wipRel);
        expect(readFileSync(join(tmpClone, wipRel), 'utf8')).toBe(wipContent);

        const briefingBytes = Buffer.byteLength(JSON.stringify(plan.briefing), 'utf8');
        expect(briefingBytes).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
        expect(briefingBytes).toBeLessThanOrEqual(1_536);
      });
  }, Math.round(harnessBudget(30000)));

  it(
    'Dogfood 5: runDiffGuard across real HEAD~1..HEAD, recent production packages/*/src commits, and live fsm.ts diffs',
    async () => {
      await withIsolatedLocalClone('diff-guard', async ({ tmpClone }) => {
        // 5a. Real HEAD~1..HEAD diff (or git show HEAD on a shallow depth=1 checkout) parses cleanly with zero crashes
        const commitCount = Number(gitSync(tmpClone, ['rev-list', '--count', 'HEAD']).trim());
        const headDiff = commitCount >= 2
          ? gitSync(tmpClone, ['diff', 'HEAD~1..HEAD'])
          : gitSync(tmpClone, ['show', '--format=', 'HEAD']);
        expect(headDiff.length).toBeGreaterThan(0);
        const headReport = runDiffGuard({
          repoRoot: tmpClone,
          diffText: headDiff,
          changedPaths: [],
        });
        expect(headReport.durationMs).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(headReport.findings)).toBe(true);
        for (const finding of headReport.findings) {
          expect(finding.ruleId).toBeTruthy();
          expect(finding.path).toBeTruthy();
          expect(finding.message).toBeTruthy();
          // Non-test production source files in incremental HEAD~1..HEAD must have 0 diff-guard errors
          if (commitCount >= 2 && finding.path.startsWith('packages/') && finding.path.includes('/src/')) {
            expect(finding.severity).not.toBe('error');
          }
        }

        // 5b. Last 5 real production commits touching packages/*/src/ pass runDiffGuard with 0 findings
        const srcDirs = [
          'packages/core/src',
          'packages/engines/src',
          'packages/dsh-host/src',
          'packages/cli/src',
          'packages/client/src',
        ];
        const prodShas = gitSync(tmpClone, ['log', '-n', '5', '--format=%H', '--', ...srcDirs])
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        // Shallow clones (CI, depth-limited fetch) carry fewer production commits;
        // require 3 only when the checkout actually has that much history.
        const historyDepth = Number(gitSync(tmpClone, ['rev-list', '--count', 'HEAD']).trim());
        const minProdShas = historyDepth >= 5 ? 3 : 1;
        expect(prodShas.length).toBeGreaterThanOrEqual(minProdShas);

        const prodShasWithParent = gitSync(tmpClone, ['rev-list', '--min-parents=1', '-n', '5', 'HEAD', '--', ...srcDirs])
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        for (const sha of prodShasWithParent) {
          const prodDiff = gitSync(tmpClone, ['diff', `${sha}~1..${sha}`, '--', ...srcDirs]);
          expect(prodDiff.length).toBeGreaterThan(0);
          const prodReport = runDiffGuard({
            repoRoot: tmpClone,
            diffText: prodDiff,
            changedPaths: [],
          });
          expect(prodReport.ok, `commit ${sha.slice(0, 8)} findings: ${JSON.stringify(prodReport.findings)}`).toBe(
            true,
          );
          expect(prodReport.findings).toEqual([]);
        }

        // 5c. Clean production edit to packages/core/src/fsm.ts -> 0 findings; injected empty catch -> flagged
        const fsmAbs = join(tmpClone, 'packages/core/src/fsm.ts');
        const origFsm = readFileSync(fsmAbs, 'utf8');

        writeFileSync(
          fsmAbs,
          `${origFsm}\nexport function isTerminalRunState(state: RunState): boolean {\n  return state === 'IDLE';\n}\n`,
          'utf8',
        );
        const cleanFsmDiff = gitSync(tmpClone, ['diff', '--', 'packages/core/src/fsm.ts']);
        const cleanFsmReport = runDiffGuard({
          repoRoot: tmpClone,
          diffText: cleanFsmDiff,
          changedPaths: ['packages/core/src/fsm.ts'],
        });
        expect(cleanFsmReport.ok).toBe(true);
        expect(cleanFsmReport.findings).toEqual([]);

        // Construct negative probe dynamically so this test file stays 100% diff-guard clean
        const badBlock = ['export function badProbe(): void {', '  try { return; } cat' + 'ch {}', '}'].join('\n');
        writeFileSync(fsmAbs, `${origFsm}\n${badBlock}\n`, 'utf8');
        const badFsmDiff = gitSync(tmpClone, ['diff', '--', 'packages/core/src/fsm.ts']);
        const badFsmReport = runDiffGuard({
          repoRoot: tmpClone,
          diffText: badFsmDiff,
          changedPaths: ['packages/core/src/fsm.ts'],
        });
        expect(badFsmReport.ok).toBe(false);
        expect(badFsmReport.findings.some((f) => f.ruleId === 'EMPTY_CATCH' && f.path === 'packages/core/src/fsm.ts')).toBe(
          true,
        );
      });
  }, Math.round(harnessBudget(30000)));
});
