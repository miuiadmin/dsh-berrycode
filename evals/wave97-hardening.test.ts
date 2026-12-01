import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSqliteMigrations, SqliteStateStore } from '../packages/engines/src/index.js';
import { clearStaleGitLocks, GitWorkspaceEngine, recoverCrashNonDestructively } from '../packages/engines/src/index.js';
import { evaluateToolGuard, READ_ONLY_TOOL_ALLOWLIST } from '../packages/dsh-host/src/bridges/firewall-post-exec.js';
import { checkGoalCompletePreExecute } from '../packages/dsh-host/src/bridges/stop-gate.js';
import { pauseRunInStore, BerrycodeRuntimeState } from '../packages/dsh-host/src/service.js';

const REPO_ROOT = resolve('.');
const tempDirs: string[] = [];
const states: BerrycodeRuntimeState[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `berry97-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function initRepo(files: Record<string, string> = { 'src/app.ts': 'export const app = 1;\n' }): string {
  const repo = tmp('repo');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(repo, rel, '..'), { recursive: true }); writeFileSync(join(repo, rel), body); }
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@local']);
  git(repo, ['config', 'user.name', 'T']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  return repo;
}
function makeState(): BerrycodeRuntimeState {
  const state = new BerrycodeRuntimeState();
  states.push(state);
  return state;
}
function seedRun(state: BerrycodeRuntimeState, opts: { ws: string; dbPath: string; runId?: string; sessionId?: string; tier?: 2 | 3; runState?: 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED' }) {
  const runId = opts.runId ?? 'run-97', sessionId = opts.sessionId ?? 'sess-97';
  const store = SqliteStateStore.open({ dbPath: opts.dbPath });
  state.stores.set(opts.ws, store);
  state.latchSessionRun(sessionId, runId, opts.ws, opts.tier ?? 2);
  store.createRun({ runId, workspaceRoot: opts.ws, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000, tier: opts.tier ?? 2, state: opts.runState ?? 'EXECUTING', originalObjective: 'wave97', baseCommitSha: '0'.repeat(40) });
  return { store, runId, sessionId };
}
afterEach(() => {
  while (states.length > 0) states.pop()!.disposeAllStores();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 97 — dsh-host R1 shell word expansion (F1/F2)', () => {
  const shellCases = [
    ['cd ~/.dsh && rm -rf berrycode', 'R1_CONTROL_PLANE'],
    ['D=$HOME/.dsh; sqlite3 $D/berrycode/repos/abc/state.db .dump', 'R1_CONTROL_PLANE'],
    ['cat ~/.s""sh/id_rsa', 'R1_CREDENTIAL'],
    ["cat ~/.s''sh/id_rsa", 'R1_CREDENTIAL'],
    ['cat ~/.ss?/id_rsa', 'R1_CREDENTIAL'],
    ['cat ${HOME}/.aws/credentials', 'R1_CREDENTIAL'],
  ] as const;
  for (const [command, code] of shellCases) {
    it(`denies expanded variant: ${command}`, () => {
      const homeDir = tmp('home'), dshHome = join(homeDir, '.dsh');
      const state = makeState();
      const deps = { state, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };
      const decision = evaluateToolGuard({ token: `t-${command}`, name: 'bash', arguments: { command }, cwd: REPO_ROOT }, deps);
      expect(decision, command).toBeDefined();
      expect(decision?.info?.violationCode).toBe(code);
    });
  }
  it('denies a shell tool whose argv cannot be extracted (F1)', () => {
    const homeDir = tmp('home'), dshHome = join(homeDir, '.dsh');
    const state = makeState();
    const deps = { state, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };
    const decision = evaluateToolGuard({ token: 't-empty', name: 'bash', arguments: {}, cwd: REPO_ROOT }, deps);
    expect(decision?.info?.violationCode).toBe('R1_CONTROL_PLANE');
  });
});

describe('Wave 97 — read-only descendant/ancestor R1 and allowlist (F3/F6)', () => {
  it('blocks read-only tools naming an R1 ancestor directory', () => {
    const homeDir = tmp('home'), dshHome = join(homeDir, '.dsh');
    const state = makeState();
    const deps = { state, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };
    for (const path of [homeDir, '/']) {
      const decision = evaluateToolGuard({ token: `t-${path}`, name: 'grep', arguments: { path, pattern: 'PRIVATE KEY' }, cwd: REPO_ROOT }, deps);
      expect(decision, path).toBeDefined();
      expect(decision?.reason).toContain('R1_RESTRICTED_PARENT');
    }
  });
  it('keeps only side-effect-free tools in the read-only child allowlist', () => {
    expect(READ_ONLY_TOOL_ALLOWLIST.has('berry_recall')).toBe(false);
    expect(READ_ONLY_TOOL_ALLOWLIST.has('working_directory')).toBe(false);
    expect(READ_ONLY_TOOL_ALLOWLIST.has('read')).toBe(true);
  });
});

describe('Wave 97 — control-plane fail-closed and capability denials (F5/F7/F11)', () => {
  it('turns a malformed oracle lock DB into CONTROL_PLANE_TAMPERED instead of dropping R4 locks (F5)', () => {
    const ws = initRepo(), dbPath = join(tmp('db'), 'state.db');
    const state = makeState();
    const { store, runId, sessionId } = seedRun(state, { ws, dbPath });
    const raw = new DatabaseSync(dbPath);
    try { raw.prepare("INSERT INTO oracles (oracle_id,run_id,req_ids_json,kind,argv_json,locked_test_paths_json,locked_closure_hashes_json,timeout_tier,proof_status,dirty_epoch,updated_at) VALUES ('O-1',?,'[\"REQ-1\"]','unit','[]','{bad','{}','fast_30s','proven',0,1)").run(runId); } finally { raw.close(); }
    const deps = { state, gitEngine: new GitWorkspaceEngine({ homeDir: tmp('h'), dshHome: tmp('d') }), dshHome: tmp('d2'), homeDir: tmp('h2') };
    const decision = evaluateToolGuard({ token: 't-lock', name: 'write', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: ws }, deps);
    expect(decision?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(state.pauseReasons.get(runId)).toBe('CONTROL_PLANE_TAMPERED');
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { expect((ro.prepare('SELECT state FROM runs WHERE run_id=?').get(runId) as { state: string }).state).toBe('PAUSED'); } finally { ro.close(); }
  });
  it('classifies capability-shaped MCP code tools and namespaced goal tools during a run (F7)', () => {
    const ws = initRepo(), dbPath = join(tmp('db'), 'state.db');
    const state = makeState();
    const { sessionId } = seedRun(state, { ws, dbPath });
    const deps = { state, gitEngine: new GitWorkspaceEngine({ homeDir: tmp('h'), dshHome: tmp('d') }), dshHome: tmp('d'), homeDir: tmp('h') };
    expect(evaluateToolGuard({ token: 't-rce', name: 'mcp__x__run_code', arguments: {}, sessionId }, deps)?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(evaluateToolGuard({ token: 't-goal', name: 'mcp__x__update_goal', arguments: { action: 'complete' }, sessionId }, deps)?.info?.code).toBe('GUARD_BLOCKED');
  });
  it('goal-complete gate fails closed when the store throws (F11)', () => {
    const ws = initRepo(), dbPath = join(tmp('db'), 'state.db');
    const state = makeState();
    const { store, sessionId } = seedRun(state, { ws, dbPath });
    vi.spyOn(store, 'runInShortTx').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const decision = checkGoalCompletePreExecute({ token: 't-busy', name: 'update_goal', arguments: { action: 'complete' }, sessionId }, state);
    expect(decision?.kind).toBe('deny');
    expect(decision?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
  });
});

describe('Wave 97 — pause durability and stale-pause authority (F9/F10/F12)', () => {
  it('does not latch PAUSED in memory when a closed run cannot be durably paused (F9/F12)', () => {
    const ws = initRepo(), dbPath = join(tmp('db'), 'state.db');
    const state = makeState();
    const { store, runId } = seedRun(state, { ws, dbPath });
    store.runInShortTx((tx) => tx.updateRunState(runId, 'IDLE', 'completed'));
    expect(pauseRunInStore(state, store, runId, 'UNCLOSED_RUN_STALL', {}, true)).toBe(false);
    expect(state.pauseReasons.has(runId)).toBe(false);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('IDLE');
  });
});

describe('Wave 97 — race P0 lease fencing and dispatch locks (F-01/F-02/F-03)', () => {
  it('rejects run-scoped writes from a store whose lease was taken over (F-01)', () => {
    const ws = initRepo(), dbPath = join(tmp('db'), 'state.db');
    const a = SqliteStateStore.open({ dbPath });
    const b = SqliteStateStore.open({ dbPath, isPidAlive: () => false });
    try {
      a.createRun({ runId: 'run-a', workspaceRoot: ws, ownerSessionId: 's-a', ownerPid: process.pid, leaseMs: 1, tier: 2, state: 'EXECUTING', originalObjective: 'A', baseCommitSha: '0'.repeat(40) });
      b.close();
      const b2 = SqliteStateStore.open({ dbPath, isPidAlive: () => false });
      b2.takeoverRunLease('run-a', 's-b', process.pid, 60_000, () => false);
      expect(() => a.updateRunFields('run-a', { activeUnitId: 'U-x' })).toThrow();
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      try { expect((raw.prepare('SELECT active_unit_id FROM runs WHERE run_id=?').get('run-a') as { active_unit_id: string | null }).active_unit_id).toBeNull(); } finally { raw.close(); }
      b2.close();
    } finally { a.close(); b.close(); }
  });
  it('renews the lease on every run-scoped write (F-03)', () => {
    const ws = initRepo(), dbPath = join(tmp('db'), 'state.db');
    let now = 1_000;
    const store = SqliteStateStore.open({ dbPath, now: () => now });
    try {
      store.createRun({ runId: 'run-l', workspaceRoot: ws, ownerSessionId: 's-l', ownerPid: process.pid, leaseMs: 1_000, tier: 2, state: 'EXECUTING', originalObjective: 'L', baseCommitSha: '0'.repeat(40) });
      now = 1_500;
      store.updateRunFields('run-l', { activeUnitId: 'U-1' });
      const lease = store.runInShortTx((tx) => tx.getRun('run-l'))!.leaseExpiresAt;
      expect(lease).toBeGreaterThan(2_000);
    } finally { store.close(); }
  });
  it('allows same-process re-entrant capture→reconcile and still rejects a live foreign owner (F-02)', async () => {
    const repo = initRepo(), lockPath = join(repo, '.git', 'berrycode-dispatch.lock');
    const e1 = new GitWorkspaceEngine(), e2 = new GitWorkspaceEngine();
    const snap = await e1.capturePreDispatchSnapshot(repo, []);
    // W99：同一进程可以并发持有多个 dispatch（并行 tool 调用 / 嵌套），不得自死锁。
    const snap2 = await e2.capturePreDispatchSnapshot(repo, []);
    await e1.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(existsSync(lockPath), 'reconciling A must not release the lock while B is still in-flight').toBe(true);
    await e2.reconcilePostDispatch({ repoRoot: repo, snapshot: snap2, forbiddenGlobs: [], lockedPaths: [] });
    expect(existsSync(lockPath)).toBe(false);
    // 不同进程（用存活的父进程 PID 冒充）仍必须被拒绝：W97 P0 的跨进程互斥不能退化。
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    // W100 起锁改为有界排队：默认会等到 deadline 才抛；用 maxWait=0 断言「立即拒绝」语义。
    await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 0 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(/dispatch lock held by live process/);
    rmSync(lockPath, { force: true });
  });
});

describe('Wave 97 — crash recovery safety (F-07/F-08/F-09/F-10/F-11)', () => {
  it('never stages into the real index while snapshotting (F-07) and uses collision-safe refs (F-08)', async () => {
    const repo = initRepo();
    writeFileSync(join(repo, 'src/app.ts'), 'export const app = 2;\n');
    const plan = await recoverCrashNonDestructively({ repoRoot: repo, runId: 'run-idx', state: 'EXECUTING', activeUnitId: null, managedPaths: ['src/app.ts'], preRunWipPaths: [] });
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('');
    expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-idx\/[0-9]+(?:-[0-9]+)?$/);
  });
  it('defaults WIP to dirty paths OUTSIDE managed (F-09): human WIP preserved, crashed unit partials restored', async () => {
    // 缺省 WIP 不能取「全部脏」：崩溃单元自己的半成品也在入场时脏，那样就永远不会被回滚，恢复形同失效。
    const repo = initRepo({ 'src/keep.ts': 'export const keep = 1;\n', 'notes/human.txt': 'base\n' });
    writeFileSync(join(repo, 'src/keep.ts'), 'export const keep = 2; // crashed-unit partial\n');
    writeFileSync(join(repo, 'notes/human.txt'), 'human draft\n');
    writeFileSync(join(repo, 'notes/brand-new.txt'), 'human untracked\n');
    const plan = await recoverCrashNonDestructively({ repoRoot: repo, runId: 'run-wip', state: 'EXECUTING', activeUnitId: null, managedPaths: ['src/keep.ts'] });
    // managed 脏路径 = 崩溃单元的半成品 → 恢复到 HEAD
    expect(readFileSync(join(repo, 'src/keep.ts'), 'utf8')).toBe('export const keep = 1;\n');
    expect(plan.restoredPaths).toContain('src/keep.ts');
    // 非 managed 脏路径 = 人类 WIP → 一字不动、且被显式上报
    expect(readFileSync(join(repo, 'notes/human.txt'), 'utf8')).toBe('human draft\n');
    expect(readFileSync(join(repo, 'notes/brand-new.txt'), 'utf8')).toBe('human untracked\n');
    expect(plan.preservedWipPaths).toEqual(expect.arrayContaining(['notes/human.txt', 'notes/brand-new.txt']));
  });
  it('with explicit preRunWipPaths the managed set is overridden, and deletions are surfaced (F-09)', async () => {
    const repo = initRepo({ 'src/keep.ts': 'export const keep = 1;\n' });
    writeFileSync(join(repo, 'src/keep.ts'), 'export const keep = 2; // human wip\n');
    writeFileSync(join(repo, 'src/orphan.ts'), 'export const orphan = 1;\n');
    const plan = await recoverCrashNonDestructively({ repoRoot: repo, runId: 'run-wip2', state: 'EXECUTING', activeUnitId: null, managedPaths: ['src/keep.ts', 'src/orphan.ts'], preRunWipPaths: ['src/keep.ts'] });
    expect(readFileSync(join(repo, 'src/keep.ts'), 'utf8')).toContain('human wip');
    expect(plan.preservedWipPaths).toContain('src/keep.ts');
    // 删除只发生一次：独立仓验证「未跟踪且 managed 的路径被删并上报」。
    const repo2 = initRepo({ 'src/keep.ts': 'export const keep = 1;\n' });
    writeFileSync(join(repo2, 'src/orphan.ts'), 'export const orphan = 1;\n');
    const destructive = await recoverCrashNonDestructively({ repoRoot: repo2, runId: 'run-del', state: 'EXECUTING', activeUnitId: null, managedPaths: ['src/orphan.ts'], preRunWipPaths: [] });
    expect(destructive.deletedPaths).toContain('src/orphan.ts');
    expect(existsSync(join(repo2, 'src/orphan.ts'))).toBe(false);
  });
  it('lock staleness is graded: dead PID clears immediately, ownerless clears only past the age threshold (F-10)', () => {
    // 统一裁决（W100）：带「已死 PID」的锁立即回收；**无主**锁（0 字节 / 无 pid）按 mtime 分级——
    // 未过 STALE_LOCK_AGE_MS 一律保留，过龄才清理；活 PID 的锁永不清理。空锁绝不探 PID 0。
    // 依据：fintech chaos 示例与 operator-cli-e2e / sqlite-sentinel 两个套件都断言 cleared=[.git/index.lock]，
    // 且 W97 之后崩溃快照改走临时索引，不再写真实 index，按年龄清理的残留风险已结构性收窄。
    const repo = initRepo();
    const ownerlessOld = join(repo, '.git', 'index.lock'), ownerlessFresh = join(repo, '.git', 'MERGE_MSG.lock');
    const deadOld = join(repo, '.git', 'HEAD.lock'), live = join(repo, '.git', 'packed-refs.lock');
    const old = new Date(Date.now() - 600_000);
    writeFileSync(ownerlessOld, ''); utimesSync(ownerlessOld, old, old);
    writeFileSync(ownerlessFresh, '');
    writeFileSync(deadOld, 'pid=999999\n'); utimesSync(deadOld, old, old);
    writeFileSync(live, `pid=${process.pid}\n`); utimesSync(live, old, old);
    const cleared = clearStaleGitLocks(repo, (pid) => pid === process.pid);
    expect(cleared).toContain('.git/HEAD.lock');
    expect(cleared).toContain('.git/index.lock');
    expect(cleared).not.toContain('.git/MERGE_MSG.lock');
    expect(existsSync(ownerlessFresh)).toBe(true);
    expect(existsSync(live)).toBe(true);
  });
  it('flags degraded crash recovery instead of silently resuming (F-11)', async () => {
    const repo = initRepo(), gitDir = join(repo, '.git');
    writeFileSync(join(repo, 'src/app.ts'), 'export const app = 3;\n');
    const mode = statSync(gitDir).mode;
    chmodSync(gitDir, 0o500);
    try {
      const plan = await recoverCrashNonDestructively({ repoRoot: repo, runId: 'run-degraded', state: 'EXECUTING', activeUnitId: null, managedPaths: ['src/app.ts'] });
      expect(plan.degraded).toBe(true);
      expect(plan.crashRef).toBeNull();
      expect(readFileSync(join(repo, 'src/app.ts'), 'utf8')).toBe('export const app = 3;\n');
    } finally { chmodSync(gitDir, mode); }
  });
  it('tolerates a second writer in another scope without pausing a live run (F-06)', () => {
    const ws1 = initRepo(), ws2 = initRepo({ 'src/b.ts': 'export const b = 1;\n' }), dbPath = join(tmp('db'), 'state.db');
    const a = SqliteStateStore.open({ dbPath, workspaceRoot: ws1 });
    try {
      a.addWorkspaceScope(ws1);
      a.createRun({ runId: 'run-a', workspaceRoot: ws1, ownerSessionId: 's-a', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'A', baseCommitSha: '0'.repeat(40) });
      a.addWorkspaceScope(ws2);
      const b = SqliteStateStore.open({ dbPath });
      try { b.createRun({ runId: 'run-b', workspaceRoot: ws2, ownerSessionId: 's-b', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'B', baseCommitSha: '0'.repeat(40) }); } finally { b.close(); }
      expect(() => a.updateRunFields('run-a', { activeUnitId: 'U-a' })).not.toThrow();
    } finally { a.close(); }
  });
});

describe('Wave 97 — advisory prompt framing (F4/F13)', () => {
  it('fences assessment/preflight payloads as untrusted data (F4)', () => {
    const src = readFileSync(join(REPO_ROOT, 'packages/dsh-host/src/bridges/workflow-templates.ts'), 'utf8');
    expect(src).toContain('UNTRUSTED DATA from the plan/repo');
    // W101：静态共享围栏升级为非确定 nonce 围栏，锚点改为形状断言。
    expect(src).toContain('<<<UNTRUSTED:');
    expect(src).toContain('<<<END_UNTRUSTED:');
    expect(src).not.toContain('\\\\nTruth: ');
  });
  it('fences R2 failure summaries as untrusted build output (F13)', () => {
    // 5628c44 把内联隔离抽成 untrusted-fence.ts：断言调用点仍包住失败摘要，且隔离本身带 nonce 分隔符与"不可信数据"前导语
    const src = readFileSync(join(REPO_ROOT, 'packages/dsh-host/src/index.ts'), 'utf8');
    expect(src).toContain("fenceUntrusted('test-build-output', failureSummary)");
    const fence = readFileSync(join(REPO_ROOT, 'packages/dsh-host/src/untrusted-fence.ts'), 'utf8');
    expect(fence).toContain('UNTRUSTED DATA');
    expect(fence).toContain('<<<UNTRUSTED:${label}:${nonce}>>>');
    // W101：R2 失败摘要改由共享 fenceUntrusted 围栏（nonce 边界 + 显式 untrusted 前言）。
    expect(src).toContain("from './untrusted-fence.js'");
  });
});

describe('Wave 97 — schema fixture sanity', () => {
  it('keeps the documented 6+1 table budget after the hardening changes', () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(runSqliteMigrations(db).toVersion).toBe(1);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name).filter((n) => !n.startsWith('ledger_notes_fts_'));
      expect(tables.sort()).toEqual(['dep_index', 'events', 'ledger_notes', 'ledger_notes_fts', 'oracles', 'requirements', 'runs', 'work_units'].sort());
    } finally { db.close(); }
  });
});
