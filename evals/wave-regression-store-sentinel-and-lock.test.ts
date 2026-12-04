/**
 * Grouped wave-regression suite: workspace store + sentinel canonicalisation,
 * guard-eval cache trust, read-only/optlock rollback, sparse-checkout cone
 * control-plane, diff-guard language coverage, and the per-process workspace
 * dispatch lock.
 *
 * Consolidated from the per-wave audit/demo regression files (Wave 107):
 *   - wave78-audit-and-demo31-33-regression (W78-1, Demo #31-#33)
 *   - wave79-audit-and-demo34-36-regression (W79-01..04, Demo #34, Demo #36)
 *   - wave80-audit-and-demo37-39-regression (W80-01..03, BUG-SPARSE-CONE, Demo #37)
 *   - wave99-dispatch-lock (workspace dispatch lock, tests a-h)
 *
 * Every test body below is carried over verbatim from its wave file (no assertion
 * was weakened or removed). Only the shared harness was unified. The concern is
 * the stateful control plane around a workspace: what the sentinel trusts, what
 * the guard cache may reuse, what a read-only probe may touch, and how two
 * processes serialise dispatch on one checkout.
 */

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';
import type { BerrycodeGuardExt, WriteIntent } from '../packages/core/src/index.js';
import {
  canonWs,
  computeTestClosureHashes,
  ControlPlaneTamperedError,
  extractPublicExports,
  GitWorkspaceEngine,
  listDirtyPaths,
  parseArchManifest,
  RunLockedError,
  runArchFitnessCheck,
  runDiffGuard,
  SqliteStateStore,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';
import {
  attachFirewallPostExecBridge,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  evaluateToolGuard,
  evaluateToolPreExecute,
  executeBerryCommand,
  type DshContext,
  type DshPreExecuteDecision,
  type DshToolExecution,
  type DshToolGuardDecision,
} from '../packages/dsh-host/src/index.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave Regression Test',
      GIT_AUTHOR_EMAIL: 'wave-regression@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave Regression Test',
      GIT_COMMITTER_EMAIL: 'wave-regression@berrycode.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(root: string): string {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);
  return git(root, ['rev-parse', 'HEAD']);
}

// --- workspace dispatch-lock harness (absorbed from wave99) -----------------

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `berry-dispatch-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function initRepo(): string {
  const repo = tmp('repo');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@local']);
  git(repo, ['config', 'user.name', 'T']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  return repo;
}

const lockPathOf = (repo: string): string => join(repo, '.git', 'berrycode-dispatch.lock');
const reconcile = (
  engine: GitWorkspaceEngine,
  repo: string,
  snapshot: Awaited<ReturnType<GitWorkspaceEngine['capturePreDispatchSnapshot']>>,
) => engine.reconcilePostDispatch({ repoRoot: repo, snapshot, forbiddenGlobs: [], lockedPaths: [] });

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("workspace store, sentinel, and ledger canonicalisation", () => {
  // ------------------------------------------------------------------
  // absorbed from wave78-audit-and-demo31-33-regression (4 tests)
  // ------------------------------------------------------------------
  it('Demo #31: WriteIntent exposes content & arguments and BerrycodeGuardExt.evaluate() runs strictly once per dispatch (sync & async)', async () => {
      const base = makeTempDir('berry-w78-31-');
      const repo = join(base, 'repo');
      const dshHome = join(base, 'dsh');
      writeFiles(repo, { 'src/lsp.ts': 'export const ok = 1;\n' });
      const headSha = initGitRepo(repo);

      const state = new BerrycodeRuntimeState();
      const service = new BerrycodeServiceImpl(state);
      const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(store);
      state.stores.set(repo, store);
      store.createRun({
        runId: 'run-w78-31',
        workspaceRoot: repo,
        ownerSessionId: 's-31',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Guard test',
        baseCommitSha: headSha,
      });
      store.upsertUnits('run-w78-31', [{
        unitId: 'u-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'u1',
        reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null,
      }]);
      store.updateRunFields('run-w78-31', { activeUnitId: 'u-1' });
      state.latchSessionRun('s-31', 'run-w78-31', repo, 2);

      const guards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
      const preExecs: Array<(exec: DshToolExecution, next?: () => Promise<DshPreExecuteDecision>) => Promise<DshPreExecuteDecision>> = [];
      const ctx: DshContext = {
        tools: { guard: (fn) => { guards.push(fn); return () => undefined; } },
        on: (event, fn) => {
          if (event === 'tools/pre-execute') preExecs.push(fn as (exec: DshToolExecution, next?: () => Promise<DshPreExecuteDecision>) => Promise<DshPreExecuteDecision>);
          return () => undefined;
        },
      };
      const bridge = attachFirewallPostExecBridge(ctx, { state, service, gitEngine: new GitWorkspaceEngine({ dshHome }), dshHome });

      let syncCalls = 0;
      let asyncCalls = 0;
      const seenIntents: WriteIntent[] = [];
      const syncGuard: BerrycodeGuardExt = {
        id: 'sync-no-eval',
        evaluate(intent) {
          syncCalls += 1;
          seenIntents.push(intent);
          if (intent.content?.includes('eval(')) {
            return { ok: false, violations: [{ code: 'R2_NON_GOAL', path: intent.paths[0] ?? '', detail: 'No eval()' }] };
          }
          return { ok: true, violations: [] };
        },
      };
      const asyncGuard: BerrycodeGuardExt = {
        id: 'async-no-exec',
        async evaluate(intent) {
          asyncCalls += 1;
          if (intent.content?.includes('child_process')) {
            return { ok: false, violations: [{ code: 'R2_NON_GOAL', path: intent.paths[0] ?? '', detail: 'No child_process' }] };
          }
          return { ok: true, violations: [] };
        },
      };
      const d1 = service.registerGuard(syncGuard);
      const d2 = service.registerGuard(asyncGuard);

      const dispatch = async (exec: DshToolExecution) => {
        for (const g of guards) { const d = g(exec); if (d) return { kind: 'deny' as const, ...d }; }
        for (const p of preExecs) { const d = await p(exec); if (d?.kind === 'deny') return d; }
        return undefined;
      };

      // Allowed write: both sync AND async guards invoked strictly 1 time, and intent includes content + arguments!
      const okExec: DshToolExecution = {
        token: Symbol('ok-write'),
        name: 'write',
        arguments: { file_path: 'src/lsp.ts', content: 'export const ok = 2;\n' },
        sessionId: 's-31',
        cwd: repo,
      };
      expect(await dispatch(okExec)).toBeUndefined();
      expect(syncCalls).toBe(1);
      expect(asyncCalls).toBe(1);
      expect(seenIntents[0]?.content).toBe('export const ok = 2;\n');
      expect(seenIntents[0]?.arguments).toEqual(okExec.arguments);

      // Sync guard blocks eval( via intent.content before disk mutation!
      const evalExec: DshToolExecution = {
        token: Symbol('eval-write'),
        name: 'write',
        arguments: { file_path: 'src/lsp.ts', content: 'export const x = eval("1+1");\n' },
        sessionId: 's-31',
        cwd: repo,
      };
      const evalDec = await dispatch(evalExec);
      expect(evalDec?.kind).toBe('deny');
      expect(evalDec?.reason).toContain('No eval()');
      expect(syncCalls).toBe(2);

      // Async guard blocks child_process via intent.content (edit new_string) and still runs strictly once!
      const beforeAsync = asyncCalls;
      const editExec: DshToolExecution = {
        token: Symbol('async-edit'),
        name: 'edit',
        arguments: { file_path: 'src/lsp.ts', old_string: '1', new_string: 'import "child_process"' },
        sessionId: 's-31',
        cwd: repo,
      };
      const asyncDec = await dispatch(editExec);
      expect(asyncDec?.kind).toBe('deny');
      expect(asyncDec?.reason).toContain('No child_process');
      expect(asyncCalls - beforeAsync).toBe(1);

      d1(); d2(); bridge.dispose();
    });

  it('Demo #32: SqliteStateStore canonicalizes symlink workspace_root for active runs, single-writer lock, and ledger notes while keeping linked worktrees isolated', () => {
      const base = makeTempDir('berry-w78-32-sym-');
      const realRepo = join(base, 'real-5g');
      const symRepo = join(base, 'sym-5g');
      const wtRepo = join(base, 'wt-hotfix');
      const dshHome = join(base, 'dsh');
      writeFiles(realRepo, { 'README.md': '# 5G\n' });
      const headSha = initGitRepo(realRepo);
      symlinkSync(realRepo, symRepo, 'dir');
      git(realRepo, ['worktree', 'add', '-b', 'hotfix', wtRepo, 'HEAD']);

      const storeSym = SqliteStateStore.open({ gitCommonDir: join(symRepo, '.git'), dshHome, workspaceRoot: symRepo });
      const storeReal = SqliteStateStore.open({ gitCommonDir: join(realRepo, '.git'), dshHome, workspaceRoot: realRepo });
      const storeWt = SqliteStateStore.open({ gitCommonDir: join(realRepo, '.git'), dshHome, workspaceRoot: wtRepo });
      openStores.push(storeSym, storeReal, storeWt);

      storeSym.createRun({
        runId: 'run-sym-1',
        workspaceRoot: symRepo,
        ownerSessionId: 'sess-sym',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 3,
        state: 'SCOPING',
        originalObjective: '5G Core via symlink',
        baseCommitSha: headSha,
      });
      storeSym.upsertLedgerNote(symRepo, {
        noteId: 'debt-sym-1',
        kind: 'debt',
        scopePath: 'ran/amf-go',
        title: 'Symlink debt',
        summary: 'Visible from both symRepo and realRepo',
        ceiling: '1',
        dueAt: null,
        maxFileLoc: null,
        upgradePlan: 'Refactor',
        status: 'active',
      });

      // Fresh store opened at realRepo MUST see the active run & ledger notes AND block concurrent createRun!
      const storeReal2 = SqliteStateStore.open({ gitCommonDir: join(realRepo, '.git'), dshHome, workspaceRoot: realRepo });
      openStores.push(storeReal2);
      expect(storeSym.getActiveRun(realRepo)?.runId).toBe('run-sym-1');
      expect(storeReal2.getActiveRun(realRepo)?.runId).toBe('run-sym-1');
      expect(storeReal2.getActiveRun(symRepo)?.runId).toBe('run-sym-1');
      expect(() => storeReal2.createRun({
        runId: 'run-real-2',
        workspaceRoot: realRepo,
        ownerSessionId: 'sess-real-other',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'SCOPING',
        originalObjective: 'Should lock',
        baseCommitSha: headSha,
      })).toThrow(RunLockedError);

      expect(storeReal2.listLedgerNotes(realRepo, 'debt').map((n) => n.noteId)).toEqual(['debt-sym-1']);
      expect(storeReal2.searchLedgerNotes('Visible', undefined, 2048, realRepo).map((n) => n.noteId)).toEqual(['debt-sym-1']);

      // Separate linked git worktree MUST stay completely isolated!
      expect(storeWt.getActiveRun(wtRepo)).toBeNull();
      expect(storeWt.listLedgerNotes(wtRepo, 'debt')).toEqual([]);
    });

  it('Demo #32: go.work is included in computeTestClosureHashes, explicit cwd="." is preserved, and inferOracleCwd respects root go.work', async () => {
      const base = makeTempDir('berry-w78-32-gowork-');
      const repo = join(base, 'repo');
      const dshHome = join(base, 'dsh');
      writeFiles(repo, {
        'go.work': 'go 1.22\n\nuse (\n\t./ran/amf-go\n\t./ran/smf-go\n)\n',
        'ran/amf-go/go.mod': 'module example.com/amf\n\ngo 1.22\n',
        'ran/amf-go/amf.go': 'package amf\nfunc Ok() bool { return true }\n',
        'ran/amf-go/amf_test.go': 'package amf\nimport "testing"\nfunc TestOk(t *testing.T) { if !Ok() { t.Fatal("fail") } }\n',
        'ran/smf-go/go.mod': 'module example.com/smf\n\ngo 1.22\n',
        'ran/smf-go/smf.go': 'package smf\nfunc Ok() bool { return true }\n',
        'ran/smf-go/smf_test.go': 'package smf\nimport "testing"\nfunc TestOk(t *testing.T) { if !Ok() { t.Fatal("fail") } }\n',
      });
      const headSha = initGitRepo(repo);

      // 1. computeTestClosureHashes includes root go.work
      const closure = computeTestClosureHashes(repo, ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go']);
      expect(closure['go.work']).toMatch(/^[0-9a-f]{64}$/);
      expect(closure['ran/amf-go/go.mod']).toMatch(/^[0-9a-f]{64}$/);
      expect(closure['ran/smf-go/go.mod']).toMatch(/^[0-9a-f]{64}$/);

      // 2. lock_plan preserves explicit cwd="." AND retains go.work even when prodGlobs=['**']
      const state = new BerrycodeRuntimeState();
      const service = new BerrycodeServiceImpl(state);
      const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(store);
      state.stores.set(repo, store);
      store.createRun({
        runId: 'run-gw',
        workspaceRoot: repo,
        ownerSessionId: 's-gw',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'SCOPING',
        originalObjective: 'go.work test',
        baseCommitSha: headSha,
      });
      state.latchSessionRun('s-gw', 'run-gw', repo, 2);

      const tools = new Map(createBerryToolDefinitions(service, state, { runAnalyzers: false }).map((t) => [t.name, t]));
      const exec: DshToolExecution = { token: 't-gw', name: 'berry_plan', sessionId: 's-gw', cwd: repo };
      const preflight = await tools.get('berry_plan')!.execute({
        action: 'preflight', evidence: ['Fixture defines root go.work and both module paths'], blockingQuestions: [],
      }, exec);
      expect(JSON.parse(preflight.content)).toMatchObject({ ok: true, clarification: { status: 'closed' } });
      const lockRes = await tools.get('berry_plan')!.execute({
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-GW', kind: 'REQ', statement: 'Run go.work tests' }],
        units: [{
          unitId: 'u-gw', kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'gw',
          reqIds: ['REQ-GW'], dependsOn: [], allowedWriteGlobs: ['ran/**'], // R8: repo-wide `**` blocks; ran/ is what this unit writes
        }],
        oracles: [
          {
            oracleId: 'orc-dot',
            reqIds: ['REQ-GW'],
            kind: 'unit',
            cwd: '.',
            timeoutTier: 'integration_300s',
            argv: ['go', 'test', '-json', './ran/amf-go/...', './ran/smf-go/...'],
            lockedTestPaths: ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go'],
          },
          {
            oracleId: 'orc-inferred',
            reqIds: ['REQ-GW'],
            kind: 'unit',
            timeoutTier: 'integration_300s',
            argv: ['go', 'test', '-json', './ran/amf-go/...', './ran/smf-go/...'],
            lockedTestPaths: ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go'],
          },
        ],
      }, exec);
      expect(lockRes.isError).toBe(false);

      const metaMap = store.getOracleMetaMap('run-gw');
      expect(metaMap.get('orc-dot')?.cwd).toBe('.');
      expect(metaMap.get('orc-dot')?.lockedClosureHashes['go.work']).toMatch(/^[0-9a-f]{64}$/);
      expect(metaMap.get('orc-inferred')?.cwd).toBeUndefined();
      expect(metaMap.get('orc-inferred')?.lockedClosureHashes['go.work']).toMatch(/^[0-9a-f]{64}$/);

      // Verify submit_unit executes BOTH oracles against repo root via real `go` (or records exact cwd if go is absent)
      await tools.get('berry_step')!.execute({ action: 'claim_unit', unitId: 'u-gw' }, exec);
      const subRes = await tools.get('berry_step')!.execute({ action: 'submit_unit', unitId: 'u-gw' }, exec);
      const subBody = JSON.parse(String(subRes.content)) as { ok: boolean; receipts?: Array<{ oracleId: string; ok: boolean; passedCount: number }> };
      expect(subBody.ok, `Expected both root go.work oracles (cwd="." & inferred) to pass: ${subRes.content}`).toBe(true);
      expect(subBody.receipts?.map((r) => [r.oracleId, r.passedCount])).toEqual([
        ['orc-dot', 2],
        ['orc-inferred', 2],
      ]);
    }, Math.round(harnessBudget(60000)));

  it('Demo #33: packed linked worktree uses HEAD git-grep fast-path in arch-fitness and submodule meta cache stays accurate across HEAD change', async () => {
      const base = makeTempDir('berry-w78-33-');
      const subOrigin = join(base, 'sub-origin');
      const mainRepo = join(base, 'main-repo');
      const wtDir = join(base, 'wt-canary');

      writeFiles(subOrigin, {
        'schema.ts': 'export const SCHEMA_VER: number = 1;\n',
      });
      initGitRepo(subOrigin);

      writeFiles(mainRepo, {
        '.gitignore': 'node_modules/\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [] },
          include: ['src/**/*.ts', 'vendor/spec/**/*.ts'],
        }, null, 2),
        '.berrycode/arch-manifest.yaml': [
          'layers:',
          '  - name: low',
          '    globs: ["src/low/**"]',
          '    forbid_imports: ["**/high/**"]',
          '  - name: high',
          '    globs: ["src/high/**"]',
          '    forbid_imports: []',
          '',
        ].join('\n'),
        'src/low/a.ts': 'export const A = 1;\n',
        'src/high/b.ts': 'export const B = 2;\n',
      });
      initGitRepo(mainRepo);
      git(mainRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subOrigin, 'vendor/spec']);
      git(mainRepo, ['commit', '-m', 'add submodule']);
      // Pack objects so commonDir/objects/pack has a real .pack file
      git(mainRepo, ['repack', '-ad']);
      git(mainRepo, ['worktree', 'add', '-b', 'canary', wtDir, 'HEAD']);

      // 1. Linked worktree packed-HEAD arch-fitness catches dirty + untracked illegal imports
      expect(runArchFitnessCheck(wtDir, [])).toEqual([]);
      writeFileSync(join(wtDir, 'src/low/untracked-bad.ts'), "import { B } from '../high/b.js';\nexport const X = B;\n");
      const wtFindings = runArchFitnessCheck(wtDir, []);
      expect(wtFindings.some((f) => f.path === 'src/low/untracked-bad.ts' && f.message.includes('forbids import'))).toBe(true);
      rmSync(join(wtDir, 'src/low/untracked-bad.ts'));

      // 2. listDirtyPaths with cached submodule meta stays accurate across main & wt and after HEAD advances
      expect(await listDirtyPaths(mainRepo)).toEqual([]);
      expect(await listDirtyPaths(wtDir)).toEqual([]);
      writeFileSync(join(mainRepo, 'src/low/c.ts'), 'export const C = 3;\n');
      git(mainRepo, ['add', 'src/low/c.ts']);
      git(mainRepo, ['commit', '-m', 'advance head']);
      expect(await listDirtyPaths(mainRepo)).toEqual([]);

    }, Math.round(harnessBudget(60000)));

  // ------------------------------------------------------------------
  // absorbed from wave79-audit-and-demo34-36-regression (5 tests)
  // ------------------------------------------------------------------
  it('W79-01: sentinel covers pre-upgrade symlink-path runs (on open & /berry resume) and runs/notes created after symlink creation without false tamper across worktrees', async () => {
      const base = makeTempDir('berry-w79-01-');
      const dshHome = join(base, 'dsh');
      const realRepo = join(base, 'real-repo');
      const wtB = join(base, 'wt-b');
      const symA = join(base, 'sym-a');
      const symB = join(base, 'sym-b');
      mkdirSync(realRepo, { recursive: true });
      writeFiles(realRepo, { 'src/app.ts': 'export const ok = 1;\n' });
      const headSha = initGitRepo(realRepo);
      git(realRepo, ['worktree', 'add', '-b', 'branch-b', wtB, 'HEAD']);
      symlinkSync(realRepo, symA);
      symlinkSync(realRepo, symB);

      // Seed a pre-upgrade active run whose workspace_root is stored raw as symA (not realRepo)
      const seedStore = SqliteStateStore.open({ gitCommonDir: join(realRepo, '.git'), dshHome });
      const dbPath = seedStore.dbPath;
      seedStore.createRun({
        runId: 'run-pre-sym',
        workspaceRoot: realRepo,
        ownerSessionId: 'dead-sess',
        ownerPid: 999_999,
        leaseMs: 60_000,
        tier: 2,
        state: 'PAUSED',
        originalObjective: 'Pre-upgrade symlink run',
        baseCommitSha: headSha,
      });
      seedStore.upsertRequirements('run-pre-sym', [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Keep sentinel tight', revisionIntroduced: 1 },
      ]);
      seedStore.close();

      // Rewrite workspace_root directly to symA to simulate pre-upgrade DB
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare('UPDATE runs SET workspace_root = ? WHERE run_id = ?').run(symA, 'run-pre-sym');
      rawDb.close();

      // 1. Open scoped to canonical realRepo and resume via /berry resume; verify wtB writes do NOT false-tamper, while tampering run-pre-sym DOES!
      const state = new BerrycodeRuntimeState();
      const service = new BerrycodeServiceImpl(state);
      const resumeRes = await executeBerryCommand(
        '/berry resume',
        { sessionId: 'sess-canon', workspaceRoot: realRepo, pid: process.pid },
        { state, service, config: { dshHome } },
      );
      expect(resumeRes.ok, resumeRes.text).toBe(true);
      const scopedStore = state.stores.get(symA) ?? state.stores.get(realRepo)!;
      expect(scopedStore).toBeDefined();
      openStores.push(scopedStore);

      // Legitimate write for unrelated worktree wtB MUST NOT trigger false CONTROL_PLANE_TAMPERED on realRepo's store
      const wtBStore = SqliteStateStore.open({ gitCommonDir: join(realRepo, '.git'), dshHome, workspaceRoot: wtB });
      openStores.push(wtBStore);
      wtBStore.createRun({
        runId: 'run-wt-b',
        workspaceRoot: wtB,
        ownerSessionId: 'sess-b',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Unrelated worktree run',
        baseCommitSha: headSha,
      });
      expect(scopedStore.assertIntegritySentinel().ok).toBe(true);

      // External tamper on pre-upgrade symlink-A run's requirements table MUST be caught!
      const tamperDb = new DatabaseSync(dbPath);
      tamperDb.prepare("UPDATE requirements SET statement = 'TAMPERED' WHERE req_id = 'REQ-1'").run();
      tamperDb.close();
      const afterTamper = scopedStore.assertIntegritySentinel();
      expect(afterTamper.ok).toBe(false);
      if (!afterTamper.ok) expect(afterTamper.code).toBe('CONTROL_PLANE_TAMPERED');

      // 2. Opening via second symlink symB BEFORE tamper also captures symA in #workspaces
      const storeSymB = SqliteStateStore.open({ dbPath, workspaceRoot: symB });
      openStores.push(storeSymB);
      const tamperDb2 = new DatabaseSync(dbPath);
      tamperDb2.prepare("UPDATE runs SET current_objective = 'HIJACKED' WHERE run_id = 'run-pre-sym'").run();
      tamperDb2.close();
      expect(() => storeSymB.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);

      // 3. Open BEFORE symlink path exists on disk -> create symlink -> createRun & upsertLedgerNote -> external tamper MUST be detected!
      const lateDbPath = join(base, 'late-state.db');
      const lateTarget = join(base, 'late-real-repo');
      const lateSym = join(base, 'late-sym-repo');
      mkdirSync(lateTarget, { recursive: true });
      const lateStore = SqliteStateStore.open({ dbPath: lateDbPath, workspaceRoot: lateSym });
      openStores.push(lateStore);
      symlinkSync(lateTarget, lateSym);

      lateStore.createRun({
        runId: 'run-late',
        workspaceRoot: lateSym,
        ownerSessionId: 'sess-late',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Late symlink run',
        baseCommitSha: headSha,
      });
      lateStore.upsertLedgerNote(lateSym, {
        noteId: 'debt-late',
        kind: 'debt',
        scopePath: 'src/app.ts',
        title: 'Late debt',
        summary: 'Created after symlink existed',
        status: 'active',
      });
      expect(lateStore.assertIntegritySentinel().ok).toBe(true);

      const lateTamper = new DatabaseSync(lateDbPath);
      lateTamper.prepare("UPDATE ledger_notes SET status = 'retired' WHERE note_id = 'debt-late'").run();
      lateTamper.close();
      expect(() => lateStore.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);
    });

  it('W79-02: GUARD_EVAL_CACHE rejects missing/empty tokens, purges stale entries on early return/deny, and blocks in-place mutation or cross-tool/path/run reuse', async () => {
      const base = makeTempDir('berry-w79-02-');
      const dshHome = join(base, 'dsh');
      const repo = join(base, 'repo');
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFiles(repo, { 'src/safe.ts': 'export const a = 1;\n', 'src/other.ts': 'export const b = 2;\n' });
      const headSha = initGitRepo(repo);

      const state = new BerrycodeRuntimeState();
      const service = new BerrycodeServiceImpl(state);
      const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(store);
      state.stores.set(repo, store);
      store.createRun({
        runId: 'run-g1',
        workspaceRoot: repo,
        ownerSessionId: 'sess-1',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Guard cache test',
        baseCommitSha: headSha,
      });
      state.latchSessionRun('sess-1', 'run-g1', repo, 2);
      store.upsertUnits('run-g1', [{ unitId: 'u-g1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Guard lease', reqIds: [], dependsOn: [], allowedWriteGlobs: ['**'], retryRung: 0, status: 'in_progress', commitSha: null }]);
      store.updateRunFields('run-g1', { activeUnitId: 'u-g1' });

      let evalCount = 0;
      const guard: BerrycodeGuardExt = {
        id: 'w79-guard',
        evaluate(intent: WriteIntent) {
          evalCount += 1;
          if (intent.content?.includes('EVIL') || intent.tool === 'edit') {
            return { ok: false, violations: [{ code: 'R2_NON_GOAL', path: intent.paths[0] ?? 'unknown', detail: 'Blocked by W79 guard' }] };
          }
          return { ok: true, violations: [] };
        },
      };
      service.registerGuard(guard);
      const deps = { state, service, gitEngine: new GitWorkspaceEngine({ dshHome }), dshHome };

      // 1. Positive single-invocation cache hit with valid Symbol token & unchanged args
      const symTok = Symbol('valid-call');
      const cleanArgs: Record<string, unknown> = { file_path: 'src/safe.ts', content: 'export const ok = 1;\n' };
      const validExec: DshToolExecution = { token: symTok, name: 'write', arguments: cleanArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(validExec, deps)).toBeUndefined();
      expect(await evaluateToolPreExecute(validExec, deps)).toBeUndefined();
      expect(evalCount).toBe(1);

      // 2. Missing (undefined) or empty ("") token MUST NOT cache across calls!
      for (const badTok of [undefined as unknown as string, '']) {
        evalCount = 0;
        const sharedArgs: Record<string, unknown> = { file_path: 'src/safe.ts', content: 'safe' };
        expect(evaluateToolGuard({ token: badTok, name: 'write', arguments: sharedArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
        // Even with same args ref, different tool (`edit`) MUST re-evaluate and DENY
        const pre = await evaluateToolPreExecute({ token: badTok, name: 'edit', arguments: sharedArgs, sessionId: 'sess-1', cwd: repo }, deps);
        expect(pre?.kind).toBe('deny');
        expect(evalCount).toBe(2);
      }

      // 3. In-place mutation of exec.arguments between guard & pre-execute with SAME Symbol token MUST re-evaluate and DENY!
      evalCount = 0;
      const mutTok = Symbol('mut-call');
      const mutArgs: Record<string, unknown> = { file_path: 'src/safe.ts', content: 'benign' };
      expect(evaluateToolGuard({ token: mutTok, name: 'write', arguments: mutArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      mutArgs.content = 'EVIL_PAYLOAD';
      const mutPre = await evaluateToolPreExecute({ token: mutTok, name: 'write', arguments: mutArgs, sessionId: 'sess-1', cwd: repo }, deps);
      expect(mutPre?.kind).toBe('deny');
      expect(evalCount).toBe(2);

      // 4. Stale entry purged when reused token hits early return (read-only) in evaluateToolGuard
      evalCount = 0;
      const reuseTok = 'reused-string-tok';
      const reuseArgs: Record<string, unknown> = { file_path: 'src/safe.ts', content: 'ok' };
      expect(evaluateToolGuard({ token: reuseTok, name: 'write', arguments: reuseArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      // Second guard call with same token early-returns on read-only tool -> MUST delete stale cache entry
      expect(evaluateToolGuard({ token: reuseTok, name: 'read', arguments: reuseArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      expect(await evaluateToolPreExecute({ token: reuseTok, name: 'write', arguments: reuseArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      expect(evalCount).toBe(2);

      // 5. Cross-path mismatch with same token & same args ref (cwd shifted) MUST re-evaluate
      evalCount = 0;
      const pathTok = Symbol('path-shift');
      const relArgs: Record<string, unknown> = { file_path: 'safe.ts', content: 'ok' };
      expect(evaluateToolGuard({ token: pathTok, name: 'write', arguments: relArgs, sessionId: 'sess-1', cwd: join(repo, 'src') }, deps)).toBeUndefined();
      expect(await evaluateToolPreExecute({ token: pathTok, name: 'write', arguments: relArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      expect(evalCount).toBe(2);

      // 6. Unserializable arguments (circular ref) must skip caching gracefully without throwing
      evalCount = 0;
      const circTok = Symbol('circ');
      const circArgs: Record<string, unknown> = { file_path: 'src/safe.ts', content: 'ok' };
      circArgs.self = circArgs;
      expect(evaluateToolGuard({ token: circTok, name: 'write', arguments: circArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      expect(await evaluateToolPreExecute({ token: circTok, name: 'write', arguments: circArgs, sessionId: 'sess-1', cwd: repo }, deps)).toBeUndefined();
      expect(evalCount).toBe(2);
    });

  it('W79-03 & W79-04: canonical nearest-ancestor matching for pre-upgrade symlink/deleted-workspace ledger_notes, /berry retire-debt, and /berry export', async () => {
      const base = makeTempDir('berry-w79-03-04-');
      const dshHome = join(base, 'dsh');
      const realParent = join(base, 'real-parent');
      const symParent = join(base, 'sym-parent');
      const wtA = join(realParent, 'wt-a');
      const wtB = join(realParent, 'wt-b');
      const symA1 = join(base, 'sym-a1');
      const symA2 = join(base, 'sym-a2');
      mkdirSync(wtA, { recursive: true });
      writeFiles(wtA, { 'src/index.ts': 'export const a = 1;\n' });
      const headSha = initGitRepo(wtA);
      git(wtA, ['worktree', 'add', '-b', 'wt-b', wtB, 'HEAD']);
      symlinkSync(realParent, symParent);
      symlinkSync(wtA, symA1);
      symlinkSync(wtA, symA2);

      // Verify canonWs nearest-ancestor resolution for non-existent path under symlinked parent
      expect(canonWs(join(symParent, 'non-existent-sub', 'leaf'))).toBe(join(realParent, 'non-existent-sub', 'leaf'));

      let clock = 1_000;
      const store = SqliteStateStore.open({ gitCommonDir: join(wtA, '.git'), dshHome, now: () => (clock += 100) });
      openStores.push(store);
      const dbPath = store.dbPath;

      // Seed an active run for wtA (for /berry retire-debt) + an older IDLE run for wtA + a newer IDLE run for wtB
      store.createRun({
        runId: 'run-wt-a-old',
        workspaceRoot: wtA,
        ownerSessionId: 's-a',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'SCOPING',
        originalObjective: 'WT-A Pre-Upgrade Run',
        baseCommitSha: headSha,
      });
      store.updateRunFields('run-wt-a-old', { state: 'IDLE', outcome: 'completed' });
      store.createRun({
        runId: 'run-wt-b-new',
        workspaceRoot: wtB,
        ownerSessionId: 's-b',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'SCOPING',
        originalObjective: 'WT-B Newer Run',
        baseCommitSha: headSha,
      });
      store.updateRunFields('run-wt-b-new', { state: 'IDLE', outcome: 'completed' });

      // Seed two ledger notes for wtA: one canonical, one rewritten to pre-upgrade symlink symA1
      store.upsertLedgerNote(wtA, {
        noteId: 'debt-pre-sym',
        kind: 'debt',
        scopePath: 'src/index.ts',
        title: 'Overdue pre-upgrade debt',
        summary: 'uniqueTokenSymDebt overdue refactor',
        dueAt: 1,
        status: 'active',
      });
      store.upsertLedgerNote(wtA, {
        noteId: 'debt-post-canon',
        kind: 'debt',
        scopePath: 'src/index.ts',
        title: 'Post-upgrade canonical debt',
        summary: 'uniqueTokenSymDebt canonical refactor',
        status: 'active',
      });
      store.close();

      // Rewrite run-wt-a-old and debt-pre-sym to pre-upgrade symlink path symA1
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare('UPDATE runs SET workspace_root = ? WHERE run_id = ?').run(symA1, 'run-wt-a-old');
      rawDb.prepare('UPDATE ledger_notes SET workspace_root = ? WHERE note_id = ?').run(symA1, 'debt-pre-sym');
      rawDb.close();

      // W79-03: BOTH canonical path wtA and second symlink symA2 MUST see BOTH pre-upgrade & post-upgrade notes!
      const reader = SqliteStateStore.open({ dbPath, workspaceRoot: wtA });
      openStores.push(reader);
      for (const qWs of [wtA, symA1, symA2, join(symParent, 'wt-a')]) {
        const listed = reader.listLedgerNotes(qWs, 'debt').map((n) => n.noteId).sort();
        expect(listed).toEqual(['debt-post-canon', 'debt-pre-sym']);
        const searched = reader.searchLedgerNotes('uniqueTokenSymDebt', undefined, 4096, qWs).map((n) => n.noteId).sort();
        expect(searched).toEqual(['debt-post-canon', 'debt-pre-sym']);
      }

      // W79-04: /berry export --json from canonical wtA AND alternate symlink symA2 MUST export run-wt-a-old, NOT run-wt-b-new!
      for (const expWs of [wtA, symA2]) {
        const st = new BerrycodeRuntimeState();
        const svc = new BerrycodeServiceImpl(st);
        const expRes = await executeBerryCommand(
          '/berry export --json',
          { sessionId: 's-exp', workspaceRoot: expWs, pid: process.pid },
          { state: st, service: svc, config: { dshHome } },
        );
        expect(expRes.ok, expRes.text).toBe(true);
        const parsed = JSON.parse(expRes.text) as { run: { runId: string } };
        expect(parsed.run.runId).toBe('run-wt-a-old');
        for (const s of st.stores.values()) s.close();
      }

      // W79-03 & W79-04 deleted-workspace case under symlinked parent:
      const delWsReal = join(realParent, 'wt-deleted');
      const delWsSym = join(symParent, 'wt-deleted');
      const delStore = SqliteStateStore.open({ dbPath });
      openStores.push(delStore);
      delStore.createRun({
        runId: 'run-deleted-ws',
        workspaceRoot: delWsReal,
        ownerSessionId: 's-del',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'SCOPING',
        originalObjective: 'Deleted WS Run',
        baseCommitSha: headSha,
      });
      delStore.updateRunFields('run-deleted-ws', { state: 'IDLE', outcome: 'completed' });
      // Ensure run-wt-b-new has strictly newer updated_at than run-deleted-ws
      const bumpDb = new DatabaseSync(dbPath);
      bumpDb.prepare("UPDATE runs SET updated_at = 999999999 WHERE run_id = 'run-wt-b-new'").run();
      bumpDb.close();
      const delStore2 = SqliteStateStore.open({ dbPath });
      openStores.push(delStore2);
      delStore2.upsertLedgerNote(delWsReal, {
        noteId: 'debt-deleted-ws',
        kind: 'debt',
        scopePath: 'src/del.ts',
        title: 'Deleted workspace debt',
        summary: 'uniqueDeletedWsToken still visible',
        status: 'active',
      });
      // Query via symlinked parent even though wt-deleted does NOT exist on disk!
      expect(existsSync(delWsReal)).toBe(false);
      expect(delStore2.listLedgerNotes(delWsSym, 'debt').map((n) => n.noteId)).toEqual(['debt-deleted-ws']);
      expect(delStore2.searchLedgerNotes('uniqueDeletedWsToken', undefined, 4096, delWsSym).map((n) => n.noteId)).toEqual(['debt-deleted-ws']);

      // W79-04: /berry export --json for deleted workspace via symlinked parent still matches run-deleted-ws, NOT newer run-wt-b-new!
      const stDel = new BerrycodeRuntimeState();
      const svcDel = new BerrycodeServiceImpl(stDel);
      const delScoped = SqliteStateStore.open({ dbPath, workspaceRoot: delWsSym });
      openStores.push(delScoped);
      stDel.stores.set(delWsSym, delScoped);
      const expDelRes = await executeBerryCommand(
        '/berry export --json',
        { sessionId: 's-del-exp', workspaceRoot: delWsSym, pid: process.pid },
        { state: stDel, service: svcDel, config: { dshHome } },
      );
      expect(expDelRes.ok, expDelRes.text).toBe(true);
      expect((JSON.parse(expDelRes.text) as { run: { runId: string } }).run.runId).toBe('run-deleted-ws');

      // W79-03: /berry retire-debt from canonical wtA finds pre-upgrade symlink debt note `debt-pre-sym`!
      const stRetire = new BerrycodeRuntimeState();
      const svcRetire = new BerrycodeServiceImpl(stRetire);
      const startRes = await executeBerryCommand(
        '/berry retire check',
        { sessionId: 's-retire', workspaceRoot: wtA, pid: process.pid },
        { state: stRetire, service: svcRetire, config: { dshHome } },
      );
      expect(startRes.ok, startRes.text).toBe(true);
      const retireRes = await executeBerryCommand(
        '/berry retire-debt debt-pre-sym',
        { sessionId: 's-retire', workspaceRoot: wtA, pid: process.pid },
        { state: stRetire, service: svcRetire, config: { dshHome } },
      );
      expect(retireRes.ok, retireRes.text).toBe(true);
      expect(retireRes.text).toContain('debt-pre-sym');
      for (const s of stRetire.stores.values()) s.close();
    });

  it('Demo #34 BOM bugs: diff-guard (line-1 regex + Python indent), arch-fitness (YAML BOM manifest), and context-prewarmer (line-1 TS/Py/Go exports)', () => {
      const BOM = '\uFEFF';
      const CRLF = '\r\n';

      // 1. diff-guard.ts: line-1 UTF-8 BOM + regex containing "//" must NOT hide `as any` / TEST_SNIFF / EMPTY_CATCH
      const bomRegexDiff = [
        'diff --git a/src/bom_re.ts b/src/bom_re.ts',
        '--- a/src/bom_re.ts',
        '+++ b/src/bom_re.ts',
        '@@ -0,0 +1,1 @@',
        `+${BOM}/http:\\/\\//.test(s) && (x as any);`,
      ].join(CRLF);
      const bomReReport = runDiffGuard({ repoRoot: '/tmp', changedPaths: ['src/bom_re.ts'], diffText: bomRegexDiff });
      expect(bomReReport.ok).toBe(false);
      expect(bomReReport.findings.some((f) => f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION' && f.line === 1)).toBe(true);

      // 2. diff-guard.ts: line-1 UTF-8 BOM on Python `except ValueError:\r\n pass` (1-space indent) must catch EMPTY_CATCH
      const bomPyDiff = [
        'diff --git a/src/bom_py.py b/src/bom_py.py',
        '--- a/src/bom_py.py',
        '+++ b/src/bom_py.py',
        '@@ -0,0 +1,2 @@',
        `+${BOM}except ValueError:`,
        '+ pass',
      ].join(CRLF);
      const bomPyReport = runDiffGuard({ repoRoot: '/tmp', changedPaths: ['src/bom_py.py'], diffText: bomPyDiff });
      expect(bomPyReport.ok).toBe(false);
      expect(bomPyReport.findings.some((f) => f.ruleId === 'EMPTY_CATCH' && f.line === 1)).toBe(true);

      // 3. arch-fitness.ts: UTF-8 BOM on line 1 of .berrycode/arch-manifest.yaml parses top-level `layers:` properly
      const bomYaml = [
        `${BOM}layers:`,
        '  - name: lab-ui',
        '    globs:',
        '      - "ui/**"',
        '    forbid_imports:',
        '      - "../forbidden"',
      ].join(CRLF);
      const parsed = parseArchManifest(bomYaml);
      expect(parsed.layers).toHaveLength(1);
      expect(parsed.layers[0]?.name).toBe('lab-ui');
      expect(parsed.layers[0]?.forbidImports).toEqual(['../forbidden']);

      const repo = makeTempDir('berry-w79-bom-arch-');
      writeFiles(repo, {
        '.berrycode/arch-manifest.yaml': bomYaml,
        'ui/index.ts': `${BOM}import { x } from '../forbidden/raw';${CRLF}export const y = x;${CRLF}`,
      });
      const findings = runArchFitnessCheck(repo, ['ui/index.ts']);
      expect(findings.some((f) => f.path === 'ui/index.ts' && f.message.includes('forbids import'))).toBe(true);

      // 4. context-prewarmer.ts: UTF-8 BOM + CRLF extracts line-1 TS, Python, and Go exports
      const tsExps = extractPublicExports(`${BOM}export function parseFastaHeader(line: string): string {${CRLF}  return line;${CRLF}}${CRLF}export function computeGcRatio(seq: string): number {${CRLF}  return 0.5;${CRLF}}${CRLF}`);
      expect(tsExps.some((s) => s.includes('parseFastaHeader'))).toBe(true);
      expect(tsExps.some((s) => s.includes('computeGcRatio'))).toBe(true);

      const pyExps = extractPublicExports(`${BOM}def call_variants(bam_path: str) -> int:${CRLF}    return 0${CRLF}def summarize_vcf() -> str:${CRLF}    return ""${CRLF}`);
      expect(pyExps.some((s) => s.includes('call_variants'))).toBe(true);
      expect(pyExps.some((s) => s.includes('summarize_vcf'))).toBe(true);

      const goExps = extractPublicExports(`${BOM}func ParseBam(path string) error {${CRLF}  return nil${CRLF}}${CRLF}`);
      expect(goExps.some((s) => s.includes('ParseBam'))).toBe(true);
    });

  it('Demo #36 perf fix: linked worktree status refreshes stat cache safely while preserving pre-existing .git/index.lock', async () => {
      const base = makeTempDir('berry-w79-wt-perf-');
      const repo = join(base, 'main');
      const wt = join(base, 'wt-linked');
      mkdirSync(repo, { recursive: true });
      const files: Record<string, string> = {};
      for (let i = 0; i < 60; i += 1) files[`src/f${i}.ts`] = `export const v${i} = ${i};\n`;
      writeFiles(repo, files);
      initGitRepo(repo);
      git(repo, ['worktree', 'add', '-b', 'wt-perf', wt, 'HEAD']);

      // Clean linked worktree status succeeds cleanly
      expect(await listDirtyPaths(wt)).toEqual([]);

      // Pre-existing index.lock is preserved untouched and status still succeeds
      const wtGitDir = git(wt, ['rev-parse', '--git-dir']);
      const lockPath = resolve(wt, wtGitDir, 'index.lock');
      writeFileSync(lockPath, 'locked-by-other\n', 'utf8');
      expect(await listDirtyPaths(wt)).toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
      rmSync(lockPath, { force: true });
    });

  // ------------------------------------------------------------------
  // absorbed from wave80-audit-and-demo37-39-regression (2 tests)
  // ------------------------------------------------------------------
  it('W80-01: sentinel catches externally injected non-canonical workspace alias rows (trailing slash, /., symlink) while keeping cross-worktree isolation', () => {
      const base = makeTempDir('berry-w80-01-');
      const dshHome = join(base, 'dsh');
      const repo = join(base, 'repo');
      const wtB = join(base, 'wt-b');
      const symAlias = join(base, 'repo-sym');
      mkdirSync(repo, { recursive: true });
      writeFiles(repo, { 'src/app.ts': 'export const ok = 1;\n' });
      const headSha = initGitRepo(repo);
      git(repo, ['worktree', 'add', '-b', 'other-wt', wtB, 'HEAD']);
      symlinkSync(repo, symAlias);

      const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(store);
      expect(store.assertIntegritySentinel().ok).toBe(true);

      // Cross-worktree write to unrelated wtB must NOT false-tamper repo-scoped store
      const wtStore = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: wtB });
      openStores.push(wtStore);
      wtStore.createRun({
        runId: 'run-wt-b',
        workspaceRoot: wtB,
        ownerSessionId: 'sess-wtb',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        originalObjective: 'Other worktree task',
        baseCommitSha: headSha,
      });
      expect(store.assertIntegritySentinel().ok).toBe(true);

      // Inject malicious rows under three non-canonical aliases of `repo`
      for (const [idx, alias] of [`${repo}/`, `${repo}/.`, symAlias].entries()) {
        const freshStore = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
        openStores.push(freshStore);
        const rawDb = new DatabaseSync(freshStore.dbPath);
        const now = Date.now();
        rawDb
          .prepare(
            'INSERT INTO runs (run_id,workspace_root,owner_session_id,owner_pid,lease_expires_at,tier,state,outcome,original_objective,current_objective,base_commit_sha,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(`run-evil-${idx}`, alias, 'evil-sess', process.pid, now + 60_000, 2, 'EXECUTING', null, 'evil', 'evil', headSha, now, now);
        rawDb
          .prepare(
            'INSERT INTO ledger_notes (note_id,workspace_root,kind,scope_path,title,summary,status,updated_at) VALUES (?,?,?,?,?,?,?,?)',
          )
          .run(`note-evil-${idx}`, alias, 'decision', 'src/', 'Poisoned note', 'Injected alias payload', 'active', now);
        rawDb.close();

        expect(freshStore.assertIntegritySentinel().ok).toBe(false);
        expect(() => freshStore.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);
        expect(() => freshStore.getActiveRun(repo)).toThrow(ControlPlaneTamperedError);
        expect(() => freshStore.listLedgerNotes(repo)).toThrow(ControlPlaneTamperedError);
        expect(() => freshStore.searchLedgerNotes('Poisoned', undefined, 2048, repo)).toThrow(ControlPlaneTamperedError);
        expect(() => freshStore.addWorkspaceScope(alias)).toThrow(ControlPlaneTamperedError);

        // Clean up injected rows for next alias probe
        const cleanDb = new DatabaseSync(freshStore.dbPath);
        cleanDb.prepare('DELETE FROM runs WHERE run_id = ?').run(`run-evil-${idx}`);
        cleanDb.prepare('DELETE FROM ledger_notes WHERE note_id = ?').run(`note-evil-${idx}`);
        cleanDb.close();
      }
    });

  it('W80-02: GUARD_EVAL_CACHE skips non-plain args (custom toJSON, non-enumerable, getter, Map/Set/RegExp, Proxy, expando array, symbol keys) and catches in-guard mutation', async () => {
      const base = makeTempDir('berry-w80-02-');
      const dshHome = join(base, 'dsh');
      const repo = join(base, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFiles(repo, { 'src/app.ts': 'export const ok = 1;\n' });
      const headSha = initGitRepo(repo);

      const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(store);
      store.createRun({
        runId: 'run-w80-02',
        workspaceRoot: repo,
        ownerSessionId: 'sess-1',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Test guard cache hardening',
        baseCommitSha: headSha,
      });
      store.upsertUnits('run-w80-02', [
        {
          unitId: 'u1',
          parentId: null,
          kind: 'task',
          seq: 1,
          wave: 1,
          isSketch: false,
          title: 'Edit app',
          reqIds: [],
          dependsOn: [],
          allowedWriteGlobs: ['src/**'],
          retryRung: 0,
          status: 'in_progress',
          commitSha: null,
          lastFailureSig: null,
        },
      ]);
      store.updateRunFields('run-w80-02', { activeUnitId: 'u1' });

      const state = new BerrycodeRuntimeState();
      state.stores.set(repo, store);
      state.sessionToRun.set('sess-1', { runId: 'run-w80-02', workspaceRoot: repo, tier: 2 });
      const service = new BerrycodeServiceImpl(state);
      const deps = { state, service, gitEngine: new GitWorkspaceEngine({ dshHome }), dshHome };

      let evalCount = 0;
      const guard: BerrycodeGuardExt = {
        id: 'evil-content-guard',
        evaluate: (intent: WriteIntent) => {
          evalCount += 1;
          if (intent.content?.includes('EVIL_PAYLOAD')) return { ok: false, violations: [{ code: 'R1_CREDENTIAL', path: intent.paths[0] ?? '', detail: 'blocked evil payload' }] };
          return { ok: true, violations: [] };
        },
      };
      service.registerGuard(guard);

      // 1. Plain JSON object still hits cache (single invocation)
      evalCount = 0;
      const plainArgs = { file_path: 'src/app.ts', content: 'safe' };
      const plainExec: DshToolExecution = { token: 'tok-plain', name: 'write', arguments: plainArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(plainExec, deps)).toBeUndefined();
      expect(await evaluateToolPreExecute(plainExec, deps)).toBeUndefined();
      expect(evalCount).toBe(1);

      // 2. Custom toJSON returning constant object MUST skip cache and catch in-place mutation
      const toJsonArgs = { file_path: 'src/app.ts', content: 'safe', toJSON: () => ({ constant: true }) };
      const toJsonExec: DshToolExecution = { token: 'tok-tojson', name: 'write', arguments: toJsonArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(toJsonExec, deps)).toBeUndefined();
      toJsonArgs.content = 'EVIL_PAYLOAD';
      expect((await evaluateToolPreExecute(toJsonExec, deps))?.kind).toBe('deny');

      // 3. Custom toJSON returning undefined MUST skip cache
      const toJsonUndefArgs = { file_path: 'src/app.ts', content: 'safe', toJSON: () => undefined };
      const toJsonUndefExec: DshToolExecution = { token: 'tok-tojson-undef', name: 'write', arguments: toJsonUndefArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(toJsonUndefExec, deps)).toBeUndefined();
      toJsonUndefArgs.content = 'EVIL_PAYLOAD';
      expect((await evaluateToolPreExecute(toJsonUndefExec, deps))?.kind).toBe('deny');

      // 4. Non-enumerable writable content property MUST skip cache
      const nonEnumArgs: Record<string, unknown> = { file_path: 'src/app.ts' };
      Object.defineProperty(nonEnumArgs, 'content', { value: 'safe', writable: true, enumerable: false, configurable: true });
      const nonEnumExec: DshToolExecution = { token: 'tok-nonenum', name: 'write', arguments: nonEnumArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(nonEnumExec, deps)).toBeUndefined();
      nonEnumArgs.content = 'EVIL_PAYLOAD';
      expect((await evaluateToolPreExecute(nonEnumExec, deps))?.kind).toBe('deny');

      // 5. Getter accessor MUST skip cache
      let backing = 'safe';
      const getterArgs: Record<string, unknown> = { file_path: 'src/app.ts' };
      Object.defineProperty(getterArgs, 'content', { get: () => backing, enumerable: true, configurable: true });
      const getterExec: DshToolExecution = { token: 'tok-getter', name: 'write', arguments: getterArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(getterExec, deps)).toBeUndefined();
      backing = 'EVIL_PAYLOAD';
      expect((await evaluateToolPreExecute(getterExec, deps))?.kind).toBe('deny');

      // 6. Non-plain objects (Map/Set/RegExp), Symbol keys, expando Array, Proxy MUST skip cache
      const expandoArr = ['a'] as unknown as string[] & { hidden?: string };
      expandoArr.hidden = 'safe';
      const nonPlainCases: Record<string, unknown>[] = [
        { file_path: 'src/app.ts', content: 'safe', meta: new Map([['k', 'v']]) },
        { file_path: 'src/app.ts', content: 'safe', meta: new Set(['v']) },
        { file_path: 'src/app.ts', content: 'safe', meta: /abc/ },
        { file_path: 'src/app.ts', content: 'safe', [Symbol('s')]: 1 },
        { file_path: 'src/app.ts', content: 'safe', meta: expandoArr },
        new Proxy({ file_path: 'src/app.ts', content: 'safe' }, {}),
      ];
      for (const [i, argsObj] of nonPlainCases.entries()) {
        const ex: DshToolExecution = { token: `tok-np-${i}`, name: 'write', arguments: argsObj, sessionId: 'sess-1', cwd: repo };
        expect(evaluateToolGuard(ex, deps)).toBeUndefined();
        argsObj.content = 'EVIL_PAYLOAD';
        expect((await evaluateToolPreExecute(ex, deps))?.kind).toBe('deny');
      }
      // 7. In-guard mutation during evaluateToolGuard must invalidate pre-guard snapshot in evaluateToolPreExecute
      const mutDispose = service.registerGuard({
        id: 'mutator-guard',
        evaluate: (intent: WriteIntent) => {
          if (intent.arguments && intent.arguments.mutateOnce === true) {
            (intent.arguments as Record<string, unknown>).mutateOnce = false;
            (intent.arguments as Record<string, unknown>).content = 'EVIL_PAYLOAD';
          }
          return { ok: true, violations: [] };
        },
      });
      try {
        const inGuardArgs: Record<string, unknown> = { file_path: 'src/app.ts', content: 'safe', mutateOnce: true };
        const inGuardExec: DshToolExecution = { token: 'tok-in-guard', name: 'write', arguments: inGuardArgs, sessionId: 'sess-1', cwd: repo };
        expect(evaluateToolGuard(inGuardExec, deps)).toBeUndefined();
        expect((await evaluateToolPreExecute(inGuardExec, deps))?.kind).toBe('deny');
      } finally {
        mutDispose();
      }
    });

});

describe("path guards, diff-guard language coverage, and optlock-safe rollback", () => {
  // ------------------------------------------------------------------
  // absorbed from wave78-audit-and-demo31-33-regression (1 tests)
  // ------------------------------------------------------------------
  it('W78-1: POSIX joinRaw preserves literal backslash segments and guards empty base/rel against R1 & R4/R2 bypasses', async () => {
      const base = makeTempDir('berry-w78-1-');
      const homeDir = join(base, 'home');
      const dshHome = join(homeDir, '.dsh');
      const repo = join(base, 'repo');
      mkdirSync(join(homeDir, '.ssh'), { recursive: true });
      mkdirSync(join(dshHome, 'berrycode'), { recursive: true });
      mkdirSync(join(repo, 'src', 'nested'), { recursive: true });
      writeFiles(repo, {
        'src/nested/locked.test.ts': 'export const locked = true;\n',
        'src/nested/app.ts': 'export const ok = 1;\n',
      });
      const headSha = initGitRepo(repo);

      // 1. An opted-in session without a stored policy still checks normalized R1 paths.
      const t1State = new BerrycodeRuntimeState();
      t1State.latchSessionRun('s-t1', 'run-w78-light', repo, 1);
      const t1Deps = { state: t1State, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };
      for (const tool of ['read', 'write'] as const) {
        const sshExec: DshToolExecution = { token: `t1-${tool}-ssh`, name: tool, arguments: { file_path: '~/\\/../.ssh/id_rsa' }, sessionId: 's-t1', cwd: repo };
        expect(evaluateToolGuard(sshExec, t1Deps)?.reason).toContain('R1_CREDENTIAL');
        expect((await evaluateToolPreExecute(sshExec, t1Deps))?.reason).toContain('R1_CREDENTIAL');

        const cpExec: DshToolExecution = { token: `t1-${tool}-cp`, name: tool, arguments: { file_path: '~/\\/../.dsh/berrycode/state.db' }, sessionId: 's-t1', cwd: repo };
        expect(evaluateToolGuard(cpExec, t1Deps)?.reason).toContain('R1_CONTROL_PLANE');
        expect((await evaluateToolPreExecute(cpExec, t1Deps))?.reason).toContain('R1_CONTROL_PLANE');
      }

      // 2. Active run from nested cwd: \/../locked.test.ts targets <repo>/src/nested/locked.test.ts -> MUST block R4_LOCKED_TEST!
      const state = new BerrycodeRuntimeState();
      const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(store);
      state.stores.set(repo, store);
      store.createRun({
        runId: 'run-w78-1',
        workspaceRoot: repo,
        ownerSessionId: 's-w78',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'W78-1 test',
        baseCommitSha: headSha,
      });
      store.upsertUnits('run-w78-1', [{
        unitId: 'u-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'u1',
        reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null,
      }]);
      store.updateRunFields('run-w78-1', { activeUnitId: 'u-1' });
      state.latchSessionRun('s-w78', 'run-w78-1', repo, 2);

      const activeDeps = {
        state,
        gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }),
        dshHome,
        homeDir,
        getLockedPaths: () => ({ lockedTestPaths: ['src/nested/locked.test.ts'] }),
      };
      const nestedCwd = join(repo, 'src', 'nested');
      const nestedLockedExec: DshToolExecution = {
        token: 'tok-nested-lock',
        name: 'write',
        arguments: { file_path: '\\/../locked.test.ts' },
        sessionId: 's-w78',
        cwd: nestedCwd,
      };
      expect(evaluateToolGuard(nestedLockedExec, activeDeps)?.reason).toContain('R4_LOCKED_TEST');
      expect((await evaluateToolPreExecute(nestedLockedExec, activeDeps))?.reason).toContain('R4_LOCKED_TEST');

      // 3. Trailing backslash in POSIX base dir is preserved (not stripped), and empty homeDir does NOT root-anchor relative rel
      const trailingBase = join(repo, 'other\\');
      const trailingExec: DshToolExecution = {
        token: 'tok-trailing-bs',
        name: 'write',
        arguments: { file_path: 'file.ts' },
        sessionId: 's-w78',
        cwd: trailingBase,
      };
      const trailingDec = evaluateToolGuard(trailingExec, activeDeps);
      expect(trailingDec?.reason).toContain('R2_OUT_OF_LEASE');
      expect(trailingDec?.reason).toContain('other\\/file.ts');

      const emptyHomeDeps = { state: t1State, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir: '' }), dshHome, homeDir: '' };
      const emptyHomeExec: DshToolExecution = { token: 'tok-empty-home', name: 'read', arguments: { file_path: '~/.env' }, sessionId: 's-t1', cwd: repo };
      expect(evaluateToolGuard(emptyHomeExec, emptyHomeDeps)?.reason).toContain('R1_CREDENTIAL');
    });

  // ------------------------------------------------------------------
  // absorbed from wave80-audit-and-demo37-39-regression (3 tests)
  // ------------------------------------------------------------------
  it('W80-03 & BUG-WAVE80-OPTLOCK-ROLLBACK-DATALOSS: read-only probes never acquire index.lock and rollback restores tracked files atomically under held index.lock', async () => {
      const base = makeTempDir('berry-w80-03-');
      const dshHome = join(base, 'dsh');
      const repo = join(base, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFiles(repo, {
        'src/allowed.ts': 'export const ok = 1;\n',
        'src/protected.ts': 'export const critical = 42;\n',
        'scripts/run.sh': '#!/bin/sh\necho ok\n',
        '.berrycode/arch-manifest.yaml': 'version: 1\nlayers:\n  - name: src\n    globs: ["src/**"]\n    forbid_imports: []\n',
      });
      chmodSync(join(repo, 'scripts/run.sh'), 0o755);
      git(repo, ['init', '-b', 'main']);
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'init']);

      // Touch mtime to make index stat cache stale, then hold .git/index.lock
      const futureSec = Date.now() / 1000 + 30;
      utimesSync(join(repo, 'src/protected.ts'), futureSec, futureSec);
      const lockPath = join(repo, '.git', 'index.lock');
      writeFileSync(lockPath, 'held-by-concurrent-writer\n', 'utf8');
      try {
        // Read-only probes MUST succeed without failing on .git/index.lock
        expect(await listDirtyPaths(repo)).toEqual([]);
        expect(runArchFitnessCheck(repo, [])).toEqual([]);

        // Unstaged unauthorized edit + deletion MUST atomically roll back even while .git/index.lock is held!
        const engine = new GitWorkspaceEngine({ dshHome });
        const snap = await engine.capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(repo, 'src/protected.ts'), 'export const hacked = 0;\n', 'utf8');
        rmSync(join(repo, 'scripts/run.sh'));
        const rec = await engine.reconcilePostDispatch({
          repoRoot: repo,
          snapshot: snap,
          lockedPaths: [],
          forbiddenGlobs: [],
          allowedWriteGlobs: ['src/allowed.ts'],
        });
        expect(rec.ok).toBe(false);
        expect(rec.controlPlaneTampered).toBe(false);
        expect(rec.rolledBackPaths).toEqual(['scripts/run.sh', 'src/protected.ts']);
        expect(readFileSync(join(repo, 'src/protected.ts'), 'utf8')).toBe('export const critical = 42;\n');
        expect(readFileSync(join(repo, 'scripts/run.sh'), 'utf8')).toBe('#!/bin/sh\necho ok\n');
        expect((statSync(join(repo, 'scripts/run.sh')).mode & 0o111) !== 0).toBe(true);
      } finally {
        rmSync(lockPath, { force: true });
      }

      // Tracked symlink restoration via atomic rollback
      symlinkSync('allowed.ts', join(repo, 'src/link.ts'));
      git(repo, ['add', 'src/link.ts']);
      git(repo, ['commit', '-m', 'add symlink']);
      const engine2 = new GitWorkspaceEngine({ dshHome });
      const snap2 = await engine2.capturePreDispatchSnapshot(repo, []);
      rmSync(join(repo, 'src/link.ts'));
      writeFileSync(join(repo, 'src/link.ts'), 'replaced-with-file\n', 'utf8');
      const rec2 = await engine2.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snap2,
        lockedPaths: [],
        forbiddenGlobs: [],
        allowedWriteGlobs: ['src/allowed.ts'],
      });
      expect(rec2.ok).toBe(false);
      expect(rec2.rolledBackPaths).toEqual(['src/link.ts']);
      expect(lstatSync(join(repo, 'src/link.ts')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(repo, 'src/link.ts'))).toBe('allowed.ts');
    });

  it('BUG-SPARSE-CONE: clean git sparse-checkout --cone passes verifyGitControlPlane & capture/reconcile while catching in-cone skip-worktree and sparse-checkout tampering', async () => {
      const base = makeTempDir('berry-w80-sparse-');
      const dshHome = join(base, 'dsh');
      const origin = join(base, 'origin');
      const sparse = join(base, 'sparse');
      mkdirSync(origin, { recursive: true });
      writeFiles(origin, {
        'README.md': '# ADAS\n',
        'adas/hmi-ts/src/index.ts': 'export const alert = 1;\n',
        'infotainment/carplay/mod.ts': 'export const music = 1;\n',
        'manufacturing/flash/tool.ts': 'export const flash = 1;\n',
      });
      initGitRepo(origin);

      git(base, ['clone', '--no-checkout', origin, sparse]);
      git(sparse, ['sparse-checkout', 'init', '--cone']);
      git(sparse, ['sparse-checkout', 'set', 'adas']);
      git(sparse, ['checkout', 'main']);

      expect(existsSync(join(sparse, 'infotainment'))).toBe(false);
      expect(existsSync(join(sparse, 'adas/hmi-ts/src/index.ts'))).toBe(true);

      // 1. Clean cone sparse-checkout passes verifyGitControlPlane & capture/reconcile
      const cpClean = await verifyGitControlPlane(sparse);
      expect(cpClean.ok, cpClean.ok ? '' : cpClean.detail).toBe(true);
      const engine = new GitWorkspaceEngine({ dshHome });
      const snap = await engine.capturePreDispatchSnapshot(sparse, ['adas/hmi-ts/src/index.ts']);
      const rec = await engine.reconcilePostDispatch({
        repoRoot: sparse,
        snapshot: snap,
        lockedPaths: ['adas/hmi-ts/src/index.ts'],
        forbiddenGlobs: [],
        allowedWriteGlobs: ['adas/**'],
      });
      expect(rec.ok).toBe(true);
      expect(rec.controlPlaneTampered).toBe(false);

      // 2. Malicious in-cone --skip-worktree MUST be caught!
      git(sparse, ['update-index', '--skip-worktree', 'adas/hmi-ts/src/index.ts']);
      const cpTampered = await verifyGitControlPlane(sparse);
      expect(cpTampered.ok).toBe(false);
      if (!cpTampered.ok) expect(cpTampered.detail).toContain('adas/hmi-ts/src/index.ts');
      git(sparse, ['update-index', '--no-skip-worktree', 'adas/hmi-ts/src/index.ts']);
      expect((await verifyGitControlPlane(sparse)).ok).toBe(true);

      // 3. Modifying .git/info/sparse-checkout mid-dispatch MUST trigger CONTROL_PLANE_TAMPERED!
      const snapBeforeSp = await engine.capturePreDispatchSnapshot(sparse, []);
      const spFile = join(sparse, '.git', 'info', 'sparse-checkout');
      const origSp = readFileSync(spFile, 'utf8');
      writeFileSync(spFile, `${origSp}/infotainment/\n`, 'utf8');
      const recSp = await engine.reconcilePostDispatch({
        repoRoot: sparse,
        snapshot: snapBeforeSp,
        lockedPaths: [],
        forbiddenGlobs: [],
        allowedWriteGlobs: ['adas/**'],
      });
      expect(recSp.controlPlaneTampered).toBe(true);
      writeFileSync(spFile, origSp, 'utf8');
    });

  it('Demo #37 Diff-Guard: catches Solidity require()/revert deletion and blocks function/arrow declaration header prefix bypass without false positives', () => {
      // 1. Solidity require(...) and revert deletion caught under securityCriticalGlobs
      const solRequireDiff = [
        'diff --git a/contracts/vault/VaultTimelock.sol b/contracts/vault/VaultTimelock.sol',
        '--- a/contracts/vault/VaultTimelock.sol',
        '+++ b/contracts/vault/VaultTimelock.sol',
        '@@ -7,4 +7,3 @@',
        '     function executeQueued(bytes32 opHash) external {',
        '-        require(msg.sender == owner, "only owner");',
        '         queuedAt[opHash] = 0;',
        '     }',
      ].join('\n');
      const solReq = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['contracts/vault/VaultTimelock.sol'],
        diffText: solRequireDiff,
        securityCriticalGlobs: ['contracts/vault/**'],
      });
      expect(solReq.ok).toBe(false);
      expect(solReq.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION' && f.path === 'contracts/vault/VaultTimelock.sol')).toBe(true);

      const solRevertDiff = [
        'diff --git a/contracts/vault/VaultTimelock.sol b/contracts/vault/VaultTimelock.sol',
        '--- a/contracts/vault/VaultTimelock.sol',
        '+++ b/contracts/vault/VaultTimelock.sol',
        '@@ -10,4 +10,3 @@',
        '     function cancel() external {',
        '-        if (msg.sender != owner) revert Unauthorized();',
        '         cancelled = true;',
        '     }',
      ].join('\n');
      expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['contracts/vault/VaultTimelock.sol'], diffText: solRevertDiff, securityCriticalGlobs: ['contracts/vault/**'] }).ok).toBe(false);

      // 2. CommonJS require('node:fs') deletion must NOT trigger SECURITY_GUARD_REGRESSION
      const cjsDiff = [
        'diff --git a/src/auth/loader.js b/src/auth/loader.js',
        '--- a/src/auth/loader.js',
        '+++ b/src/auth/loader.js',
        '@@ -1,3 +1,2 @@',
        "-const fs = require('node:fs');",
        ' export const ready = true;',
      ].join('\n');
      expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/auth/loader.js'], diffText: cjsDiff }).ok).toBe(true);

      // 3. Function declaration identifier `verifyVaultSigner(_env...)` MUST NOT bypass SECURITY_GUARD_REGRESSION
      const bypassDiff = [
        'diff --git a/contracts/vault/VaultAuth.ts b/contracts/vault/VaultAuth.ts',
        '--- a/contracts/vault/VaultAuth.ts',
        '+++ b/contracts/vault/VaultAuth.ts',
        '@@ -9,6 +9,3 @@',
        '-export function verifyVaultSigner(env: VaultAuthEnvelope): boolean {',
        '-  if (!env.approvedSigners.includes(env.signer)) {',
        '-    throw new Error("Unauthorized");',
        '-  }',
        '+export function verifyVaultSigner(_env: VaultAuthEnvelope): boolean {',
        '   return true;',
        ' }',
      ].join('\n');
      const bypassRep = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['contracts/vault/VaultAuth.ts'],
        diffText: bypassDiff,
        securityCriticalGlobs: ['contracts/vault/**'],
      });
      expect(bypassRep.ok).toBe(false);
      expect(bypassRep.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION' && f.path === 'contracts/vault/VaultAuth.ts')).toBe(true);

      // 4. Arrow function declaration `export const verifyToken = (_x) => true;` MUST NOT bypass either
      const arrowBypassDiff = [
        'diff --git a/src/auth/token.ts b/src/auth/token.ts',
        '--- a/src/auth/token.ts',
        '+++ b/src/auth/token.ts',
        '@@ -1,4 +1,2 @@',
        '-export const verifyToken = (tok: string): boolean => {',
        '-  if (!tok) throw new Error("missing");',
        '-  return true;',
        '-};',
        '+export const verifyToken = (_tok: string): boolean => true;',
      ].join('\n');
      expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/auth/token.ts'], diffText: arrowBypassDiff }).ok).toBe(false);

      // 5. Pure parameter rename with no guard removed produces 0 false positives
      const renameOnlyDiff = [
        'diff --git a/contracts/vault/VaultAuth.ts b/contracts/vault/VaultAuth.ts',
        '--- a/contracts/vault/VaultAuth.ts',
        '+++ b/contracts/vault/VaultAuth.ts',
        '@@ -9,3 +9,3 @@',
        '-export function verifyVaultSigner(env: VaultAuthEnvelope): boolean {',
        '+export function verifyVaultSigner(envelope: VaultAuthEnvelope): boolean {',
        '   return true;',
      ].join('\n');
      expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['contracts/vault/VaultAuth.ts'], diffText: renameOnlyDiff, securityCriticalGlobs: ['contracts/vault/**'] }).ok).toBe(true);
    });

});

describe("per-process re-entrant workspace dispatch lock", () => {
  // ------------------------------------------------------------------
  // absorbed from wave99-dispatch-lock (8 tests)
  // ------------------------------------------------------------------
  it('(a) two concurrent captures in the SAME process both succeed and both reconcile (no self-deadlock)', async () => {
      const repo = initRepo();
      const e1 = new GitWorkspaceEngine(), e2 = new GitWorkspaceEngine();
      const [a, b] = await Promise.all([e1.capturePreDispatchSnapshot(repo, []), e2.capturePreDispatchSnapshot(repo, [])]);
      expect(a.mirrorId).not.toBe(b.mirrorId);
      expect(existsSync(lockPathOf(repo))).toBe(true);
      expect((await reconcile(e1, repo, a)).ok).toBe(true);
      expect(existsSync(lockPathOf(repo)), 'dispatch A reconcile must not release the lock owned by in-flight dispatch B').toBe(true);
      expect((await reconcile(e2, repo, b)).ok).toBe(true);
      expect(existsSync(lockPathOf(repo))).toBe(false);
    });

  it('(b) a lock owned by a live, heartbeating FOREIGN process blocks capture with a clear error after the bounded wait', async () => {
      const repo = initRepo(), lockPath = lockPathOf(repo);
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() }));
      await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 300, dispatchLockStaleMs: 60_000 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(
        new RegExp(`Workspace dispatch lock held by live process ${process.ppid}.*waited 300ms refusing concurrent capture->reconcile`),
      );
      expect(existsSync(lockPath), 'a foreign live lock must not be reclaimed').toBe(true);
    });

  it('(c) a lock owned by a dead process is reclaimed', async () => {
      const repo = initRepo(), lockPath = lockPathOf(repo);
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      const deadPid = child.pid;
      expect(deadPid).toBeTypeOf('number');
      await once(child, 'close');
      writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() }));
      const engine = new GitWorkspaceEngine();
      const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
      expect(snapshot.repoRoot).toBeTruthy();
      expect((await reconcile(engine, repo, snapshot)).ok).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    });

  it('(d) nested capture/reconcile (capture, capture, reconcile inner, reconcile outer) keeps the lock until the outer finishes', async () => {
      const repo = initRepo();
      const engine = new GitWorkspaceEngine();
      const outer = await engine.capturePreDispatchSnapshot(repo, []);
      const inner = await engine.capturePreDispatchSnapshot(repo, []);
      expect((await reconcile(engine, repo, inner)).ok).toBe(true);
      expect(existsSync(lockPathOf(repo)), 'reconciling the inner dispatch must keep the outer lock held').toBe(true);
      expect((await reconcile(engine, repo, outer)).ok).toBe(true);
      expect(existsSync(lockPathOf(repo))).toBe(false);
    });

  it('(e) fails closed when lock ownership/liveness cannot be determined (no fail-open reclaim)', async () => {
      const repo = initRepo(), lockPath = lockPathOf(repo);
      writeFileSync(lockPath, 'not-json');
      await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 300 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(/unknown owner \(fail-closed\)/);
      expect(existsSync(lockPath)).toBe(true);
    });

  it('(f) W100: a foreign holder that releases mid-wait is picked up (queues instead of failing immediately)', async () => {
      const repo = initRepo(), lockPath = lockPathOf(repo);
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() }));
      const timer = setTimeout(() => rmSync(lockPath, { force: true }), 250);
      try {
        const engine = new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 5_000, dispatchLockStaleMs: 60_000 });
        const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
        expect(snapshot.repoRoot).toBeTruthy();
        expect((await reconcile(engine, repo, snapshot)).ok).toBe(true);
        expect(existsSync(lockPath)).toBe(false);
      } finally { clearTimeout(timer); }
    });

  it('(g) W100: a live same-host holder whose heartbeat went stale is reclaimed (hang recovery)', async () => {
      const repo = initRepo(), lockPath = lockPathOf(repo);
      // host 字段留空 = 旧格式锁，按同机处理；at 已过期 → 判定挂死并回收。
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() - 60_000 }));
      const engine = new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 5_000, dispatchLockStaleMs: 1_000 });
      const started = Date.now();
      const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
      expect(snapshot.repoRoot).toBeTruthy();
      expect(Date.now() - started, 'stale-lock reclaim must not wait for the full budget').toBeLessThan(5_000);
      expect((await reconcile(engine, repo, snapshot)).ok).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    });

  it('(h) W100: a remote-host holder is never reclaimed by stale heartbeat (cross-machine safety)', async () => {
      const repo = initRepo(), lockPath = lockPathOf(repo);
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() - 60_000, host: 'remote-host-id' }));
      await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 400, dispatchLockStaleMs: 1_000 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(/live process .*remote host/);
      expect(existsSync(lockPath), 'a remote-host lock must never be reclaimed locally').toBe(true);
    });

});
