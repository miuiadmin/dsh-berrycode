/**
 * Wave 103 — confirmed FSM close/advance hardening (AUD-01…AUD-07):
 * host-derived physical diff, pause-origin resume, tree-bound oracle freshness,
 * subdirectory git detection, close-edge writer gates, fail-closed invariant evidence,
 * and active-unit liveness/revision checks. Each case is a regression for a probed bypass.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeInvariants,
  transitionRun,
  type InvariantEvidence,
  type OracleExecutionReceipt,
  type RunSnapshot,
} from '../packages/core/src/index.js';
import { SqliteStateStore, type CreateRunInput } from '../packages/engines/src/index.js';
import { executeBerryCommand } from '../packages/dsh-host/src/commands.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl, buildRunSnapshot } from '../packages/dsh-host/src/service.js';
import { createBerryToolDefinitions } from '../packages/dsh-host/src/tools.js';

const tempDirs: string[] = [];
const stores: SqliteStateStore[] = [];

afterEach(() => {
  while (stores.length > 0) {
    try { stores.pop()!.close(); } catch { /* closed */ }
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function initRepo(prefix: string, files: Readonly<Record<string, string>> = {}): { root: string; head: string } {
  const root = temp(prefix);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'Wave 103']);
  git(root, ['config', 'user.email', 'wave103@berrycode.local']);
  for (const [rel, text] of Object.entries({ 'README.md': '# wave103\n', ...files })) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
  return { root, head: git(root, ['rev-parse', 'HEAD']) };
}
function openStore(): SqliteStateStore {
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  stores.push(store);
  return store;
}
function createRun(store: SqliteStateStore, overrides: Partial<CreateRunInput> = {}): string {
  const ws = overrides.workspaceRoot ?? temp('wave103-ws-');
  store.createRun({
    runId: 'run-w103', workspaceRoot: ws, ownerSessionId: 'sess-w103', ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'SCOPING', originalObjective: 'Wave 103 FSM hardening', baseCommitSha: '0'.repeat(40), ...overrides,
  });
  return ws;
}
function passReceipt(oracleId: string): OracleExecutionReceipt {
  return { oracleId, ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0, coveredPaths: [], v8DiffCoverage: null, summary: 'ok' };
}
function host(workspaceRoot: string, tier: 2 | 3 = 2) {
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  const service = new BerrycodeServiceImpl(state);
  const store = openStore();
  state.stores.set(workspaceRoot, store);
  state.latchSessionRun('sess-w103', 'run-w103', workspaceRoot, tier);
  store.createRun({ runId: 'run-w103', workspaceRoot, ownerSessionId: 'sess-w103', ownerPid: process.pid, leaseMs: 60_000, tier, state: 'SCOPING', originalObjective: 'Wave 103', baseCommitSha: '0'.repeat(40) });
  const defs = createBerryToolDefinitions(service, state);
  const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) => defs.find((d) => d.name === tool)!.execute(args, { token: 't', name: tool, arguments: args, sessionId: 'sess-w103', agent: { id: 'a', sessionId: 'sess-w103' } } as never);
  const body = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) => JSON.parse(String((await call(tool, args)).content)) as Record<string, unknown>;
  return { state, service, store, call, body };
}
function allGreen(overrides: Partial<InvariantEvidence> = {}): InvariantEvidence {
  return { controlPlaneOk: true, antiSlopOk: true, architectureOk: true, ledgerOk: true, attestationOk: true, ...overrides };
}
function closedSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-w103', tier: 2, state: 'VERIFYING', outcome: null, workspaceTreeEpoch: 1, objectiveRevision: 1,
    ultracodeClarified: false, humanAmendAuthorized: false, activeUnitId: 'U-1', activeUnitHasDiff: true, cleanWorkspace: true,
    backgroundWriters: 0, pendingFirewallRollbacks: 0, pendingAmendments: 0, unitsDoneSinceAssess: 0, remediationRounds: 0,
    maxRemediationRounds: 3, lastAssessEpoch: null, lastAssessVerdict: null,
    budget: { maxUsd: null, spentUsd: 0, maxTokens: null, spentTokens: 0, maxHours: null, elapsedHours: 0 },
    requirements: [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Feature', revisionIntroduced: 1 }],
    units: [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Feature', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/feature.mjs'], retryRung: 0, status: 'done', commitSha: null }],
    oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 }],
    invariantEvidence: allGreen(), ...overrides,
  };
}
function closeVerdict(snapshot: RunSnapshot): string {
  const tr = transitionRun(snapshot, { type: 'all_invariants_closed' });
  return tr.ok ? `OK:${tr.outcome}` : `${tr.code}:${tr.reason}`;
}

describe('Wave 103 FSM hardening', () => {
  it('AUD-01: submit_unit on a pristine git tree is GUARD_BLOCKED; a real scoped diff is required', async () => {
    const { root, head } = initRepo('wave103-aud01-', { 'tests/feature.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.ok(true); });\n" });
    const h = host(root);
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    expect(await h.body('berry_plan', {
      action: 'preflight', evidence: ['Fixture defines the required physical source diff'], blockingQuestions: [],
    })).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const lock = await h.body('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Feature' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, title: 'Feature', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/feature.mjs'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/feature.test.mjs'], lockedTestPaths: ['tests/feature.test.mjs'] }],
    });
    expect(lock.ok).toBe(true);
    expect((await h.body('berry_step', { action: 'claim_unit', unitId: 'U-1' })).ok).toBe(true);

    // No writes at all, and the model omits hasDiff (previously defaulted to true).
    const pristine = await h.body('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(pristine).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(h.store.getActiveRun(root)?.state).toBe('EXECUTING');

    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/feature.mjs'), 'export const feature = () => 42;\n');
    const withDiff = await h.body('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(withDiff).toMatchObject({ ok: true, unitStatus: 'done' });
    expect(head).toHaveLength(40);
  });

  it('AUD-02: resume from a SCOPING pause (and a crashed SCOPING run) returns to SCOPING, never EXECUTING', async () => {
    const ws = temp('wave103-aud02-');
    const state = new BerrycodeRuntimeState(), service = new BerrycodeServiceImpl(state), store = openStore();
    state.stores.set(ws, store);
    state.latchSessionRun('sess-a', 'run-paused', ws, 2);
    store.createRun({ runId: 'run-paused', workspaceRoot: ws, ownerSessionId: 'sess-a', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'SCOPING', originalObjective: 'Paused scoping', baseCommitSha: '0'.repeat(40) });
    const deps = { state, service };
    const ctx = { sessionId: 'sess-a', workspaceRoot: ws };
    expect((await executeBerryCommand('/berry pause', ctx, deps)).ok).toBe(true);
    const resumed = await executeBerryCommand('/berry resume', ctx, deps);
    expect(resumed.ok).toBe(true);
    expect(store.getActiveRun(ws)?.state).toBe('SCOPING');
    expect(store.listEvents('run-paused').some((e) => JSON.parse(e.payloadJson).event === 'resume_exec')).toBe(false);

    const crashStore = openStore(), crashWs = temp('wave103-aud02-crash-');
    const crashState = new BerrycodeRuntimeState(), crashService = new BerrycodeServiceImpl(crashState);
    crashState.stores.set(crashWs, crashStore);
    crashStore.createRun({ runId: 'run-crash-scope', workspaceRoot: crashWs, ownerSessionId: 'dead-sess', ownerPid: 999_999, leaseMs: 60_000, tier: 2, state: 'SCOPING', originalObjective: 'Crashed scoping', baseCommitSha: '0'.repeat(40) });
    const crashRes = await executeBerryCommand('/berry resume', { sessionId: 'new-sess', workspaceRoot: crashWs }, { state: crashState, service: crashService });
    expect(crashRes.ok).toBe(true);
    expect(crashStore.getActiveRun(crashWs)?.state).toBe('SCOPING');
    expect(crashStore.listEvents('run-crash-scope').filter((e) => JSON.parse(e.payloadJson).event === 'resume_exec')).toHaveLength(0);
  });

  it('AUD-03: an oracle proof that predates the current workspace tree (or an uncovered edit) cannot close', () => {
    const ws = temp('wave103-aud03-'), store = openStore();
    createRun(store, { workspaceRoot: ws, state: 'VERIFYING' });
    store.upsertRequirements('run-w103', [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Feature', revisionIntroduced: 1 }]);
    store.upsertUnits('run-w103', [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Feature', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/feature.mjs'], retryRung: 0, status: 'done', commitSha: null }]);
    store.upsertOracles('run-w103', [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    const closed = (): RunSnapshot => {
      const run = store.runInShortTx((tx) => tx.getRun('run-w103'))!;
      return buildRunSnapshot(run, store.runInShortTx((tx) => tx.listRequirements('run-w103')), store.runInShortTx((tx) => tx.listUnits('run-w103')), store.runInShortTx((tx) => tx.listOracles('run-w103')), { invariantEvidence: allGreen() });
    };
    expect(computeInvariants(closed()).i1RequirementToProof).toBe(true);

    // Post-proof edit outside the oracle's dep_index: fail-closed invalidation must stale every live oracle.
    expect(store.invalidateOraclesByPaths('run-w103', ['src/feature.mjs'])).toEqual([]);
    const run = store.runInShortTx((tx) => tx.getRun('run-w103'))!;
    expect(run.workspaceTreeEpoch).toBe(1);
    // The oracle status is untouched; tree-epoch binding alone must mark the proof stale.
    expect(store.runInShortTx((tx) => tx.listOracles('run-w103'))[0]).toMatchObject({ proofStatus: 'proven', provenEpoch: 0 });
    const tr = transitionRun(closed(), { type: 'all_invariants_closed' });
    expect(tr.ok).toBe(false);
    if (!tr.ok) expect(tr.reason).toContain('I1');

    // Even with a fresh-looking dirtyEpoch, a proof bound to an older tree epoch is stale.
    expect(closeVerdict(closedSnapshot({ workspaceTreeEpoch: 2, oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: [], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 }] }))).toContain('I1');
  });

  it('AUD-04: a workspaceRoot that is a git subdirectory still runs diff/arch guards against the repo root', async () => {
    const { root } = initRepo('wave103-aud04-', { 'pkg/src/ok.ts': 'export const ok = 1;\n' });
    const pkg = join(root, 'pkg');
    const h = host(pkg);
    h.store.updateRunFields('run-w103', { state: 'VERIFYING' });
    h.store.upsertRequirements('run-w103', [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Feature', revisionIntroduced: 1 }]);
    h.store.upsertUnits('run-w103', [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Feature', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null }]);
    h.store.upsertOracles('run-w103', [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: [], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    writeFileSync(join(pkg, 'src/ok.ts'), 'export function bad() { try { return 1; } catch {} }\n');
    const close = await h.body('berry_step', { action: 'close', finalSummary: 'should not close' });
    expect(close).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(close.detail)).toContain('I3');
  });

  it('AUD-05: close enforces the same background-writer / pending-rollback gates as unit_ready', () => {
    expect(closeVerdict(closedSnapshot({ backgroundWriters: 4 }))).toContain('BACKGROUND_JOB_ACTIVE');
    expect(closeVerdict(closedSnapshot({ pendingFirewallRollbacks: 2 }))).toContain('FIREWALL_BLOCKED');
    expect(closeVerdict(closedSnapshot())).toContain('OK:completed');
  });

  it('AUD-06: snapshot invariant evidence defaults to false; local T2 assess cannot bless unverified I2-I5', async () => {
    const h = host(temp('wave103-aud06-'));
    const run = h.store.runInShortTx((tx) => tx.getRun('run-w103'))!;
    const snap = buildRunSnapshot(run, [], [], []);
    expect(snap.invariantEvidence).toEqual({ controlPlaneOk: false, antiSlopOk: false, architectureOk: false, ledgerOk: false, attestationOk: true });

    const { root } = initRepo('wave103-aud06-git-', { 'src/slop.ts': 'export const ok = 1;\n' });
    const g = host(root);
    g.store.updateRunFields('run-w103', { state: 'EXECUTING' });
    g.store.upsertRequirements('run-w103', [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Feature', revisionIntroduced: 1 }]);
    g.store.upsertUnits('run-w103', [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Feature', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null }]);
    g.store.upsertOracles('run-w103', [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: [], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    writeFileSync(join(root, 'src/slop.ts'), 'export const ok = () => { try { return 1; } catch {} };\n');
    const assessed = await g.body('berry_step', { action: 'assess' });
    expect(assessed.verdict).not.toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(assessed.verdict).toBe('CONTINUE');
  });

  it('AUD-07: ghost/retired/done units and unmet dependsOn cannot advance or be claimed', async () => {
    const ghost = transitionRun(closedSnapshot({ state: 'EXECUTING', activeUnitId: 'ghost', units: [] }), { type: 'unit_ready' });
    expect(ghost.ok).toBe(false);
    if (!ghost.ok) expect(ghost.code).toBe('GUARD_BLOCKED');

    const ws = temp('wave103-aud07-'), store = openStore();
    createRun(store, { workspaceRoot: ws, state: 'VERIFYING' });
    store.upsertUnits('run-w103', [
      { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Active', reqIds: [], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'in_progress', commitSha: null },
      { unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Blocked', reqIds: [], dependsOn: ['U-1'], allowedWriteGlobs: ['src/b.ts'], retryRung: 0, status: 'pending', commitSha: null },
      { unitId: 'U-3', parentId: null, kind: 'task', seq: 3, wave: 1, isSketch: false, title: 'Done', reqIds: [], dependsOn: [], allowedWriteGlobs: ['src/c.ts'], retryRung: 0, status: 'done', commitSha: null },
    ]);
    store.updateRunFields('run-w103', { activeUnitId: 'U-1' });
    const reconciled = store.reconcileAmendment({ runId: 'run-w103', newObjective: 'Rev 2', supersededReqIds: [], addedReqs: [], impactedUnitIds: ['U-1'] });
    expect(reconciled.retiredUnitIds).toEqual(['U-1']);
    expect(store.runInShortTx((tx) => tx.getRun('run-w103'))?.activeUnitId).toBeNull();
    expect(store.runInShortTx((tx) => tx.listUnits('run-w103')).find((u) => u.unitId === 'U-1')?.status).toBe('retired');

    const h = host(temp('wave103-aud07-h-'));
    h.store.upsertUnits('run-w103', [
      { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Active', reqIds: [], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'in_progress', commitSha: null },
      { unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Blocked', reqIds: [], dependsOn: ['U-1'], allowedWriteGlobs: ['src/b.ts'], retryRung: 0, status: 'pending', commitSha: null },
      { unitId: 'U-3', parentId: null, kind: 'task', seq: 3, wave: 1, isSketch: false, title: 'Done', reqIds: [], dependsOn: [], allowedWriteGlobs: ['src/c.ts'], retryRung: 0, status: 'done', commitSha: null },
    ]);
    expect(await h.body('berry_step', { action: 'claim_unit', unitId: 'U-2' })).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(await h.body('berry_step', { action: 'submit_unit', unitId: 'U-3' })).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    h.store.updateRunFields('run-w103', { state: 'SCOPING' });
    expect(await h.body('berry_step', { action: 'claim_unit', unitId: 'U-1' })).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
  });
});
