/**
 * V2-R3 state/token hardening (dsh-host side): S2 resume refusal under CONTROL_PLANE_TAMPERED, A3 token/run binding,
 * S3 exact-token-only consumption, and the pinned tamper halt message + `/berry abort` pass-through.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { mintOutOfBandAuthToken, resolveAuthTokenDir, SqliteStateStore } from '@berrycode/engines';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  attachPreStepGateBridge,
  executeBerryCommand,
  type DshAgent,
  type DshContext,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshUserMessage,
} from '../src/index.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

type PreStep = (p: DshPreStepPayload, n: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;
type Inbox = (raw: unknown) => unknown;

function initRepo(): { repo: string; dshHome: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r3-host-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repo, dshHome: join(dir, 'dsh') };
}

function repoHashOf(repo: string): string {
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo }).toString().trim();
  return createHash('sha256').update(realpathSync(resolve(repo, common))).digest('hex').slice(0, 16);
}

const userMsg = (text: string): DshUserMessage => ({
  id: `m-${text.length}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

const enterEmpty = async (): Promise<DshPreStepDecision> => ({ kind: 'enter', messages: [] });

async function setup(sessionId = 's-r3') {
  const { repo, dshHome } = initRepo();
  const state = new BerrycodeRuntimeState();
  const service = new BerrycodeServiceImpl(state);
  const deps = { state, service, config: { dshHome } };
  await executeBerryCommand('/berry build feature', { sessionId, workspaceRoot: repo }, deps);
  const binding = state.sessionToRun.get(sessionId)!;
  const store = state.stores.get(binding.workspaceRoot)!;
  const listeners = new Map<string, ((...a: unknown[]) => unknown)[]>();
  const ctx = {
    on: (ev: string, fn: (...a: unknown[]) => unknown) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      return () => {};
    },
    get: () => undefined,
  } as unknown as DshContext;
  const notices: string[] = [];
  const pendingBoots = new Map<string, Promise<unknown>>();
  const dispose = attachPreStepGateBridge(ctx, {
    state,
    service,
    config: { dshHome },
    pendingBoots,
    notifyHuman: (_c, _a, _s, text) => {
      notices.push(text);
    },
  });
  const preStep = listeners.get('agent/pre-step')![0]! as PreStep;
  const inbox = listeners.get('agent/inbox/inserted')![0]! as Inbox;
  const agent: DshAgent = { id: 'root-r3', sessionId, workspaceRoot: repo };
  return { repo, dshHome, state, service, deps, binding, store, preStep, inbox, agent, notices, pendingBoots, dispose, sessionId };
}

const runState = (h: Awaited<ReturnType<typeof setup>>, fn: (r: { state: string; pauseReason: string | null }) => void) =>
  h.store.runInShortTx((tx) => {
    const r = tx.getRun(h.binding.runId)!;
    fn({ state: r.state, pauseReason: r.pauseReason });
  });

describe('S2: /berry resume refuses a run recorded PAUSED(CONTROL_PLANE_TAMPERED)', () => {
  it('refuses resume (exec and replan) from the command path and leaves the run PAUSED', async () => {
    const h = await setup();
    await executeBerryCommand('/berry pause', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    h.store.updateRunFields(h.binding.runId, { pauseReason: 'CONTROL_PLANE_TAMPERED' });
    for (const cmd of ['/berry resume', '/berry resume replan']) {
      const res = await executeBerryCommand(cmd, { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
      expect(res.ok).toBe(false);
      expect(res.text).toMatch(/CONTROL_PLANE_TAMPERED/);
      expect(res.text).toMatch(/berrycode rollback/);
      runState(h, (r) => expect(r.state).toBe('PAUSED'));
    }
    h.dispose();
    h.store.close();
  });

  it('refuses resume through the agent/inbox/inserted pre-registration hook (no assertTamperEscapeOnly there)', async () => {
    const h = await setup();
    await executeBerryCommand('/berry pause', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    h.store.updateRunFields(h.binding.runId, { pauseReason: 'CONTROL_PLANE_TAMPERED' });
    h.inbox({ agent: h.agent, message: userMsg('/berry resume') });
    await h.pendingBoots.get(h.sessionId);
    runState(h, (r) => {
      expect(r.state).toBe('PAUSED');
      expect(r.pauseReason).toBe('CONTROL_PLANE_TAMPERED');
    });
    h.dispose();
    h.store.close();
  });

  it('keeps /berry status and /berry abort working for the TAMPERED run (abort is the in-session escape)', async () => {
    const h = await setup();
    await executeBerryCommand('/berry pause', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    h.store.updateRunFields(h.binding.runId, { pauseReason: 'CONTROL_PLANE_TAMPERED' });
    const status = await executeBerryCommand('/berry status', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    expect(status.ok).toBe(true);
    expect(status.text).toContain('pauseReason=CONTROL_PLANE_TAMPERED');
    const abort = await executeBerryCommand('/berry abort', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    expect(abort.ok).toBe(true);
    runState(h, (r) => expect(r.state).toBe('IDLE'));
    h.dispose();
    h.store.close();
  });

  it('a normally paused (HUMAN_PAUSE) run still resumes (SCOPING -> PAUSED -> SCOPING replan) and clears pause_reason', async () => {
    const h = await setup();
    await executeBerryCommand('/berry pause', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    const res = await executeBerryCommand('/berry resume', { sessionId: h.sessionId, workspaceRoot: h.repo }, h.deps);
    expect(res.ok).toBe(true);
    runState(h, (r) => {
      expect(r.state).toBe('SCOPING');
      expect(r.pauseReason ?? null).toBeNull();
    });
    h.dispose();
    h.store.close();
  });
});

describe('pinned tamper halt + escape', () => {
  it('the CONTROL_PLANE_TAMPERED halt names `berrycode status` and `berrycode rollback`; /berry abort passes', async () => {
    const h = await setup();
    const db = new DatabaseSync(h.store.dbPath);
    try {
      db.prepare('UPDATE runs SET max_hours=999 WHERE run_id=?').run(h.binding.runId);
    } finally {
      db.close();
    }
    await expect(h.preStep({ agent: h.agent, messages: [userMsg('/berry resume')], turn: 1, step: 1 }, enterEmpty)).rejects.toThrow(
      /CONTROL_PLANE_TAMPERED/,
    );
    await expect(h.preStep({ agent: h.agent, messages: [userMsg('/berry amend x')], turn: 2, step: 1 }, enterEmpty)).rejects.toThrow(
      /berrycode status.*berrycode rollback/,
    );
    const abort = await h.preStep({ agent: h.agent, messages: [userMsg('/berry abort')], turn: 3, step: 1 }, enterEmpty);
    expect(abort).toEqual({ kind: 'enter', messages: [] });
    expect(h.notices.join('\n')).toMatch(/Aborted tampered session binding/);
    h.dispose();
    h.store.close();
  });
});

describe('A3: out-of-band token must match the target run; no binding fails closed', () => {
  it('rejects a token minted for another run and does not touch the bound run', async () => {
    const h = await setup();
    const minted = mintOutOfBandAuthToken({ dshHome: h.dshHome, repoHash: repoHashOf(h.repo), runId: 'run-somebody-else', action: 'pause' });
    await h.preStep({ agent: h.agent, messages: [userMsg(minted.token)], turn: 1, step: 1 }, enterEmpty);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('[BERRYCODE AUTH-TOKEN REJECTED]');
    expect(h.notices[0]).toContain('run-somebody-else');
    runState(h, (r) => expect(r.state).toBe('SCOPING'));
    h.dispose();
    h.store.close();
  });

  it('without a session binding the token is refused with a run-from-the-repo hint, not applied to getActiveRun', async () => {
    const h = await setup();
    const minted = mintOutOfBandAuthToken({ dshHome: h.dshHome, repoHash: repoHashOf(h.repo), runId: h.binding.runId, action: 'pause' });
    const stranger: DshAgent = { id: 'root-stranger', sessionId: 's-stranger', workspaceRoot: h.repo };
    await h.preStep({ agent: stranger, messages: [userMsg(minted.token)], turn: 1, step: 1 }, enterEmpty);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('[BERRYCODE AUTH-TOKEN REJECTED]');
    expect(h.notices[0]).toMatch(/repo|session/i);
    runState(h, (r) => expect(r.state).toBe('SCOPING'));
    h.dispose();
    h.store.close();
  });
});

describe('S3: a token is consumed only when the message is exactly the token', () => {
  it('rejects an embedded token without consuming it; the same token still works when sent alone', async () => {
    const h = await setup();
    const minted = mintOutOfBandAuthToken({ dshHome: h.dshHome, repoHash: repoHashOf(h.repo), runId: h.binding.runId, action: 'pause' });
    const metaPath = `${resolveAuthTokenDir(repoHashOf(h.repo), h.dshHome)}/${minted.tokenHash}.json`;
    const embedded = [`please ${minted.token}`, `${minted.token} now`, `do not use ${minted.token} thanks`];
    for (const text of embedded) {
      const decision = await h.preStep(
        { agent: h.agent, messages: [userMsg(text)], turn: 1, step: 1 },
        async () => ({ kind: 'enter', messages: [userMsg(text)] }),
      );
      expect(JSON.stringify(decision)).not.toContain(minted.token);
      expect(h.notices.at(-1)).toContain('[BERRYCODE AUTH-TOKEN REJECTED]');
      expect(existsSync(metaPath)).toBe(true);
      runState(h, (r) => expect(r.state).toBe('SCOPING'));
    }
    await h.preStep({ agent: h.agent, messages: [userMsg(`  ${minted.token}\n`)], turn: 2, step: 1 }, enterEmpty);
    expect(h.notices.at(-1)).not.toContain('[BERRYCODE AUTH-TOKEN REJECTED]');
    expect(existsSync(metaPath)).toBe(false);
    runState(h, (r) => expect(r.state).toBe('PAUSED'));
    h.dispose();
    h.store.close();
  });
});

describe('F4: releasing a run reconciles its background writers first', () => {
  type Releaser = (runId: string, keys: readonly string[]) => Promise<boolean>;

  function withBgJob(h: Awaited<ReturnType<typeof setup>>, key = 'bg-1') {
    h.state.bgJobSnapshots.set(key, {
      runId: h.binding.runId,
      workspaceRoot: h.binding.workspaceRoot,
      snapshot: { denyAllWrites: false } as never,
    });
    h.state.activeBackgroundWriters.set(h.binding.runId, new Set([key]));
    return key;
  }

  it('runs the registered reconcile path with the run\'s job keys before the snapshots are dropped, then releases', async () => {
    const h = await setup();
    withBgJob(h);
    const calls: string[][] = [];
    const seenSnapshots: boolean[] = [];
    const off = h.state.registerRunReleaser(async (_rid, keys) => {
      calls.push([...keys]);
      seenSnapshots.push(h.state.bgJobSnapshots.has('bg-1'));
      h.state.settleWriters([...keys]);
      return true;
    });
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    expect(calls).toEqual([['bg-1']]);
    expect(seenSnapshots).toEqual([true]);
    expect([...h.state.bgJobSnapshots.values()].some((v) => v.runId === h.binding.runId)).toBe(false);
    runState(h, (r) => {
      expect(r.state).toBe('SCOPING');
      expect(r.pauseReason ?? null).toBeNull();
    });
    off();
    h.dispose();
    h.store.close();
  });

  it('marks the run PAUSED(CONTROL_PLANE_TAMPERED) when reconcile is impossible (releaser refuses), then releases', async () => {
    const h = await setup();
    withBgJob(h);
    h.state.registerRunReleaser(async () => false);
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    expect([...h.state.bgJobSnapshots.values()].some((v) => v.runId === h.binding.runId)).toBe(false);
    runState(h, (r) => {
      expect(r.state).toBe('PAUSED');
      expect(r.pauseReason).toBe('CONTROL_PLANE_TAMPERED');
    });
    // The fail-closed shape stays openable (S1 exception) and resume is refused (S2).
    expect(() => SqliteStateStore.open({ dbPath: h.store.dbPath, readOnly: true }).close()).not.toThrow();
    h.dispose();
    h.store.close();
  });

  it('fails closed when writers/snapshots exist but no reconcile path is registered', async () => {
    const h = await setup();
    withBgJob(h);
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    runState(h, (r) => expect(r.pauseReason).toBe('CONTROL_PLANE_TAMPERED'));
    h.dispose();
    h.store.close();
  });

  it('does nothing when the run has no writers and no snapshots', async () => {
    const h = await setup();
    let called = 0;
    h.state.registerRunReleaser(async () => {
      called += 1;
      return true;
    });
    h.state.clearSessionRun(h.sessionId);
    await h.state.awaitRunReleased(h.binding.runId);
    expect(called).toBe(0);
    runState(h, (r) => expect(r.state).toBe('SCOPING'));
    h.dispose();
    h.store.close();
  });
});

describe('S1 residual 3: /berry start never leaves a non-IDLE row without its start_run transition', () => {
  it('creates the row IDLE and promotes it to SCOPING inside the start_run transition transaction', async () => {
    const { repo, dshHome } = initRepo();
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);
    const seenStates: string[] = [];
    let createdId: string | null = null;
    const orig = SqliteStateStore.prototype.runInShortTx;
    const origCreate = SqliteStateStore.prototype.createRun;
    SqliteStateStore.prototype.createRun = function patchedCreate(this: SqliteStateStore, input) {
      createdId = input.runId;
      return origCreate.call(this, input);
    } as typeof origCreate;
    SqliteStateStore.prototype.runInShortTx = function patched(this: SqliteStateStore, fn) {
      return orig.call(this, (tx) => {
        const run = createdId ? tx.getRun(createdId) : null;
        if (run) seenStates.push(run.state);
        return fn(tx);
      });
    } as typeof orig;
    try {
      // createRun's own tx sees no row yet; the start_run tx must observe IDLE and leave SCOPING.
      await executeBerryCommand('/berry build feature', { sessionId: 's-start', workspaceRoot: repo }, { state, service, config: { dshHome } });
      SqliteStateStore.prototype.runInShortTx = orig;
      SqliteStateStore.prototype.createRun = origCreate;
      const runId = [...state.sessionToRun.values()][0]!.runId;
      const store = state.stores.get([...state.sessionToRun.values()][0]!.workspaceRoot)!;
      const run = store.runInShortTx((tx) => tx.getRun(runId))!;
      expect(run.state).toBe('SCOPING');
      expect(store.listEvents(runId).map((e) => e.kind)).toEqual(['transition']);
      // Pre-change the row was born SCOPING, so no transaction could ever observe it as IDLE.
      expect(seenStates[0]).toBe('IDLE');
      // The persisted shape survives reopen (open-time consistency + anchor).
      store.close();
      expect(() => SqliteStateStore.open({ dbPath: store.dbPath }).close()).not.toThrow();
      state.disposeAllStores();
    } finally {
      SqliteStateStore.prototype.runInShortTx = orig;
      SqliteStateStore.prototype.createRun = origCreate;
    }
  });
});

