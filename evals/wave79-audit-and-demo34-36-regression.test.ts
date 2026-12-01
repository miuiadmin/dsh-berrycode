import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { BerrycodeGuardExt, WriteIntent } from '../packages/core/src/index.js';
import {
  canonWs,
  ControlPlaneTamperedError,
  extractPublicExports,
  GitWorkspaceEngine,
  listDirtyPaths,
  parseArchManifest,
  runArchFitnessCheck,
  runDiffGuard,
  SqliteStateStore,
} from '../packages/engines/src/index.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  evaluateToolGuard,
  evaluateToolPreExecute,
  executeBerryCommand,
  type DshToolExecution,
} from '../packages/dsh-host/src/index.js';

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
      GIT_AUTHOR_NAME: 'Wave79 Test',
      GIT_AUTHOR_EMAIL: 'wave79@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave79 Test',
      GIT_COMMITTER_EMAIL: 'wave79@berrycode.local',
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

describe('Wave 79 Audit Findings (W79-01..04) & Demos #34-#36 Regression Suite', () => {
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
});
