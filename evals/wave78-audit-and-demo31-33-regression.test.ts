import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BerrycodeGuardExt, WriteIntent } from '../packages/core/src/index.js';
import {
  computeTestClosureHashes,
  GitWorkspaceEngine,
  listDirtyPaths,
  runArchFitnessCheck,
  RunLockedError,
  runNativeAnalyzers,
  SqliteStateStore,
} from '../packages/engines/src/index.js';
import {
  attachFirewallPostExecBridge,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  evaluateToolGuard,
  evaluateToolPreExecute,
  type DshContext,
  type DshPreExecuteDecision,
  type DshToolExecution,
  type DshToolGuardDecision,
} from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_JS = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave78 Test',
      GIT_AUTHOR_EMAIL: 'wave78@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave78 Test',
      GIT_COMMITTER_EMAIL: 'wave78@berrycode.local',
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

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 78 Audit Findings (W78-1) & Demos #31-#33 Regression Suite', () => {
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

    // 1. Tier-1 (no active run): read & write on ~/\/../.ssh/id_rsa and ~/\/../.dsh/berrycode/state.db MUST block R1!
    const t1State = new BerrycodeRuntimeState();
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
    const lockRes = await tools.get('berry_plan')!.execute({
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-GW', kind: 'REQ', statement: 'Run go.work tests' }],
      units: [{
        unitId: 'u-gw', kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'gw',
        reqIds: ['REQ-GW'], dependsOn: [], allowedWriteGlobs: ['**'],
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

  it('Demo #33: packed linked worktree uses HEAD git-grep fast-path in arch-fitness, submodule meta cache updates on HEAD change, and tscRepoDigest invalidates on submodule edit', async () => {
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

    // Install local tsc shim in mainRepo/node_modules/.bin/tsc
    mkdirSync(join(mainRepo, 'node_modules', '.bin'), { recursive: true });
    const shimPath = join(mainRepo, 'node_modules', '.bin', 'tsc');
    writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${TSC_JS}" "$@"\n`, 'utf8');
    chmodSync(shimPath, 0o755);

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

    // 3. tscRepoDigest caches clean run AND invalidates when a file inside 160000 submodule changes!
    const rep1 = await runNativeAnalyzers(mainRepo, ['src/low/a.ts']);
    expect(rep1.ok, JSON.stringify(rep1.findings)).toBe(true);
    expect(existsSync(join(mainRepo, 'vendor/spec/.git'))).toBe(true);

    // Repeat clean run hits cache cleanly
    const rep2 = await runNativeAnalyzers(mainRepo, ['src/low/a.ts']);
    expect(rep2.ok).toBe(true);

    // Introduce a real TS type error inside the 160000 submodule -> cache MUST invalidate and catch TS2322!
    writeFileSync(join(mainRepo, 'vendor/spec/schema.ts'), 'export const SCHEMA_VER: number = "broken";\n');
    const rep3 = await runNativeAnalyzers(mainRepo, ['src/low/a.ts']);
    expect(rep3.ok).toBe(false);
    expect(rep3.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);

    // Restore submodule -> passes again
    writeFileSync(join(mainRepo, 'vendor/spec/schema.ts'), 'export const SCHEMA_VER: number = 1;\n');
    const rep4 = await runNativeAnalyzers(mainRepo, ['src/low/a.ts']);
    expect(rep4.ok).toBe(true);
  }, Math.round(harnessBudget(60000)));
});
