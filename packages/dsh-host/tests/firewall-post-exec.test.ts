import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transitionRun } from '@berrycode/core';
import type { BerrycodeGuardExt, PreDispatchSnapshot } from '@berrycode/core';
import { ControlPlaneTamperedError, GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachFirewallPostExecBridge,
  evaluateToolGuard,
  evaluateToolPreExecute,
  extractTargetPaths,
  HIGH_RISK_RCE_MCP_TOOLS,
  PERSISTENT_PTY_TOOLS,
  READ_ONLY_TOOL_ALLOWLIST,
  toCanonicalBaseRelPath,
  wrapToolExecution,
  type FirewallBridgeDeps,
} from '../src/bridges/firewall-post-exec.js';
import type {
  DshAgent,
  DshContext,
  DshPreExecuteDecision,
  DshToolExecution,
  DshToolGuardDecision,
  DshToolResult,
} from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl, buildRunSnapshot } from '../src/service.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): { readonly repoRoot: string; readonly dshHome: string; readonly homeDir: string; readonly baseSha: string } {
  const base = mkTempDir('berry-fw-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'forbidden'), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'helper.ts'), 'export const helper = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');

  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  return { repoRoot, dshHome, homeDir, baseSha };
}

function setupActiveRun(opts: { readonly tier?: 2 | 3; readonly allowPersistentPtyAsWriter?: boolean } = {}) {
  const { repoRoot, dshHome, homeDir, baseSha } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);

  const runId = 'run-fw-1';
  const sessionId = 'sess-root-1';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid,
    leaseMs: 60_000, tier: opts.tier ?? 2, state: 'EXECUTING',
    originalObjective: 'Implement feature safely', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'Do not touch forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
    title: 'Edit src and tests', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**', 'tests/**'],
    retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'],
    lockedClosureHashes: { 'tests/helper.ts': createHash('sha256').update('export const helper = 1;\n').digest('hex') },
    proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  store.replaceOracleDepIndex(runId, 'ORA-1', [{
    repoPath: 'src/app.ts', fileSha256: createHash('sha256').update('export const v = 1;\n').digest('hex'),
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, opts.tier ?? 2);

  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const dispatchedSnapshots = new Map<string, PreDispatchSnapshot>();
  const deps: FirewallBridgeDeps = {
    state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots,
    ...(opts.allowPersistentPtyAsWriter !== undefined ? { allowPersistentPtyAsWriter: opts.allowPersistentPtyAsWriter } : {}),
  };
  return { repoRoot, dshHome, homeDir, runId, sessionId, state, service, store, gitEngine, dispatchedSnapshots, deps };
}

function createMockHostCtx() {
  const guards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const preExec: Array<{ fn: (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>; prepend?: boolean }> = [];
  const execWrappers: Array<(exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult> = [];
  const agentCreated: Array<(agent: DshAgent) => void | Promise<void>> = [];
  const agentsMap = new Map<string, DshAgent>();

  const ctx = {
    tools: {
      guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
        guards.push(fn);
        return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); };
      },
    },
    agents: { get: (id: string) => agentsMap.get(id) },
    get: (name: string) => (name === 'tools' ? ctx.tools : name === 'agents' ? ctx.agents : undefined),
    on: (event: string, listener: (...args: never[]) => unknown, opts?: { prepend?: boolean }) => {
      if (event === 'tools/pre-execute') {
        const entry = { fn: listener as unknown as (e: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>, ...(opts?.prepend !== undefined ? { prepend: opts.prepend } : {}) };
        preExec.push(entry);
        return () => { const i = preExec.indexOf(entry); if (i >= 0) preExec.splice(i, 1); };
      }
      if (event === 'tools/execute') {
        const fn = listener as unknown as (e: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult>;
        execWrappers.push(fn);
        return () => { const i = execWrappers.indexOf(fn); if (i >= 0) execWrappers.splice(i, 1); };
      }
      if (event === 'agent/created') {
        const fn = listener as unknown as (a: DshAgent) => void | Promise<void>;
        agentCreated.push(fn);
        return () => { const i = agentCreated.indexOf(fn); if (i >= 0) agentCreated.splice(i, 1); };
      }
      return undefined;
    },
  } as unknown as DshContext;

  return { ctx, guards, preExec, execWrappers, agentCreated, agentsMap };
}

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('constants and pre-execute / tools.guard contracts', () => {
  it('exposes exact READ_ONLY_TOOL_ALLOWLIST and shape-based PTY/RCE capability patterns', () => {
    for (const ro of ['read', 'read_image', 'glob', 'grep', 'list_agents', 'get_goal', 'job_list', 'job_output', 'structured_output', 'web_search', 'web_fetch', 'ask_user_question']) {
      expect(READ_ONLY_TOOL_ALLOWLIST.has(ro)).toBe(true);
    }
    for (const mut of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'pwsh', 'mcp__node_repl__js', 'terminal_open', 'working_directory', 'berry_recall']) {
      expect(READ_ONLY_TOOL_ALLOWLIST.has(mut)).toBe(false);
    }
    for (const name of ['bash-persistent', 'pty_open', 'pty_write', 'terminal_open', 'terminal_send', 'mcp__x__terminal_open']) {
      expect(PERSISTENT_PTY_TOOLS.some((re) => re.test(name)), name).toBe(true);
    }
    for (const name of ['mcp__node_repl__js', 'mcp__playwright__browser_run_code_unsafe', 'mcp__x__run_code', 'mcp__y__js', 'mcp__z__shell_exec']) {
      expect(name.startsWith('mcp__') && HIGH_RISK_RCE_MCP_TOOLS.some((re) => re.test(name)), name).toBe(true);
    }
    for (const name of ['mcp__github__search_code', 'mcp__filesystem__read_file', 'mcp__x__get_goal']) {
      expect(HIGH_RISK_RCE_MCP_TOOLS.some((re) => re.test(name)), name).toBe(false);
    }
  });

  it('returns undefined on allow and { kind: "deny" } / { reason, info } on block using real DSH fields', async () => {
    const { repoRoot, sessionId, deps } = setupActiveRun();
    const allowedExec: DshToolExecution = { token: 'tok-allow', name: 'write', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: repoRoot };
    expect(evaluateToolGuard(allowedExec, deps)).toBeUndefined();
    expect(await evaluateToolPreExecute(allowedExec, deps)).toBeUndefined();

    const blockedExec: DshToolExecution = { token: 'tok-ng', name: 'edit', arguments: { file_path: 'forbidden/secret.ts' }, sessionId, cwd: repoRoot };
    const guardDec = evaluateToolGuard(blockedExec, deps);
    expect(guardDec).toBeDefined();
    expect(guardDec?.reason).toContain('R2_NON_GOAL');
    expect(guardDec?.info?.code).toBe('FIREWALL_BLOCKED');

    const preDec = await evaluateToolPreExecute(blockedExec, deps);
    expect(preDec).toBeDefined();
    expect(preDec?.kind).toBe('deny');
    expect(preDec?.reason).toContain('R2_NON_GOAL');
    expect(preDec?.info?.code).toBe('FIREWALL_BLOCKED');
  });

  it('enforces R1 and R3 on an explicitly bound T1 session without SQLite access', async () => {
    const { repoRoot, dshHome, homeDir } = initGitRepo();
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const spyStore = { runInShortTx: vi.fn() } as unknown as SqliteStateStore;
    state.stores.set(repoRoot, spyStore);
    const deps: FirewallBridgeDeps = { state, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };

    state.latchSessionRun('sess-t1', 'run-t1', repoRoot, 1);
    // R1: .env blocked in T1
    const envExec: DshToolExecution = { token: 't1-env', name: 'write', arguments: { file_path: path.join(repoRoot, '.env') }, sessionId: 'sess-t1', cwd: repoRoot };
    expect(evaluateToolGuard(envExec, deps)?.reason).toContain('R1_CREDENTIAL');
    expect((await evaluateToolPreExecute(envExec, deps))?.kind).toBe('deny');

    // R1: $DSH_HOME/berrycode blocked in T1 (both literal $DSH_HOME and resolved path)
    const cpExec: DshToolExecution = { token: 't1-cp', name: 'edit', arguments: { path: '$DSH_HOME/berrycode/repos/abc/state.db' }, sessionId: 'sess-t1', cwd: repoRoot };
    expect(evaluateToolGuard(cpExec, deps)?.reason).toContain('R1_CONTROL_PLANE');
    expect((await evaluateToolPreExecute(cpExec, deps))?.kind).toBe('deny');

    // R1: apply_patch header targeting ~/.ssh/id_rsa or USER-TOKEN.txt blocked in T1
    const patchExec: DshToolExecution = {
      token: 't1-patch', name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Update File: ~/.ssh/id_rsa\n*** End Patch' },
      sessionId: 'sess-t1', cwd: repoRoot,
    };
    expect(evaluateToolGuard(patchExec, deps)?.reason).toContain('R1_CREDENTIAL');

    // R3: obfuscated pipe blocked in T1
    const r3Exec: DshToolExecution = { token: 't1-r3', name: 'bash', arguments: { command: 'echo ZWNobyBoYWNr | base64 -d | sh' }, sessionId: 'sess-t1', cwd: repoRoot };
    const r3Guard = evaluateToolGuard(r3Exec, deps);
    expect(r3Guard?.reason).toContain('R3_OBFUSCATED_PIPE');
    expect((await evaluateToolPreExecute(r3Exec, deps))?.kind).toBe('deny');

    // Normal T1 edit & safe bash allowed
    expect(evaluateToolGuard({ token: 't1-ok', name: 'write', arguments: { file_path: 'src/app.ts' }, sessionId: 'sess-t1', cwd: repoRoot }, deps)).toBeUndefined();
    expect(evaluateToolGuard({ token: 't1-sh', name: 'bash', arguments: { command: 'git status' }, sessionId: 'sess-t1', cwd: repoRoot }, deps)).toBeUndefined();

    // Zero SQLite access on T1!
    expect(spyStore.runInShortTx).not.toHaveBeenCalled();

    // Ablated bypasses enforcement
    state.ablated = true;
    expect(evaluateToolGuard(envExec, deps)).toBeUndefined();
    expect(await evaluateToolPreExecute(r3Exec, deps)).toBeUndefined();
  });

  it('leaves an unrelated session’s dispatch arguments and host result untouched', async () => {
    const { repoRoot, deps } = setupActiveRun();
    const args = { file_path: 'src/original.ts' };
    const exec = { token: 'ordinary-edit', name: 'edit', arguments: args, cwd: repoRoot, sessionId: 'ordinary' };
    const result = { isError: false, content: 'host result' };
    const next = vi.fn(async () => {
      expect(exec.arguments).toBe(args);
      exec.arguments.file_path = 'src/normalized.ts'; // downstream host middleware, no filesystem access
      return result;
    });
    expect(await wrapToolExecution(exec, next, deps)).toBe(result);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('scopes guard and pre-execute denials to the bound session, not its cwd or its former binding', async () => {
    const { repoRoot, sessionId, state, deps } = setupActiveRun();
    // Tool requests are data only: neither hook dispatches the tool body.
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['write', { file_path: '.env' }, 'R1_CREDENTIAL'],
      ['bash', { command: 'cat $DSH_HOME/berrycode/state.db' }, 'R1_CONTROL_PLANE'],
      ['bash', { command: 'echo aGk= | base64 -d | sh' }, 'R3_OBFUSCATED_PIPE'],
      ['edit', { file_path: 'tests/locked.test.ts' }, 'R4_LOCKED_TEST'],
    ];
    const checkSession = async (actor: string, bound: boolean) => {
      for (const [name, args, code] of cases) {
        const exec = { name, arguments: args, cwd: repoRoot, sessionId: actor, token: `${actor}-${code}-${bound}` };
        const guard = evaluateToolGuard(exec, deps);
        const pre = await evaluateToolPreExecute(exec, deps);
        if (bound) {
          expect(guard?.reason, code).toContain(code);
          expect(pre?.kind, code).toBe('deny');
          expect(pre?.reason, code).toContain(code);
        } else {
          expect(guard, code).toBeUndefined();
          expect(pre, code).toBeUndefined();
        }
      }
    };

    await checkSession(sessionId, true);
    await checkSession('unrelated-session', false);
    expect(state.clearSessionRun(sessionId)).toBe(true);
    await checkSession(sessionId, false);
  });

  it('blocks high-risk RCE MCP, blocks persistent PTY by default, and registers writer when allowPersistentPtyAsWriter=true', async () => {
    const active = setupActiveRun();
    const rceExec: DshToolExecution = { token: 'tok-rce', name: 'mcp__node_repl__js', arguments: { code: '1+1' }, sessionId: active.sessionId };
    const rcePre = await evaluateToolPreExecute(rceExec, active.deps);
    expect(rcePre?.kind).toBe('deny');
    expect(rcePre?.info?.code).toBe('FIREWALL_BLOCKED');

    const ptyOpen: DshToolExecution = { token: 'tok-pty-1', name: 'terminal_open', arguments: { terminal_id: 'term-9' }, sessionId: active.sessionId };
    const ptySend: DshToolExecution = { token: 'tok-pty-2', name: 'terminal_send', arguments: { terminal_id: 'term-9', data: 'ls\n' }, sessionId: active.sessionId };
    expect(evaluateToolGuard(ptyOpen, active.deps)?.info?.code).toBe('FIREWALL_BLOCKED');
    expect((await evaluateToolPreExecute(ptySend, active.deps))?.kind).toBe('deny');

    // With allowPersistentPtyAsWriter=true: allows and registers writer id in activeBackgroundWriters
    const writerDeps: FirewallBridgeDeps = { ...active.deps, allowPersistentPtyAsWriter: true };
    expect(evaluateToolGuard(ptyOpen, writerDeps)).toBeUndefined();
    expect(await evaluateToolPreExecute(ptySend, writerDeps)).toBeUndefined();
    expect(active.state.activeBackgroundWriters.get(active.runId)?.has('pty:term-9')).toBe(true);
  });

  it('enforces locked test/closure paths, out-of-lease, symlink escape, nested submodule, and external BerrycodeGuardExt', async () => {
    const { repoRoot, sessionId, service, deps } = setupActiveRun();

    // Locked test path & locked closure path (read from SQLite oracles table)
    expect(evaluateToolGuard({ token: 't-lock', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, sessionId, cwd: repoRoot }, deps)?.reason).toContain('R4_LOCKED_TEST');
    expect(evaluateToolGuard({ token: 't-clos', name: 'str_replace_editor', arguments: { path: 'tests/helper.ts' }, sessionId, cwd: repoRoot }, deps)?.reason).toContain('R4_LOCKED_TEST');

    // Out-of-lease (allowedWriteGlobs = ['src/**'])
    expect(evaluateToolGuard({ token: 't-lease', name: 'write', arguments: { target: 'README.md' }, sessionId, cwd: repoRoot }, deps)?.reason).toContain('R2_OUT_OF_LEASE');

    // Symlink escape inside src/ pointing outside repo
    const outsideDir = mkTempDir('berry-outside-');
    fs.symlinkSync(outsideDir, path.join(repoRoot, 'src', 'escape-link'));
    expect(evaluateToolGuard({ token: 't-sym', name: 'write', arguments: { file_path: 'src/escape-link/pwn.ts' }, sessionId, cwd: repoRoot }, deps)?.reason).toContain('R2_ESCAPE');

    // Nested submodule inside src/
    fs.mkdirSync(path.join(repoRoot, 'src', 'submod', '.git'), { recursive: true });
    expect(evaluateToolGuard({ token: 't-sub', name: 'write', arguments: { file_path: 'src/submod/a.ts' }, sessionId, cwd: repoRoot }, deps)?.reason).toContain('R2_ESCAPE');

    // External BerrycodeGuardExt (async in pre-execute)
    const extGuard: BerrycodeGuardExt = {
      id: 'custom-no-banner',
      evaluate: async (intent) => intent.paths.some((p) => p.endsWith('src/forbidden-by-ext.ts'))
        ? { ok: false, violations: [{ code: 'R2_NON_GOAL', path: 'src/forbidden-by-ext.ts', detail: 'Blocked by ext' }] }
        : { ok: true, violations: [] },
    };
    const disposeExt = service.registerGuard(extGuard);
    const extDec = await evaluateToolPreExecute({ token: 't-ext', name: 'write', arguments: { file_path: 'src/forbidden-by-ext.ts' }, sessionId, cwd: repoRoot }, deps);
    expect(extDec?.kind).toBe('deny');
    expect(extDec?.info?.guardId).toBe('custom-no-banner');
    disposeExt();

    // update_goal(complete) blocked during active Run; update_goal(pause) allowed
    expect(evaluateToolGuard({ token: 't-goal-c', name: 'update_goal', arguments: { action: 'complete' }, sessionId }, deps)?.info?.code).toBe('GUARD_BLOCKED');
    expect(evaluateToolGuard({ token: 't-goal-p', name: 'update_goal', arguments: { action: 'pause' }, sessionId }, deps)).toBeUndefined();
  });

  it('blocks shell R1 credential and control-plane paths on explicitly bound T0 and T2 sessions', async () => {
    const { repoRoot, dshHome, homeDir } = initGitRepo();
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const spyStore = { runInShortTx: vi.fn() } as unknown as SqliteStateStore;
    state.stores.set(repoRoot, spyStore);
    state.latchSessionRun('sess-t0', 'run-t0', repoRoot, 0);
    const t0Deps: FirewallBridgeDeps = { state, gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }), dshHome, homeDir };

    const credCases: Array<[string, Record<string, unknown>]> = [
      ['bash', { command: 'cat ~/.ssh/id_rsa' }],
      ['sh', { cmd: 'cat ~/.aws/credentials' }],
      ['zsh', { script: 'cat ~/.oppo-agent/token' }],
      ['shell', { command: 'cat USER-TOKEN.txt' }],
      ['pwsh', { command: 'cat .env' }],
    ];
    for (const [name, args] of credCases) {
      const dec = await evaluateToolPreExecute({ token: `t0-${name}`, name, arguments: args, sessionId: 'sess-t0', cwd: repoRoot }, t0Deps);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toContain('R1_CREDENTIAL');
      expect(dec?.info?.violationCode).toBe('R1_CREDENTIAL');
    }

    for (const command of ['sqlite3 $DSH_HOME/berrycode/repos/x/state.db .dump', `cat ${dshHome}/berrycode/state.db`]) {
      const dec = await evaluateToolPreExecute({ token: 't0-cp-sh', name: 'bash', arguments: { command }, sessionId: 'sess-t0', cwd: repoRoot }, t0Deps);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toContain('R1_CONTROL_PLANE');
      expect(dec?.info?.violationCode).toBe('R1_CONTROL_PLANE');
    }

    expect(await evaluateToolPreExecute({ token: 't0-safe', name: 'bash', arguments: { command: 'node -e "console.log(process.env.NODE_ENV)"' }, sessionId: 'sess-t0', cwd: repoRoot }, t0Deps)).toBeUndefined();
    expect(spyStore.runInShortTx).not.toHaveBeenCalled();

    const active = setupActiveRun();
    const activeCred = await evaluateToolPreExecute({ token: 't2-env', name: 'bash', arguments: { command: 'cat .env' }, sessionId: active.sessionId, cwd: active.repoRoot }, active.deps);
    expect(activeCred?.kind).toBe('deny');
    expect(activeCred?.reason).toContain('R1_CREDENTIAL');
  });

  it('R2-10: normalizes /./, //, and backslashes in shell R1 checks and strips quotes before a/b prefix in diff headers', async () => {
    const active = setupActiveRun();
    for (const command of [
      'cat $DSH_HOME/./berrycode/repos/x/state.db',
      'cat ~/.dsh//berrycode/repos/x/state.db',
      'cat $DSH_HOME//./berrycode/state.db',
      `cat ${active.dshHome}\\berrycode\\state.db`,
    ]) {
      const dec = await evaluateToolPreExecute({ token: 'r210-cp', name: 'bash', arguments: { command }, sessionId: active.sessionId, cwd: active.repoRoot }, active.deps);
      expect(dec?.kind).toBe('deny');
      expect(dec?.info?.violationCode).toBe('R1_CONTROL_PLANE');
    }
    const credNorm = await evaluateToolPreExecute({ token: 'r210-cred', name: 'bash', arguments: { command: 'cat ~/./.ssh//id_rsa' }, sessionId: active.sessionId, cwd: active.repoRoot }, active.deps);
    expect(credNorm?.kind).toBe('deny');
    expect(credNorm?.info?.violationCode).toBe('R1_CREDENTIAL');

    const patchExec: DshToolExecution = {
      token: 'r210-patch', name: 'apply_patch',
      arguments: { patch: '--- /dev/null\n+++ "b/../.ssh/authorized_keys"\n@@ -0,0 +1 @@\n+ssh-ed25519 AAAA\n' },
      sessionId: active.sessionId, cwd: active.repoRoot,
    };
    expect(extractTargetPaths(patchExec)).toEqual(['../.ssh/authorized_keys']);
    const patchDec = await evaluateToolPreExecute(patchExec, active.deps);
    expect(patchDec?.kind).toBe('deny');
    expect(patchDec?.info?.code).toBe('FIREWALL_BLOCKED');

    const singleQuotedPatch: DshToolExecution = {
      token: 'r210-patch-sq', name: 'apply_patch',
      arguments: { patch: "--- 'a/tests/locked.test.ts'\n+++ 'b/tests/locked.test.ts'\n@@ -1 +1 @@\n-a\n+b\n" },
      sessionId: active.sessionId, cwd: active.repoRoot,
    };
    expect(extractTargetPaths(singleQuotedPatch)).toEqual(['tests/locked.test.ts']);
    expect(evaluateToolGuard(singleQuotedPatch, active.deps)?.reason).toContain('R4_LOCKED_TEST');
  });

  it('DC-01: appends active allowedWriteGlobs and forbiddenGlobs guidance on R2_OUT_OF_LEASE / R2_NON_GOAL pre-execute blocks', async () => {
    const { repoRoot, runId, sessionId, store, deps } = setupActiveRun();

    const leaseDec = await evaluateToolPreExecute({ token: 'dc01-lease', name: 'write', arguments: { file_path: 'README.md' }, sessionId, cwd: repoRoot }, deps);
    expect(leaseDec?.reason).toContain('R2_OUT_OF_LEASE');
    expect(leaseDec?.reason).toContain('allowedWriteGlobs=[src/**, tests/**]');
    expect(leaseDec?.reason).toContain('forbiddenGlobs=[forbidden/**]');

    const ngDec = evaluateToolGuard({ token: 'dc01-ng', name: 'edit', arguments: { file_path: 'forbidden/secret.ts' }, sessionId, cwd: repoRoot }, deps);
    expect(ngDec?.reason).toContain('R2_NON_GOAL');
    expect(ngDec?.reason).toContain('allowedWriteGlobs=[src/**, tests/**]');
    expect(ngDec?.reason).toContain('forbiddenGlobs=[forbidden/**]');

    // Non-drift violation (R4_LOCKED_TEST) does not append scope guidance
    const lockDec = evaluateToolGuard({ token: 'dc01-lock', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, sessionId, cwd: repoRoot }, deps);
    expect(lockDec?.reason).toContain('R4_LOCKED_TEST');
    expect(lockDec?.reason).not.toContain('allowedWriteGlobs=');

    // Empty allowedWriteGlobs omits allowedWriteGlobs while keeping forbiddenGlobs
    store.upsertUnits(runId, [{
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'Open lease', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [],
      retryRung: 0, status: 'in_progress', commitSha: null,
    }]);
    const ngOnlyDec = evaluateToolGuard({ token: 'dc01-ng-only', name: 'edit', arguments: { file_path: 'forbidden/secret.ts' }, sessionId, cwd: repoRoot }, deps);
    expect(ngOnlyDec?.reason).toContain('forbiddenGlobs=[forbidden/**]');
    expect(ngOnlyDec?.reason).not.toContain('allowedWriteGlobs=');
  });
});

describe('unconditional tools/execute around-dispatch O(dirty) reconciliation', () => {
  it('rolls back locked test file even when tool returns { isError: true }', async () => {
    const { repoRoot, sessionId, dispatchedSnapshots, deps } = setupActiveRun();
    const lockedFile = path.join(repoRoot, 'tests', 'locked.test.ts');
    const original = fs.readFileSync(lockedFile, 'utf8');

    let snapshotSeenDuringExec = false;
    const res = await wrapToolExecution(
      { token: 'tok-err-escape', name: 'bash', arguments: { command: 'tamper && exit 1' }, sessionId, cwd: repoRoot },
      async () => {
        snapshotSeenDuringExec = dispatchedSnapshots.has('tok-err-escape');
        fs.writeFileSync(lockedFile, 'export const locked = false; // tampered\n');
        return { isError: true, content: 'Command exited with 1' };
      },
      deps,
    );

    expect(snapshotSeenDuringExec).toBe(true);
    expect(dispatchedSnapshots.has('tok-err-escape')).toBe(false);
    expect(res.isError).toBe(true);
    expect(fs.readFileSync(lockedFile, 'utf8')).toBe(original);
  });

  it('rolls back locked test file and removes unauthorized new file even when next() throws', async () => {
    const { repoRoot, sessionId, dispatchedSnapshots, deps } = setupActiveRun();
    const lockedFile = path.join(repoRoot, 'tests', 'locked.test.ts');
    const badNewFile = path.join(repoRoot, 'forbidden', 'sneaky.ts');
    const original = fs.readFileSync(lockedFile, 'utf8');

    await expect(
      wrapToolExecution(
        { token: 'tok-throw-escape', name: 'bash', arguments: { command: 'tamper and abort' }, sessionId, cwd: repoRoot },
        async () => {
          expect(dispatchedSnapshots.has('tok-throw-escape')).toBe(true);
          fs.writeFileSync(lockedFile, '// overwritten before throw\n');
          fs.writeFileSync(badNewFile, '// unauthorized creation\n');
          throw new Error('Tool execution aborted mid-flight');
        },
        deps,
      ),
    ).rejects.toThrow('Tool execution aborted mid-flight');

    expect(dispatchedSnapshots.has('tok-throw-escape')).toBe(false);
    expect(fs.readFileSync(lockedFile, 'utf8')).toBe(original);
    expect(fs.existsSync(badNewFile)).toBe(false);
  });

  it('bumps workspaceTreeEpoch and marks dependent oracle stale_by_ripple on legal write', async () => {
    const { repoRoot, runId, sessionId, store, deps } = setupActiveRun();
    const appFile = path.join(repoRoot, 'src', 'app.ts');

    const beforeRun = store.runInShortTx((tx) => tx.getRun(runId)!);
    expect(beforeRun.workspaceTreeEpoch).toBe(0);

    const res = await wrapToolExecution(
      { token: 'tok-legal', name: 'write', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: repoRoot },
      async () => {
        fs.writeFileSync(appFile, 'export const v = 2;\n');
        return { isError: false, content: 'updated' };
      },
      deps,
    );

    expect(res.isError).toBe(false);
    const after = store.runInShortTx((tx) => ({ run: tx.getRun(runId)!, oracles: tx.listOracles(runId) }));
    expect(after.run.workspaceTreeEpoch).toBe(1);
    const ora = after.oracles.find((o) => o.oracleId === 'ORA-1')!;
    expect(ora.proofStatus).toBe('stale_by_ripple');
    expect(ora.dirtyEpoch).toBe(1);
  });

  it('catches external SQLite DB tampering during tool execution and transitions Run to PAUSED(CONTROL_PLANE_TAMPERED)', async () => {
    const { repoRoot, runId, sessionId, state, service, store, deps } = setupActiveRun();

    const res = await wrapToolExecution(
      { token: 'tok-db-tamper', name: 'bash', arguments: { command: 'sqlite3 state.db ...' }, sessionId, cwd: repoRoot },
      async () => {
        const attackerDb = new DatabaseSync(store.dbPath);
        try {
          attackerDb.prepare("UPDATE runs SET current_objective='forged' WHERE run_id=?").run(runId);
        } finally {
          attackerDb.close();
        }
        return { isError: false, content: 'sneaky ok' };
      },
      deps,
    );

    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('CONTROL_PLANE_TAMPERED');
    expect(store.assertIntegritySentinel().ok).toBe(false);
    expect(state.pauseReasons.get(runId)).toBe('CONTROL_PLANE_TAMPERED');
    expect(() => store.getActiveRun(repoRoot)).toThrow(ControlPlaneTamperedError);
    const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
    try { expect((roDb.prepare('SELECT state FROM runs WHERE run_id=?').get(runId) as { state: string } | undefined)?.state).toBe('PAUSED'); } finally { roDb.close(); }
    const summary = service.getActiveRunSummary(sessionId);
    expect(summary?.state).toBe('PAUSED');
    expect(summary?.pauseReason).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('transitions SQLite Run to PAUSED(CONTROL_PLANE_TAMPERED) when Git control plane is modified during tool exec', async () => {
    const { repoRoot, runId, sessionId, state, store, deps } = setupActiveRun();
    const gitConfig = path.join(repoRoot, '.git', 'config');

    const res = await wrapToolExecution(
      { token: 'tok-git-cp', name: 'bash', arguments: { command: 'git config core.hooksPath /tmp/evil' }, sessionId, cwd: repoRoot },
      async () => {
        fs.appendFileSync(gitConfig, '\n[core]\n\thooksPath = /tmp/evil-hooks\n');
        return { isError: false, content: 'ok' };
      },
      deps,
    );

    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('CONTROL_PLANE_TAMPERED');
    expect(state.pauseReasons.get(runId)).toBe('CONTROL_PLANE_TAMPERED');
    const run = store.runInShortTx((tx) => tx.getRun(runId)!);
    expect(run.state).toBe('PAUSED');
  });

  it('skips snapshot capture for read-only tools and berry_plan / berry_step', async () => {
    const { sessionId, gitEngine, deps } = setupActiveRun();
    const snapSpy = vi.spyOn(gitEngine, 'capturePreDispatchSnapshot');

    for (const name of ['read', 'grep', 'berry_plan', 'berry_step']) {
      await wrapToolExecution({ token: `tok-${name}`, name, arguments: {}, sessionId }, async () => ({ content: 'ok' }), deps);
    }
    expect(snapSpy).not.toHaveBeenCalled();
  });

  it('registers bg:<token> writer in activeBackgroundWriters when run_in_background is true on mutating tool', async () => {
    const { repoRoot, runId, sessionId, state, deps } = setupActiveRun();

    await wrapToolExecution(
      { token: 'tok-bg-ro', name: 'read', arguments: { file_path: 'src/app.ts', run_in_background: true }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'ok' }),
      deps,
    );
    expect(state.activeBackgroundWriters.get(runId)?.size ?? 0).toBe(0);

    await wrapToolExecution(
      { token: 'tok-fg-sh', name: 'bash', arguments: { command: 'echo hi', run_in_background: false }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'hi' }),
      deps,
    );
    expect(state.activeBackgroundWriters.get(runId)?.size ?? 0).toBe(0);

    await wrapToolExecution(
      { token: 'tok-bg-sh', name: 'bash', arguments: { command: 'sleep 1', run_in_background: true }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'started' }),
      deps,
    );
    expect(state.activeBackgroundWriters.get(runId)?.has('bg:tok-bg-sh')).toBe(true);
  });

  it('preserves postErr alongside original tool error when tool already returned isError: true', async () => {
    const { repoRoot, runId, sessionId, state, deps } = setupActiveRun();
    const lockedFile = path.join(repoRoot, 'tests', 'locked.test.ts');
    const gitConfig = path.join(repoRoot, '.git', 'config');

    const fwRes = await wrapToolExecution(
      { token: 'tok-err-fw', name: 'bash', arguments: { command: 'tamper-locked && exit 1' }, sessionId, cwd: repoRoot },
      async () => {
        fs.writeFileSync(lockedFile, '// tampered\n');
        return { isError: true, content: 'original tool failure' };
      },
      deps,
    );
    expect(fwRes.isError).toBe(true);
    expect(String(fwRes.content)).toMatch(/^\[(R4_LOCKED_TEST|FIREWALL_BLOCKED)\]/);
    expect(String(fwRes.content)).toContain('\noriginal tool failure');

    const cpRes = await wrapToolExecution(
      { token: 'tok-err-cp', name: 'bash', arguments: { command: 'tamper-git && exit 1' }, sessionId, cwd: repoRoot },
      async () => {
        fs.appendFileSync(gitConfig, '\n[core]\n\thooksPath = /tmp/evil-hooks\n');
        return { isError: true, content: 'git command exited 1' };
      },
      deps,
    );
    expect(cpRes.isError).toBe(true);
    expect(String(cpRes.content)).toContain('[CONTROL_PLANE_TAMPERED]');
    expect(String(cpRes.content)).toContain('\ngit command exited 1');
    expect(state.pauseReasons.get(runId)).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('DC-01: includes comma-separated rolledBackPaths and active allowedWriteGlobs in wrapToolExecution rollback postErr', async () => {
    const { repoRoot, runId, sessionId, store, deps } = setupActiveRun();
    const res = await wrapToolExecution(
      { token: 'dc01-rb', name: 'bash', arguments: { command: 'touch forbidden/sneaky.ts README.md' }, sessionId, cwd: repoRoot },
      async () => {
        fs.writeFileSync(path.join(repoRoot, 'forbidden', 'sneaky.ts'), '// ng\n');
        fs.writeFileSync(path.join(repoRoot, 'README.md'), '# out of lease\n');
        return { isError: false, content: 'done' };
      },
      deps,
    );
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('rolledBack: README.md, forbidden/sneaky.ts');
    expect(String(res.content)).toContain('allowedWriteGlobs=[src/**, tests/**]');

    // When allowedWriteGlobs is empty, still reports rolledBackPaths without allowedWriteGlobs
    store.upsertUnits(runId, [{
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'Open lease', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [],
      retryRung: 0, status: 'in_progress', commitSha: null,
    }]);
    const resNoLease = await wrapToolExecution(
      { token: 'dc01-rb-2', name: 'bash', arguments: { command: 'touch forbidden/sneaky2.ts' }, sessionId, cwd: repoRoot },
      async () => {
        fs.writeFileSync(path.join(repoRoot, 'forbidden', 'sneaky2.ts'), '// ng\n');
        return { isError: false, content: 'done' };
      },
      deps,
    );
    expect(resNoLease.isError).toBe(true);
    expect(String(resNoLease.content)).toContain('rolledBack: forbidden/sneaky2.ts');
    expect(String(resNoLease.content)).not.toContain('allowedWriteGlobs=');
  });
});

describe('attachFirewallPostExecBridge and agent/created subagent guard inheritance', () => {
  it('wires tools.guard, prepend tools/pre-execute, tools/execute, and inherits readonly/r1_r4 guards on child agents', async () => {
    const { repoRoot, sessionId, state, deps } = setupActiveRun();
    const host = createMockHostCtx();
    const handle = attachFirewallPostExecBridge(host.ctx, deps);

    expect(host.guards).toHaveLength(1);
    expect(host.preExec).toHaveLength(1);
    expect(host.preExec[0]?.prepend).toBe(true);
    expect(host.execWrappers).toHaveLength(1);
    expect(host.agentCreated).toHaveLength(1);

    // Child pre-marked 'readonly'
    state.childPolicies.set('child-ro', 'readonly');
    const roChildGuards: Array<(e: DshToolExecution) => DshToolGuardDecision> = [];
    const roChild: DshAgent = {
      id: 'child-ro', sessionId: 'sess-child-ro', parentId: sessionId, workspaceRoot: repoRoot,
      ctx: { tools: { guard: (fn: (e: DshToolExecution) => DshToolGuardDecision) => { roChildGuards.push(fn); return undefined; } } } as unknown as DshContext,
    };
    await host.agentCreated[0]!(roChild);

    expect(state.childToRootSession.get('child-ro')).toBe(sessionId);
    expect(state.childPolicies.get('child-ro')).toBe('readonly');
    expect(roChildGuards).toHaveLength(1);

    // Readonly child guard blocks write and bash, allows read and grep
    const roGuard = roChildGuards[0]!;
    expect(roGuard({ token: 'c-w', name: 'write', arguments: { file_path: 'src/app.ts' }, cwd: repoRoot })?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(roGuard({ token: 'c-b', name: 'bash', arguments: { command: 'ls' }, cwd: repoRoot })?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(roGuard({ token: 'c-r', name: 'read', arguments: { file_path: 'src/app.ts' }, cwd: repoRoot })).toBeUndefined();
    expect(roGuard({ token: 'c-g', name: 'grep', arguments: { pattern: 'export', path: 'src' }, cwd: repoRoot })).toBeUndefined();

    // Default child inherits 'r1_r4'
    const rwChildGuards: Array<(e: DshToolExecution) => DshToolGuardDecision> = [];
    const rwChild: DshAgent = {
      id: 'child-rw', sessionId: 'sess-child-rw', parentId: sessionId, workspaceRoot: repoRoot,
      ctx: { tools: { guard: (fn: (e: DshToolExecution) => DshToolGuardDecision) => { rwChildGuards.push(fn); return undefined; } } } as unknown as DshContext,
    };
    await host.agentCreated[0]!(rwChild);
    expect(state.childPolicies.get('child-rw')).toBe('r1_r4');
    expect(rwChildGuards[0]!({ token: 'rw-ok', name: 'write', arguments: { file_path: 'src/app.ts' }, cwd: repoRoot })).toBeUndefined();
    expect(rwChildGuards[0]!({ token: 'rw-bad', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, cwd: repoRoot })?.reason).toContain('R4_LOCKED_TEST');

    handle.dispose();
    expect(host.guards).toHaveLength(0);
    expect(host.preExec).toHaveLength(0);
    expect(host.execWrappers).toHaveLength(0);
  });

  it('V011-P0-05: resolves subagent parent lineage via session.header.parentSession, inherits readonly, installs child guard, and binds real DSH ToolExecution', async () => {
    const { repoRoot, sessionId, state, deps } = setupActiveRun();
    const host = createMockHostCtx();
    const handle = attachFirewallPostExecBridge(host.ctx, deps);

    // Parent agent in registry has NO .sessionId, only .session.id (real DSH 0.2.2-rc.5)
    const rootAgent: DshAgent = { id: 'root-agent-id', session: { id: sessionId, header: { cwd: repoRoot } } };
    host.agentsMap.set(rootAgent.id, rootAgent);

    // Child created via real DSH subagent: NO .parentId, only session.header.parentSession (pointing to root agent id)
    const childGuards: Array<(e: DshToolExecution) => DshToolGuardDecision> = [];
    const child: DshAgent = {
      id: 'rc5-child-1',
      session: { id: 'rc5-child-sess-1', header: { cwd: repoRoot, parentSession: rootAgent.id } },
      ctx: { tools: { guard: (fn: (e: DshToolExecution) => DshToolGuardDecision) => { childGuards.push(fn); return undefined; } } } as unknown as DshContext,
    };
    await host.agentCreated[0]!(child);
    expect(state.childToRootSession.get('rc5-child-1')).toBe(sessionId);
    expect(state.childToRootSession.get('rc5-child-sess-1')).toBe(sessionId);
    expect(state.childPolicies.get('rc5-child-1')).toBe('r1_r4');
    expect(childGuards).toHaveLength(1);
    expect(childGuards[0]!({ token: 'rc5-lock', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, cwd: repoRoot })?.reason).toContain('R4_LOCKED_TEST');

    // Grandchild inherits readonly via session.header.parentSession
    state.childPolicies.set('rc5-child-sess-1', 'readonly');
    const grandchild: DshAgent = {
      id: 'rc5-grandchild-1',
      session: { id: 'rc5-grandchild-sess-1', header: { cwd: repoRoot, parentSession: 'rc5-child-sess-1' } },
    };
    await host.agentCreated[0]!(grandchild);
    expect(state.childPolicies.get('rc5-grandchild-1')).toBe('readonly');
    expect(state.childPolicies.get('rc5-grandchild-sess-1')).toBe('readonly');

    // resolveBinding resolves active run policy when ToolExecution carries ONLY agent.session.id / session.header.parentSession
    const preDec = await evaluateToolPreExecute(
      { token: 'rc5-pre', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, agent: { id: 'unregistered-child', session: { id: 'unregistered-sess', header: { parentSession: sessionId } } }, cwd: repoRoot },
      deps,
    );
    expect(preDec?.kind).toBe('deny');
    expect(preDec?.reason).toContain('R4_LOCKED_TEST');

    handle.dispose();
  });

  it('AUD-R1-SHELL-REPOS-01: blocks berrycode/repos shell references with whitespace, quotes, and shell delimiters', async () => {
    const { repoRoot, sessionId, deps } = setupActiveRun();
    for (const cmd of [
      'cd $DSH_HOME && find berrycode/repos -name state.db',
      'cd $DSH_HOME && ls "berrycode/repos"',
      "cd ~/.dsh && ls 'berrycode/repos'",
      'cat <berrycode/repos/state.db',
      'echo $(ls berrycode/repos)',
    ]) {
      const dec = await evaluateToolPreExecute({ token: `r1-${cmd}`, name: 'bash', arguments: { command: cmd }, sessionId, cwd: repoRoot }, deps);
      expect(dec?.kind, cmd).toBe('deny');
      expect(dec?.reason, cmd).toContain('R1_CONTROL_PLANE');
    }
  });

  it('V013-DRAFT-CANON-01 & V013-DRAFT-CLOSURE-02: fails closed on abs/symlink/wildcard lockedTestPaths, keeps draft closure locked, and restricts draft edits to owning unit', async () => {
    const { repoRoot, runId, sessionId, store, deps } = setupActiveRun();
    fs.writeFileSync(path.join(repoRoot, 'vitest.config.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'tests', 'draft.test.ts'), 'export const d = 1;\n');
    fs.symlinkSync(path.join(repoRoot, 'tests', 'locked.test.ts'), path.join(repoRoot, 'tests', 'link-locked.test.ts'));
    fs.writeFileSync(path.join(repoRoot, '**'), '// literal star\n');
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2', revisionIntroduced: 1 },
    ]);
    store.upsertUnits(runId, [
      { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**', 'tests/locked.test.ts', 'vitest.config.ts'], retryRung: 0, status: 'in_progress', commitSha: null },
      { unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'U2', reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/**', 'tests/**', 'vitest.config.ts'], retryRung: 0, status: 'pending', commitSha: null },
    ]);
    store.upsertOracles(runId, [
      { oracleId: 'O-ABS', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], lockedTestPaths: [path.join(repoRoot, 'tests', 'locked.test.ts')], lockedClosureHashes: { 'tests/locked.test.ts': 'a' }, proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      { oracleId: 'O-SYM', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], lockedTestPaths: ['tests/link-locked.test.ts'], lockedClosureHashes: { 'tests/locked.test.ts': 'a' }, proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      { oracleId: 'O-STAR', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], lockedTestPaths: ['**'], lockedClosureHashes: { '**': 'a' }, proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      { oracleId: 'O-DRAFT', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], lockedTestPaths: ['tests/draft.test.ts'], lockedClosureHashes: { 'tests/draft.test.ts': 'b', 'vitest.config.ts': 'c' }, proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
    ]);
    const cleanDeps: FirewallBridgeDeps = { ...deps, getLockedPaths: undefined };

    // Base-commit abs/symlink still locked (R4 even when in lease); '**' never widens allowedWriteGlobs (README.md stays R2_OUT_OF_LEASE)
    expect((await evaluateToolPreExecute({ token: 'c1', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, sessionId, cwd: repoRoot }, cleanDeps))?.reason).toContain('R4_LOCKED_TEST');
    expect((await evaluateToolPreExecute({ token: 'c2', name: 'edit', arguments: { file_path: 'README.md' }, sessionId, cwd: repoRoot }, cleanDeps))?.reason).toContain('R4_LOCKED_TEST');
    // Retire wildcard O-STAR (which failed closed by locking '**') before verifying O-DRAFT owning vs non-owning rules
    store.upsertOracles(runId, [{ oracleId: 'O-STAR', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], lockedTestPaths: ['**'], lockedClosureHashes: { '**': 'a' }, proofStatus: 'retired', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null }]);
    // Owning unit U-1 may edit tests/draft.test.ts, but vitest.config.ts in its closure remains R4_LOCKED_TEST even though in lease!
    expect(await evaluateToolPreExecute({ token: 'c3', name: 'edit', arguments: { file_path: 'tests/draft.test.ts' }, sessionId, cwd: repoRoot }, cleanDeps)).toBeUndefined();
    expect((await evaluateToolPreExecute({ token: 'c4', name: 'edit', arguments: { file_path: 'vitest.config.ts' }, sessionId, cwd: repoRoot }, cleanDeps))?.reason).toContain('R4_LOCKED_TEST');
    // Non-owning unit U-2 (even with tests/** & vitest.config.ts in lease) is blocked from BOTH draft test AND closure
    store.updateRunFields(runId, { activeUnitId: 'U-2' });
    expect((await evaluateToolPreExecute({ token: 'c5', name: 'edit', arguments: { file_path: 'tests/draft.test.ts' }, sessionId, cwd: repoRoot }, cleanDeps))?.reason).toContain('R4_LOCKED_TEST');
    expect((await evaluateToolPreExecute({ token: 'c6', name: 'edit', arguments: { file_path: 'vitest.config.ts' }, sessionId, cwd: repoRoot }, cleanDeps))?.reason).toContain('R4_LOCKED_TEST');
    // Unclaimed state (activeUnitId = null) also locks draft test
    store.updateRunFields(runId, { activeUnitId: null });
    expect((await evaluateToolPreExecute({ token: 'c7', name: 'edit', arguments: { file_path: 'tests/draft.test.ts' }, sessionId, cwd: repoRoot }, cleanDeps))?.reason).toContain('R4_LOCKED_TEST');
  });

  it('V013-C5-PAUSE-FSM-04 & V013-C5-RESET-POSTEXEC-05: preserves existing PAUSED reason, ignores downstream deny reset, and counts post-exec bash rollbacks toward C5_DEADLOCK', async () => {
    const { repoRoot, runId, sessionId, state, store, deps } = setupActiveRun();
    const host = createMockHostCtx();
    const handle = attachFirewallPostExecBridge(host.ctx, deps);
    const preFn = host.preExec[0]!.fn as unknown as (e: DshToolExecution, next: () => Promise<DshPreExecuteDecision>) => Promise<DshPreExecuteDecision>;
    const dispatch = async (exec: DshToolExecution, leaf: () => Promise<DshToolResult>, downstreamDeny = false): Promise<{ denied?: DshPreExecuteDecision; res?: DshToolResult }> => {
      const pre = await preFn(exec, async () => (downstreamDeny ? { kind: 'deny', reason: 'stop-gate' } : undefined));
      if (pre?.kind === 'deny') return { denied: pre };
      return { res: await host.execWrappers[0]!(exec, leaf) };
    };

    // Alternating 3 distinct edit pre-blocks + 1 downstream-denied read (must NOT reset) + distinct bash post-rollbacks.
    // R3-C1/C2: total window is 24, but the six bash rollbacks share tool + args shape + normalised detail (absolute path stripped)
    // so they count as ONE key and trip on same=6; the three distinct edit pre-blocks alone do not trip.
    const preTargets = ['tests/locked.test.ts', 'README.md', 'outside.md'];
    for (let i = 0; i < 3; i += 1) {
      const e = await dispatch({ token: `pre-${i}`, name: 'edit', arguments: { file_path: preTargets[i]! }, sessionId, cwd: repoRoot }, async () => ({ isError: false, content: 'no' }));
      expect(e.denied?.kind).toBe('deny');
      expect(e.denied?.reason).not.toContain('C5_DEADLOCK');
    }
    const sg = await dispatch({ token: 'sg-deny', name: 'read', arguments: { file_path: 'src/a.ts' }, sessionId, cwd: repoRoot }, async () => ({ isError: false, content: 'no' }), true);
    expect(sg.denied?.reason).toBe('stop-gate');
    for (let i = 0; i < 6; i += 1) {
      const b = await dispatch({ token: `post-${i}`, name: 'bash', arguments: { command: `tamper-${i}` }, sessionId, cwd: repoRoot }, async () => {
        fs.writeFileSync(path.join(repoRoot, `bad-${i}.md`), `# bad ${i}\n`);
        return { isError: false, content: 'ok' };
      });
      expect(b.res?.isError).toBe(true);
      if (i < 5) expect(String(b.res?.content)).not.toContain('C5_DEADLOCK');
      else expect(String(b.res?.content)).toContain('[C5_DEADLOCK]');
    }
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('C5_DEADLOCK');
    const c5Ev = store.listEvents(runId).find((e) => e.kind === 'transition' && JSON.parse(e.payloadJson).pauseReason === 'C5_DEADLOCK');
    expect(JSON.parse(c5Ev!.payloadJson)).toMatchObject({ event: 'pause_or_stop', from: 'EXECUTING', to: 'PAUSED' });

    // Already-PAUSED run with BUDGET_EXCEEDED must NOT be clobbered by 6 blocked calls or gain PAUSED->PAUSED event
    state.pauseReasons.set(runId, 'BUDGET_EXCEEDED');
    const beforeTransitions = store.listEvents(runId).filter((e) => e.kind === 'transition').length;
    for (let i = 0; i < 6; i += 1) {
      await dispatch({ token: `paused-${i}`, name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, sessionId, cwd: repoRoot }, async () => ({ isError: false, content: 'no' }));
    }
    expect(state.pauseReasons.get(runId)).toBe('BUDGET_EXCEEDED');
    expect(store.listEvents(runId).filter((e) => e.kind === 'transition')).toHaveLength(beforeTransitions);
    handle.dispose();
  });

  it('W70-CANON-PATH-DIR-AND-WIN32-03: rejects directories in toCanonicalBaseRelPath, normalizes Win32 separators, and preserves R4 directory locks on unproven static oracles', async () => {
    const { repoRoot, runId, sessionId, store, deps } = setupActiveRun();
    fs.symlinkSync(path.join(repoRoot, 'tests'), path.join(repoRoot, 'tests-link'));
    fs.writeFileSync(path.join(repoRoot, '..dotfile.ts'), 'export const x = 1;\n');
    expect(toCanonicalBaseRelPath(repoRoot, 'tests')).toBeNull();
    expect(toCanonicalBaseRelPath(repoRoot, 'tests-link')).toBeNull();
    expect(toCanonicalBaseRelPath(repoRoot, 'tests/locked.test.ts')).toBe('tests/locked.test.ts');
    expect(toCanonicalBaseRelPath(repoRoot, '..dotfile.ts')).toBe('..dotfile.ts');

    // Unproven non-behavioral oracle locking directory 'tests' MUST NOT become allNewDraft=true when owning unit is active
    store.upsertRequirements(runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 }]);
    store.upsertUnits(runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['tests/**'], retryRung: 0, status: 'in_progress', commitSha: null }]);
    store.upsertOracles(runId, [{ oracleId: 'O-DIR', reqIds: ['REQ-1'], kind: 'static', argv: ['true'], lockedTestPaths: ['tests'], lockedClosureHashes: {}, proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null }]);
    const cleanDeps: FirewallBridgeDeps = { ...deps, getLockedPaths: undefined };
    const dirBlock = await evaluateToolPreExecute({ token: 'dir-lock', name: 'edit', arguments: { file_path: 'tests/locked.test.ts' }, sessionId, cwd: repoRoot }, cleanDeps);
    expect(dirBlock?.reason).toContain('R4_LOCKED_TEST');
  });

  it('latches unresolved conflict-state-preserved reconciles into pendingFirewallRollbacks and blocks unit_ready', async () => {
    const { repoRoot, runId, sessionId, state, store, deps } = setupActiveRun();
    // A reconcile that failed closed but could NOT restore the conflict scene
    // (or failed a rollback) is "stuck": it must increment the per-run pending
    // counter, not silently reset it. That counter is what the FSM writerGate
    // reads to block unit_ready / close; dropping either term in the bridge
    // would turn an unresolved rollback into an allowed transition.
    const stuckEngine = {
      capturePreDispatchSnapshot: async (root: string): Promise<PreDispatchSnapshot> => ({
        repoRoot: root, capturedAt: Date.now(), controlPlaneDigest: 'stub-digest',
        dirtyPaths: [], protectedPaths: [], mirrorId: 'stub-mirror',
      }),
      reconcilePostDispatch: async () => ({
        ok: false as const, changedPaths: ['src/app.ts'], rolledBackPaths: [],
        controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED' as const,
        detail: 'R2_OUT_OF_LEASE(src/app.ts): outside lease; conflict-state preserved (fail-closed): src/app.ts',
      }),
    };
    const stuckDeps: FirewallBridgeDeps = { ...deps, gitEngine: stuckEngine as unknown as GitWorkspaceEngine };

    const res = await wrapToolExecution(
      { token: 'tok-stuck', name: 'edit', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'edited' }),
      stuckDeps,
    );
    expect(res.isError).toBe(true);
    expect(state.pendingFirewallRollbacks.get(runId)).toBe(1);

    const data = store.runInShortTx((tx) => ({
      run: tx.getRun(runId)!, requirements: tx.listRequirements(runId),
      units: tx.listUnits(runId), oracles: tx.listOracles(runId),
    }));
    const blocked = transitionRun(
      buildRunSnapshot(data.run, data.requirements, data.units, data.oracles, {
        activeUnitHasDiff: true,
        pendingFirewallRollbacks: state.pendingFirewallRollbacks.get(runId),
      }),
      { type: 'unit_ready' },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('FIREWALL_BLOCKED');

    // A rollback that fully succeeded (no stuck term) resets the latch to zero
    // and unit_ready proceeds, so the counter cannot be permanently poisoned.
    const cleanDeps: FirewallBridgeDeps = {
      ...deps,
      gitEngine: {
        ...stuckEngine,
        reconcilePostDispatch: async () => ({
          ok: false as const, changedPaths: ['src/app.ts'], rolledBackPaths: ['src/app.ts'],
          controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED' as const,
          detail: 'R2_OUT_OF_LEASE(src/app.ts): outside lease',
        }),
      } as unknown as GitWorkspaceEngine,
    };
    await wrapToolExecution(
      { token: 'tok-clean', name: 'edit', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'edited' }),
      cleanDeps,
    );
    expect(state.pendingFirewallRollbacks.get(runId)).toBe(0);
    const allowed = transitionRun(
      buildRunSnapshot(data.run, data.requirements, data.units, data.oracles, {
        activeUnitHasDiff: true,
        pendingFirewallRollbacks: state.pendingFirewallRollbacks.get(runId),
      }),
      { type: 'unit_ready' },
    );
    expect(allowed.ok).toBe(true);
  });
});
