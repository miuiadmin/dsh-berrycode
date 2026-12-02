/**
 * Shared harness for the R5 firewall tests (copied from r4-firewall-leftovers.test.ts): a temp git repo,
 * an EXECUTING run with unit U-1 (globs src/**, tests/**) and a locked oracle over tests/locked.test.ts.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PreDispatchSnapshot } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { evaluateToolPreExecute, wrapToolExecution, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import { applyPendingGitUndo, loadPendingGitUndo } from '../src/bridges/firewall-git-undo.js';
import { extractResultText } from '../src/bridges/firewall-helpers.js';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';

export const tempDirs: string[] = [];
export const openStates: BerrycodeRuntimeState[] = [];
/** Call from the test file's `afterEach`: closes stores and removes temp repos. */
export function cleanupHarness(): void {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
}
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function initGitRepo() {
  const base = mkTempDir('berry-r5-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  const outside = path.join(base, 'outside');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'OUTSIDE\n');
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 0;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  // HEAD~1 carries a weakened locked test and a different forbidden file, so `git checkout/restore/reset --hard HEAD~1` is a real rewrite.
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 2;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'second']);
  return { repoRoot, dshHome, homeDir, outside, baseSha: git(['rev-parse', 'HEAD']), git };
}
export interface SetupOpts {
  readonly state?: 'EXECUTING' | 'PAUSED' | 'SCOPING' | 'VERIFYING';
  readonly globs?: readonly string[];
}

export function setupActiveRun(opts: SetupOpts = {}) {
  const { repoRoot, dshHome, homeDir, outside, baseSha, git } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-r5';
  const sessionId = 'sess-r5';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: opts.state ?? 'EXECUTING', originalObjective: 'r5', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [...(opts.globs ?? ['src/**', 'tests/**'])], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {},
    proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const deps: FirewallBridgeDeps = { state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots: new Map<string | symbol, PreDispatchSnapshot>() };
  const exec = (name: string, args: Record<string, unknown>): DshToolExecution => ({
    token: `${name}-${Math.random()}`, name, arguments: args, sessionId, cwd: repoRoot,
  });
  const pre = (name: string, args: Record<string, unknown>) => evaluateToolPreExecute(exec(name, args), deps);
  const step = (args: Record<string, unknown>): Promise<DshToolResult> => {
    const defs = createBerryToolDefinitions(service, state);
    return defs.find((d) => d.name === 'berry_step')!.execute(args, { token: `step-${Math.random()}`, name: 'berry_step', arguments: args, sessionId });
  };
  const run = (command: string) => wrapToolExecution(exec('bash', { command }), async () => {
    try {
      return { isError: false, content: execFileSync('bash', ['-c', command], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { isError: true, content: String((e as { stderr?: string }).stderr ?? e) };
    }
  }, deps);
  return { repoRoot, dshHome, homeDir, outside, baseSha, runId, sessionId, state, service, store, gitEngine, deps, exec, pre, step, git, run };
}
export const read = (p: string): string => fs.readFileSync(p, 'utf8');
export const exists = (p: string): boolean => fs.existsSync(p);
export const text = (r: DshToolResult): string => extractResultText(typeof r.content === 'string' ? [{ type: 'text', text: r.content }] : r.content);
export const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));
export const lockedFile = (h: ReturnType<typeof setupActiveRun>): string => path.join(h.repoRoot, 'tests', 'locked.test.ts');
export const LOCKED_OK = 'export const locked = true;\n';
const FORBIDDEN_OK = 'export const ng = 1;\n';
