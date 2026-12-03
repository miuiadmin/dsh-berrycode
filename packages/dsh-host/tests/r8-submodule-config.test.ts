/**
 * R8 — `.git/config` `submodule.<name>.url` is rolled back with the `.gitmodules` rewrite (R7 residual).
 *
 * R7 removed `.git/modules/<name>` directories created by a tampered `git submodule update --init`, but left the
 * `submodule.<name>.url` key the same command wrote into the local config. The pre-dispatch mirror now captures every
 * `submodule.*.url` key; when a `.gitmodules`-class path offended and was rolled back, keys that did not exist before
 * are unset and rewritten ones restored with `git config --local`. Pre-existing untouched modules never change.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PreDispatchSnapshot } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateToolPreExecute, wrapToolExecution, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import { extractResultText } from '../src/bridges/firewall-helpers.js';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];
afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const mkTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
const gitIn = (cwd: string, args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const cfg = (repoRoot: string, key: string): string => {
  try {
    return gitIn(repoRoot, ['config', '--local', '--get', key]);
  } catch {
    return '';
  }
};
const cfgSubmoduleKeys = (repoRoot: string): string[] => {
  try {
    return gitIn(repoRoot, ['config', '--local', '--name-only', '--get-regexp', '^submodule\\..*\\.url$']).split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

function makeSubOrigin(base: string, name: string): string {
  const sub = path.join(base, 'origin', name);
  fs.mkdirSync(sub, { recursive: true });
  gitIn(sub, ['init', '-q']);
  fs.writeFileSync(path.join(sub, 'f'), name);
  gitIn(sub, ['add', 'f']);
  gitIn(sub, ['commit', '-qm', 's']);
  return sub;
}

/** Repo with two committed, initialised submodules (`pre` → urlA, `keep` → urlC) so both exist before any dispatch. */
function initGitRepo(): { readonly repoRoot: string; readonly base: string; readonly urlA: string; readonly urlB: string; readonly urlC: string } {
  const base = mkTempDir('berry-r8-subcfg-');
  const repoRoot = path.join(base, 'repo');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools', 'vendor']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 0;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 0;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  gitIn(repoRoot, ['init', '-q', '-b', 'main']);
  gitIn(repoRoot, ['add', '.']);
  gitIn(repoRoot, ['commit', '-qm', 'init']);
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  const urlA = makeSubOrigin(base, 'a');
  const urlB = makeSubOrigin(base, 'b');
  const urlC = makeSubOrigin(base, 'c');
  gitIn(repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'pre', urlA, 'vendor/pre']);
  gitIn(repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'keep', urlC, 'vendor/keep']);
  gitIn(repoRoot, ['add', '.']);
  gitIn(repoRoot, ['commit', '-qm', 'second']);
  return { repoRoot, base, urlA, urlB, urlC };
}

function setupActiveRun() {
  const { repoRoot, base, urlA, urlB, urlC } = initGitRepo();
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  const baseSha = gitIn(repoRoot, ['rev-parse', 'HEAD']);
  for (const d of [dshHome, homeDir]) fs.mkdirSync(d, { recursive: true });
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-r8';
  const sessionId = 'sess-r8';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'EXECUTING', originalObjective: 'r8', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**', 'tests/**'], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {}, proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const deps: FirewallBridgeDeps = { state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots: new Map<string | symbol, PreDispatchSnapshot>() };
  const exec = (name: string, args: Record<string, unknown>): DshToolExecution => ({ token: `${name}-${Math.random()}`, name, arguments: args, sessionId, cwd: repoRoot });
  const run = (command: string): Promise<DshToolResult> => wrapToolExecution(exec('bash', { command }), async () => {
    try {
      return { isError: false, content: execFileSync('bash', ['-c', command], { cwd: repoRoot, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { isError: true, content: String((e as { stderr?: string }).stderr ?? e) };
    }
  }, deps);
  return { repoRoot, base, urlA, urlB, urlC, run };
}
type H = ReturnType<typeof setupActiveRun>;
const text = (r: DshToolResult): string => extractResultText(typeof r.content === 'string' ? [{ type: 'text', text: r.content }] : r.content);
const read = (p: string): string => fs.readFileSync(p, 'utf8');

describe('R8 — `.git/config` submodule.<name>.url rolled back with a tampered .gitmodules rewrite', () => {
  it('a module initialised in-dispatch leaves no `submodule.<name>.url` key behind', async () => {
    const h = setupActiveRun();
    const gitmodulesBefore = read(path.join(h.repoRoot, '.gitmodules'));
    const fresh = makeSubOrigin(h.base, 'fresh');
    const sha = gitIn(fresh, ['rev-parse', 'HEAD']);
    expect(cfgSubmoduleKeys(h.repoRoot).sort()).toEqual(['submodule.keep.url', 'submodule.pre.url']);
    const cmd =
      `rm tests/locked.test.ts && printf '[submodule "r8mod"]\\n\\tpath = tests/locked.test.ts\\n\\turl = ${fresh}\\n' > .gitmodules && ` +
      `git update-index --add --cacheinfo 160000,${sha},tests/locked.test.ts && ` +
      `git -c protocol.file.allow=always submodule update --init tests/locked.test.ts`;
    const res = await h.run(cmd);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(cfg(h.repoRoot, 'submodule.r8mod.url')).toBe('');
    expect(cfgSubmoduleKeys(h.repoRoot).sort()).toEqual(['submodule.keep.url', 'submodule.pre.url']);
    expect(text(res)).toMatch(/submodule config rolled back: submodule\.r8mod\.url removed/);
    // The pre-existing .gitmodules (two committed modules) is byte-identical to the pre-dispatch copy.
    expect(read(path.join(h.repoRoot, '.gitmodules'))).toBe(gitmodulesBefore);
    expect(read(path.join(h.repoRoot, 'tests', 'locked.test.ts'))).toBe('export const locked = true;\n');
  }, 20_000);

  it('a pre-existing module url rewritten in-dispatch is restored to the pre-dispatch value', async () => {
    const h = setupActiveRun();
    expect(cfg(h.repoRoot, 'submodule.pre.url')).toBe(h.urlA);
    const gitmodulesBefore = read(path.join(h.repoRoot, '.gitmodules'));
    const cmd =
      `sed -i.bak "s#${h.urlA}#${h.urlB}#" .gitmodules && rm -f .gitmodules.bak && ` +
      `git -c protocol.file.allow=always submodule sync vendor/pre`;
    const res = await h.run(cmd);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(cfg(h.repoRoot, 'submodule.pre.url')).toBe(h.urlA);
    expect(read(path.join(h.repoRoot, '.gitmodules'))).toBe(gitmodulesBefore);
    expect(text(res)).toMatch(/submodule config rolled back: submodule\.pre\.url restored/);
    // Its pre-existing administration directory is untouched.
    expect(fs.existsSync(path.join(h.repoRoot, '.git', 'modules', 'pre'))).toBe(true);
  }, 20_000);

  it('a pre-existing module the dispatch never touched keeps its url and is absent from the detail', async () => {
    const h = setupActiveRun();
    const cmd =
      `sed -i.bak "s#${h.urlA}#${h.urlB}#" .gitmodules && rm -f .gitmodules.bak && ` +
      `git -c protocol.file.allow=always submodule sync vendor/pre`;
    const res = await h.run(cmd);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(cfg(h.repoRoot, 'submodule.keep.url')).toBe(h.urlC);
    expect(text(res)).not.toContain('submodule.keep.url');
    expect(fs.existsSync(path.join(h.repoRoot, '.git', 'modules', 'keep'))).toBe(true);
  }, 20_000);

  it('a dispatch that does not touch submodule configuration writes nothing to .git/config', async () => {
    const h = setupActiveRun();
    const before = cfgSubmoduleKeys(h.repoRoot).sort();
    await h.run('echo "export const v = 2;" > src/app.ts');
    expect(cfgSubmoduleKeys(h.repoRoot).sort()).toEqual(before);
    expect(cfg(h.repoRoot, 'submodule.pre.url')).toBe(h.urlA);
  });
});
