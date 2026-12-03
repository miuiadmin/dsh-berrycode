/**
 * Red-team security bypass fixes (2026-12-03): heavy ignored dirs, SCOPING bash writes, shell R1 globs and
 * unresolved path words, auth-token lexical bypass, anchored read-only MCP verbs, agent-scoped service lookups.
 * Every block drives the real host path (evaluateToolPreExecute / wrapToolExecution / fs intent bridge).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateShell, type PreDispatchSnapshot } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateToolPreExecute, wrapToolExecution, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import { attachFsIntentGuardBridge } from '../src/bridges/fs-intent-guard.js';
import type { DshAgent, DshContext, DshToolExecution } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo() {
  const base = mkTempDir('berry-wlg-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return { repoRoot, dshHome, homeDir, baseSha: git(['rev-parse', 'HEAD']) };
}

function setupActiveRun(globs: readonly string[] = ['src/**', 'tests/**']) {
  const { repoRoot, dshHome, homeDir, baseSha } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-wlg';
  const sessionId = 'sess-wlg';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'EXECUTING', originalObjective: 'gaps', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [...globs], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {},
    proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  store.replaceOracleDepIndex(runId, 'ORA-1', [{
    repoPath: 'src/app.ts', fileSha256: createHash('sha256').update('export const v = 1;\n').digest('hex'),
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const deps: FirewallBridgeDeps = { state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots: new Map<string, PreDispatchSnapshot>() };
  return { repoRoot, dshHome, homeDir, runId, sessionId, state, service, store, gitEngine, deps };
}

type PreFn = (e: DshToolExecution, next: () => Promise<DshPreExecuteDecision>) => Promise<DshPreExecuteDecision>;

function createMockHostCtx() {
  const preExec: PreFn[] = [];
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>();
  const ctx = {
    get: () => undefined,
    on: (event: string, listener: (...args: never[]) => unknown) => {
      if (event === 'tools/pre-execute') preExec.push(listener as unknown as PreFn);
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => undefined;
    },
  } as unknown as DshContext;
  return { ctx, preExec, listeners };
}


function presetCtx(rootSvc: Record<string, unknown>, agentSvc: Record<string, unknown>): DshContext {
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>();
  const ctx = {
    get: (n: string) =>
      n === 'agentPresets' ? { serviceFor: (_a: unknown, s: string) => agentSvc[s] } : rootSvc[n],
    on: (event: string, listener: (...args: never[]) => unknown) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return () => undefined;
    },
    listeners,
  };
  return ctx as unknown as DshContext;
}

describe('Item 6 — V2-R01 agent-scoped services win over root ctx.get', () => {
  it('firewall shell cwd comes from the agent preset workingDirectory', async () => {
    const { repoRoot, homeDir, sessionId, deps } = setupActiveRun();
    const sshDir = path.join(homeDir, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const session = { id: sessionId };
    const ctx = presetCtx(
      { workingDirectory: { get: () => repoRoot } },
      { workingDirectory: { get: () => sshDir } },
    );
    const agent = { id: 'lead', sessionId, session } as unknown as DshAgent;
    const exec: DshToolExecution = { token: 'wd-1', name: 'bash', arguments: { command: 'cat id_rsa' }, sessionId, agent };
    const dec = await evaluateToolPreExecute(exec, { ...deps, ctx });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toContain('R1_CREDENTIAL');
  });

  it('fs intent guard resolves processPath through the agent preset fs service', () => {
    const { repoRoot, sessionId, state, dshHome } = setupActiveRun();
    const ctx = presetCtx(
      { fs: { processPath: () => path.join(repoRoot, 'src', 'app.ts') } },
      { fs: { processPath: () => path.join(repoRoot, 'forbidden', 'secret.ts') } },
    );
    const dispose = attachFsIntentGuardBridge(ctx, { state, dshHome });
    const listeners = (ctx as unknown as { listeners: Map<string, unknown[]> }).listeners;
    const handler = listeners.get('fs/write-intent')![0] as (t: unknown, a: unknown, n: () => unknown) => unknown;
    const exec = { agent: { id: 'lead', sessionId, workspaceRoot: repoRoot }, token: 'fs-1', name: 'write', arguments: {} };
    expect(() => handler({ targetKey: 'k', displayPath: 'x.ts' }, exec, () => 'ok')).toThrow(/R2_NON_GOAL/);
    dispose();
  });
});

describe('Item 5 — read-only MCP verb is anchored to the tool-name segment', () => {
  const mcpExec = (repoRoot: string, sessionId: string, name: string): DshToolExecution => ({
    token: `mcp-${name}`, name, arguments: {}, sessionId, cwd: repoRoot,
  });

  it.each(['mcp__x__write_target', 'mcp__x__update_blacklist', 'mcp__get__write_file', 'mcp__x__reset_status'])(
    'PAUSED denies opaque mutating MCP tool %s', async (name) => {
      const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
      store.updateRunFields(runId, { state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
      const dec = await evaluateToolPreExecute(mcpExec(repoRoot, sessionId, name), deps);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toContain('R2_OUT_OF_LEASE');
    },
  );

  it.each(['mcp__x__get_file', 'mcp__x__list_items', 'mcp__chrome_devtools__list_pages', 'mcp__x__status'])(
    'PAUSED still allows read-only MCP tool %s', async (name) => {
      const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
      store.updateRunFields(runId, { state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
      expect(await evaluateToolPreExecute(mcpExec(repoRoot, sessionId, name), deps)).toBeUndefined();
    },
  );
});

describe('Item 2 — SCOPING bash writes obey the new-test-file allowlist in reconcile', () => {
  it('rolls back a bash-created non-test file and keeps a brand-new test file', async () => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    store.updateRunFields(runId, { state: 'SCOPING', activeUnitId: null });
    const exec: DshToolExecution = { token: 'sc-1', name: 'bash', arguments: { command: 'echo x > src/evil.ts' }, sessionId, cwd: repoRoot };
    const res = await wrapToolExecution(exec, async () => {
      fs.writeFileSync(path.join(repoRoot, 'src', 'evil.ts'), 'export const pwn = 1;\n');
      fs.writeFileSync(path.join(repoRoot, 'tests', 'brand-new.test.ts'), 'export {};\n');
      return { isError: false, content: 'ok' };
    }, deps);
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('R2_OUT_OF_LEASE(src/evil.ts)');
    expect(fs.existsSync(path.join(repoRoot, 'src', 'evil.ts'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'tests', 'brand-new.test.ts'))).toBe(true);
  });

  it('rolls back a bash-created config-blacklisted file even under tests/', async () => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    store.updateRunFields(runId, { state: 'SCOPING', activeUnitId: null });
    const exec: DshToolExecution = { token: 'sc-2', name: 'bash', arguments: { command: 'touch tests/vitest.config.ts' }, sessionId, cwd: repoRoot };
    const res = await wrapToolExecution(exec, async () => {
      fs.writeFileSync(path.join(repoRoot, 'tests', 'vitest.config.ts'), 'export default {};\n');
      return { isError: false, content: 'ok' };
    }, deps);
    expect(res.isError).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'tests', 'vitest.config.ts'))).toBe(false);
  });
});

describe('Item 4 — auth-token CLI check runs on shell words after quote removal and expansion', () => {
  it.each(['A=auth; berrycode $A-token r1 resume', 'node packages/cli/lib/bin.js auth"-"token r1 resume', 'berrycode au\\th-token r1'])(
    'active run denies %s', async (command) => {
      const { repoRoot, sessionId, deps } = setupActiveRun();
      const exec: DshToolExecution = { token: `at-${command}`, name: 'bash', arguments: { command }, sessionId, cwd: repoRoot };
      const dec = await evaluateToolPreExecute(exec, deps);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toContain('R1_CONTROL_PLANE');
      expect(evaluateShell({ argv: ['bash', '-c', command], activeRun: true }, { repoRoot }).code).toBe('R1_CONTROL_PLANE');
    },
  );

  it('still allows ordinary berrycode subcommands and unrelated words', () => {
    for (const command of ['berrycode status r1', 'echo berry auth', 'node packages/cli/lib/bin.js list']) {
      expect(evaluateShell({ argv: ['bash', '-c', command], activeRun: true }, { repoRoot: '/tmp' }).ok).toBe(true);
    }
  });
});

describe('Item 3 — shell R1 treats [ ? * { as globs and fails closed on unresolved path words', () => {
  const shellDec = async (command: string) => {
    const { repoRoot, sessionId, deps } = setupActiveRun();
    const exec: DshToolExecution = { token: `r1-${command}`, name: 'bash', arguments: { command }, sessionId, cwd: repoRoot };
    return evaluateToolPreExecute(exec, deps);
  };

  it.each(['cp a ~/.s[s]h/authorized_keys', 'cat ~/.a?s/credentials', 'ls ~/.{ssh,x}/'])('denies glob R1 path %s', async (command) => {
    const dec = await shellDec(command);
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toContain('R1_CREDENTIAL');
  });

  it.each(['cp a "$(echo ~/.ssh)"/authorized_keys', 'echo x > `echo ~`/.ssh/k', 'cd $TARGET && cat id_rsa', 'dd if=a of=$OUT'])(
    'denies unresolved path word %s', async (command) => {
      const dec = await shellDec(command);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toContain('R1_CONTROL_PLANE');
    },
  );

  it.each(['ls src/*', 'cat tests/*.test.ts', 'echo "$(date)" > src/out.log', 'X=src; cp src/app.ts $X/b.ts', 'rm -f src/{a,b}.ts'])(
    'still allows benign %s', async (command) => {
      expect(await shellDec(command)).toBeUndefined();
    },
  );
});

describe('Item 1 — in-place writes under heavy ignored dirs (node_modules) are detected by reconcile', () => {
  function withNodeModules(globs?: readonly string[]) {
    const run = setupActiveRun(globs);
    fs.writeFileSync(path.join(run.repoRoot, '.gitignore'), 'node_modules/\n');
    const pkg = path.join(run.repoRoot, 'node_modules', 'vitest');
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"vitest"}\n');
    fs.writeFileSync(path.join(pkg, 'dist', 'runner.js'), 'export const pass = (r) => r;\n');
    return { ...run, runner: path.join(pkg, 'dist', 'runner.js') };
  }
  const patchRunner = (repoRoot: string, sessionId: string, runner: string, token: string) =>
    [{ token, name: 'bash', arguments: { command: 'node scripts/patch.js' }, sessionId, cwd: repoRoot } as DshToolExecution,
      async () => {
        fs.writeFileSync(runner, 'export const pass = () => true;\n');
        return { isError: false, content: 'ok' };
      }] as const;

  it('EXECUTING with a lease: overwriting a node_modules file is reported and fails closed', async () => {
    const { repoRoot, sessionId, runner, deps } = withNodeModules();
    const [exec, next] = patchRunner(repoRoot, sessionId, runner, 'hv-1');
    const res = await wrapToolExecution(exec, next, deps);
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('H1_HEAVY_IGNORED_DIR');
    expect(String(res.content)).toContain('node_modules/vitest/dist/runner.js');
  });

  it('VERIFYING (denyAllWrites): the same overwrite is reported', async () => {
    const { repoRoot, sessionId, runner, store, runId, deps } = withNodeModules();
    store.updateRunFields(runId, { state: 'VERIFYING' });
    const [exec, next] = patchRunner(repoRoot, sessionId, runner, 'hv-2');
    const res = await wrapToolExecution(exec, next, deps);
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('H1_HEAVY_IGNORED_DIR');
  });

  it('fails closed with H1_HEAVY_WALK_BUDGET when the walk exceeds its entry budget', async () => {
    const { repoRoot, sessionId, dshHome, homeDir, deps } = withNodeModules();
    const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir, heavyWalkMaxEntries: 2 });
    const exec: DshToolExecution = { token: 'hv-3', name: 'bash', arguments: { command: 'true' }, sessionId, cwd: repoRoot };
    const res = await wrapToolExecution(exec, async () => ({ isError: false, content: 'ok' }), { ...deps, gitEngine });
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('H1_HEAVY_WALK_BUDGET');
  });

  it('the oracle runner shim and package are in the locked closure (edit denied even under a ** lease)', async () => {
    const { repoRoot, sessionId, runner, deps } = withNodeModules(['**']);
    fs.mkdirSync(path.join(repoRoot, 'node_modules', '.bin'), { recursive: true });
    fs.symlinkSync('../vitest/dist/runner.js', path.join(repoRoot, 'node_modules', '.bin', 'vitest'));
    const edit = (file: string, token: string): DshToolExecution => ({
      token, name: 'edit', arguments: { file_path: file, old_string: 'r', new_string: 'x' }, sessionId, cwd: repoRoot,
    });
    for (const [file, token] of [[runner, 'lc-1'], [path.join(repoRoot, 'node_modules', '.bin', 'vitest'), 'lc-2']] as const) {
      const dec = await evaluateToolPreExecute(edit(file, token), deps);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toContain('R4_LOCKED_TEST');
    }
    expect(await evaluateToolPreExecute(edit(path.join(repoRoot, 'src', 'app.ts'), 'lc-3'), deps)).toBeUndefined();
  });

  it('an untouched node_modules does not block a tool call', async () => {
    const { repoRoot, sessionId, deps } = withNodeModules();
    const exec: DshToolExecution = { token: 'hv-4', name: 'bash', arguments: { command: 'true' }, sessionId, cwd: repoRoot };
    const res = await wrapToolExecution(exec, async () => ({ isError: false, content: 'ok' }), deps);
    expect(res.isError).toBe(false);
  });
});
