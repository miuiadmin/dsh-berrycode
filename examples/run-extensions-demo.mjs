#!/usr/bin/env node
/**
 * End-to-end developer demo for all 3 official optional extensions (outside core LOC budget).
 * Run with: node examples/run-extensions-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const MUTATOR_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-mutator/src/index.ts');
const COCKPIT_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-cockpit/src/index.ts');
const PARALLEL_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-parallel/src/index.ts');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

function ensureBuiltBundles() {
  if (existsSync(HOST_BUNDLE)) return;
  execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
}

function createTempSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-berrycode-ext-demo-'));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const slotsDir = join(root, 'slots');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(slotsDir, { recursive: true });

  writeFileSync(
    join(repoRoot, 'src/guard.mjs'),
    [
      'export function hasClearance(level, required = 3) {',
      '  return level >= required;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  // Intentionally weak initial test: skips exact boundary level === required (3)
  writeFileSync(
    join(repoRoot, 'tests/guard.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('hasClearance allows high level and denies low level', async () => {",
      "  const { hasClearance } = await import(new URL('../src/guard.mjs', import.meta.url));",
      '  assert.equal(hasClearance(5, 3), true);',
      '  assert.equal(hasClearance(1, 3), false);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/policy.mjs'),
    'export const AUTH_POLICY = {\n  version: 1,\n  enforceBoundary: false,\n};\n',
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'tests/policy.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('AUTH_POLICY enables boundary enforcement on v2', async () => {",
      "  const { AUTH_POLICY } = await import(new URL('../src/policy.mjs', import.meta.url));",
      '  assert.equal(AUTH_POLICY.version, 2);',
      '  assert.equal(AUTH_POLICY.enforceBoundary, true);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Extensions Demo']);
  git(['config', 'user.email', 'ext-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed auth guard and policy fixture']);
  return { root, repoRoot, dshHome, slotsDir };
}

function createExtensionDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const routes = new Map();
  const guards = [];
  const cleanups = [];
  let tokenSeq = 0;

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: 'goal-ext-demo-1', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: async () => { throw new Error('Unexpected workflowEngine.start() call'); } },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    http: {
      get: (path, handler) => {
        routes.set(path, handler);
        return () => routes.delete(path);
      },
    },
    commands: {
      register: (def) => {
        commandsMap.set(def.name, def);
        return () => commandsMap.delete(def.name);
      },
    },
    tools: {
      register: (def) => {
        toolsMap.set(def.name, def);
        return () => toolsMap.delete(def.name);
      },
      guard: (fn) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      get: (toolName) => toolsMap.get(toolName),
    },
  };

  const ctx = {
    ...services,
    get: (svcName) => services[svcName],
    provide: (svcName, val) => {
      services[svcName] = val;
      ctx[svcName] = val;
    },
    inject: (deps, cb) => {
      if (deps.every((d) => d in services)) return cb(ctx);
      return () => {};
    },
    on: (event, fn, opts) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        const i = cur ? cur.indexOf(fn) : -1;
        if (i >= 0) cur.splice(i, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => { if (typeof dispose === 'function') dispose(); };
    },
  };

  async function dispatch(exec, leaf) {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = await fn(exec);
      if (decision?.kind === 'deny') {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async () => (idx < middlewares.length ? middlewares[idx++](exec, next) : leaf());
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) await fn(exec, result);
    return result;
  }

  return {
    ctx,
    routes,
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const def = toolsMap.get(toolName);
      const exec = { token: `tok-${++tokenSeq}`, name: toolName, arguments: args, sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, agent: execCtx.agent };
      return dispatch(exec, () => def.execute(args, exec));
    },
    dispatchTool: async (toolName, args, execCtx, leaf) => {
      const exec = { token: `tok-${++tokenSeq}`, name: toolName, arguments: args, sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, agent: execCtx.agent };
      return dispatch(exec, leaf);
    },
    dispose: () => { while (cleanups.length > 0) cleanups.pop()?.(); },
  };
}

const parseJson = (res) => JSON.parse(String(res.content));

const tmpBefore = new Set(
  readdirSync(tmpdir()).filter((f) => f.startsWith('berry-mutator-') || f.startsWith('berry-slot-')),
);

let sandbox;
let host;
let retainedModule;
let disposeMutator;
let cockpitHandle;
let disposeParallel;

try {
  console.log('=== dsh-berrycode Optional Extensions End-to-End Demo ===');

  // Stage 1: Sandbox, built host bundle boot, and Cordis inject=['berrycode'] mount
  stage(1, 'Sandbox, Core Bundle Boot & Extension Mount (inject = ["berrycode"])');
  ensureBuiltBundles();
  sandbox = createTempSandbox();
  const { repoRoot, dshHome, slotsDir } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  const mutatorMod = await import(pathToFileURL(MUTATOR_ENTRY).href);
  const cockpitMod = await import(pathToFileURL(COCKPIT_ENTRY).href);
  const parallelMod = await import(pathToFileURL(PARALLEL_ENTRY).href);
  retainedModule = hostMod;

  for (const ext of [mutatorMod, cockpitMod, parallelMod]) {
    assert.deepEqual([...ext.inject], ['berrycode'], `${ext.name} must declare inject=['berrycode']`);
  }

  host = createExtensionDemoHost();
  const service = hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;
  assert.equal(host.ctx.get('berrycode'), service);

  // Mount dsh-berrycode-mutator via inject = ['berrycode']
  disposeMutator = host.ctx.inject(mutatorMod.inject, (c) =>
    mutatorMod.apply(c, { targetPaths: ['src/guard.mjs'], maxMutants: 4 }),
  );

  // Mount dsh-berrycode-cockpit via inject = ['berrycode'] with a strict read-only audit proxy
  const cockpitAccessedKeys = new Set();
  let cockpitSummaryCalls = 0;
  cockpitHandle = host.ctx.inject(cockpitMod.inject, (c) => {
    const raw = c.get('berrycode');
    const readOnlyBerrycode = new Proxy(
      {
        getActiveRunSummary(sid) {
          cockpitSummaryCalls += 1;
          return raw.getActiveRunSummary(sid);
        },
      },
      {
        get(target, prop, receiver) {
          if (typeof prop === 'string') {
            cockpitAccessedKeys.add(prop);
            if (prop !== 'getActiveRunSummary') {
              throw new Error(`dsh-berrycode-cockpit attempted forbidden BerrycodeService.${prop} access`);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    return cockpitMod.apply({ berrycode: readOnlyBerrycode, http: c.http, effect: c.effect });
  });

  // Mount dsh-berrycode-parallel via inject = ['berrycode']
  disposeParallel = host.ctx.inject(parallelMod.inject, (c) =>
    parallelMod.apply(c, { repoRoot, baseDir: slotsDir }),
  );

  assert.deepEqual(service.getVerifiers().map((v) => v.id), ['dsh-berrycode-mutator']);
  assert.equal(host.routes.has('/api/berrycode.v1/status'), true);
  assert.notEqual(service.getWorkspaceSlot(), null);

  const sessionId = 'sess-ext-demo';
  const agent = { id: 'lead-ext-demo', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  const startReply = await host.runCommand(
    'berry',
    '"Harden auth guard and policy via optional extensions"',
    execCtx,
  );
  const store = state.stores.get(repoRoot);
  const runId = store.getActiveRun(repoRoot).runId;

  const locked = parseJson(await host.callTool('berry_plan', {
    action: 'lock_plan',
    reqs: [
      { reqId: 'REQ-1', kind: 'REQ', statement: 'Pin exact clearance boundary >= in src/guard.mjs' },
      { reqId: 'REQ-2', kind: 'REQ', statement: 'Promote auth policy v2 in src/policy.mjs via isolated worktree slot' },
    ],
    units: [
      { unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'Harden auth guard boundary', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/guard.mjs'] },
      { unitId: 'u-2', kind: 'task', seq: 2, wave: 1, title: 'Promote auth policy v2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/policy.mjs'] },
    ],
    oracles: [
      { oracleId: 'orc-guard', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', 'tests/guard.test.mjs'], lockedTestPaths: ['tests/guard.test.mjs'], timeoutTier: 'fast_30s' },
      { oracleId: 'orc-policy', reqIds: ['REQ-2'], kind: 'unit', argv: [process.execPath, '--test', 'tests/policy.test.mjs'], lockedTestPaths: ['tests/policy.test.mjs'], timeoutTier: 'fast_30s' },
    ],
  }, execCtx));
  assert.equal(locked.ok, true);

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Slots base dir : ${slotsDir}`);
  console.log(`Loaded bundle  : packages/dsh-host/lib/index.js (${hostMod.name})`);
  console.log(`Mounted exts   : ${mutatorMod.name}, ${cockpitMod.name}, ${parallelMod.name} (inject=["berrycode"])`);
  console.log(`Active run     : ${runId} (${startReply.split(':')[0]}) | reqs=2, units=2`);

  // Stage 2: dsh-berrycode-mutator catches surviving >= -> > mutant, then passes after test strengthening
  stage(2, 'dsh-berrycode-mutator: Surviving Mutant Catch & Strengthened Test Pass');
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).ok, true);

  const guardCode = [
    '/** Critical auth guard: caller must meet or exceed required clearance level. */',
    'export function hasClearance(level, required = 3) {',
    '  return level >= required;',
    '}',
    '',
  ].join('\n');
  const guardFile = join(repoRoot, 'src/guard.mjs');
  const writeGuard = await host.dispatchTool('write', { file_path: 'src/guard.mjs', content: guardCode }, execCtx, async () => {
    writeFileSync(guardFile, guardCode, 'utf8');
    return { isError: false, content: 'wrote src/guard.mjs' };
  });
  assert.equal(writeGuard.isError, false);

  // First submit_unit runs registered dsh-berrycode-mutator against weak tests/guard.test.mjs
  const weakSubmit = parseJson(await host.callTool('berry_step', {
    action: 'submit_unit',
    unitId: 'u-1',
    changedPaths: ['src/guard.mjs'],
  }, execCtx));
  assert.equal(weakSubmit.ok, false);
  assert.equal(weakSubmit.code, 'ORACLE_FAILED');
  const weakReceipt = weakSubmit.receipts[0];
  assert.equal(weakReceipt.ok, false);
  assert.equal(weakReceipt.errorCode, 'ORACLE_FAILED');
  assert.equal(weakReceipt.failedCount, 1);
  assert.ok(weakReceipt.summary.includes('src/guard.mjs:3(>= -> >)'));
  assert.equal(readFileSync(guardFile, 'utf8'), guardCode);
  console.log(`Weak test run  : BLOCKED (${weakSubmit.code}) | ${weakReceipt.summary}`);
  console.log('Live guard file: untouched on disk (mutated only in isolated temp copy)');

  // Strengthen tests/guard.test.mjs via human-authorized /berry amend + lock_plan to pin level === required (3)
  await host.runCommand('berry', 'amend "Strengthen guard boundary oracle in tests/guard.test.mjs"', execCtx);
  const amended = parseJson(await host.callTool('berry_plan', {
    action: 'amend',
    newObjective: 'Harden auth guard (pin >= boundary) and promote auth policy v2',
    impactedUnitIds: [],
  }, execCtx));
  assert.equal(amended.ok, true);

  const strongTestCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    "test('hasClearance pins exact >= boundary and rejects below threshold', async () => {",
    "  const { hasClearance } = await import(new URL('../src/guard.mjs', import.meta.url));",
    '  assert.equal(hasClearance(5, 3), true);',
    '  assert.equal(hasClearance(3, 3), true);',
    '  assert.equal(hasClearance(2, 3), false);',
    '});',
    '',
  ].join('\n');
  writeFileSync(join(repoRoot, 'tests/guard.test.mjs'), strongTestCode, 'utf8');

  const relocked = parseJson(await host.callTool('berry_plan', {
    action: 'lock_plan',
    oracles: [
      { oracleId: 'orc-guard', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', 'tests/guard.test.mjs'], lockedTestPaths: ['tests/guard.test.mjs'], timeoutTier: 'fast_30s' },
    ],
  }, execCtx));
  assert.equal(relocked.ok, true);
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).ok, true);

  const strongSubmit = parseJson(await host.callTool('berry_step', {
    action: 'submit_unit',
    unitId: 'u-1',
    changedPaths: ['src/guard.mjs'],
  }, execCtx));
  assert.equal(strongSubmit.ok, true);
  assert.equal(strongSubmit.unitStatus, 'done');
  const strongReceipt = strongSubmit.receipts[0];
  assert.equal(strongReceipt.ok, true);
  assert.equal(strongReceipt.passedCount, 1);
  assert.equal(strongReceipt.failedCount, 0);
  assert.ok(strongReceipt.summary.includes('0 survived'));
  assert.equal(readFileSync(guardFile, 'utf8'), guardCode);
  console.log(`Strong test run: PASS | ${strongReceipt.summary}`);

  // Stage 3: dsh-berrycode-cockpit read-only HTTP status + sidebar drawer via getActiveRunSummary only
  stage(3, 'dsh-berrycode-cockpit: Read-Only /api/berrycode.v1/status & Sidebar Drawer');
  const statusHandler = host.routes.get('/api/berrycode.v1/status');
  assert.equal(typeof statusHandler, 'function');

  const getRes = statusHandler({ method: 'GET', path: '/api/berrycode.v1/status', query: { sessionId } });
  assert.equal(getRes.status, 200);
  assert.ok(getRes.headers['content-type'].includes('application/json'));
  const statusPayload = JSON.parse(getRes.body);
  assert.equal(statusPayload.ok, true);
  assert.equal(statusPayload.apiVersion, 'berrycode.v1');
  assert.equal(statusPayload.readOnly, true);
  assert.equal(statusPayload.active, true);
  assert.equal(statusPayload.summary.runId, runId);
  assert.equal(statusPayload.summary.provenReqs, 1);
  assert.equal(statusPayload.summary.totalReqs, 2);
  assert.equal(statusPayload.drawer.visible, true);
  assert.equal(statusPayload.drawer.progress.percent, 50);

  const postRes = statusHandler({ method: 'POST', path: '/api/berrycode.v1/status', query: { sessionId } });
  assert.equal(postRes.status, 405);
  const idleDrawer = cockpitHandle.getSidebarDrawer('sess-idle-unknown');
  assert.equal(idleDrawer.visible, false);

  assert.deepEqual([...cockpitAccessedKeys], ['getActiveRunSummary']);
  assert.ok(cockpitSummaryCalls >= 2);
  console.log(`GET status API : HTTP ${getRes.status} | apiVersion=${statusPayload.apiVersion} | readOnly=${statusPayload.readOnly} | active=${statusPayload.active}`);
  console.log(`Sidebar drawer : visible=${statusPayload.drawer.visible} | badge="${statusPayload.drawer.badge}" | progress=${statusPayload.drawer.progress.provenReqs}/${statusPayload.drawer.progress.totalReqs} (${statusPayload.drawer.progress.percent}%)`);
  console.log(`Read-only guard: POST -> HTTP ${postRes.status} | unknown session drawer visible=${idleDrawer.visible}`);
  console.log(`Proxy audit    : accessed=[${[...cockpitAccessedKeys].join(', ')}] only (${cockpitSummaryCalls} calls)`);

  // Stage 4: dsh-berrycode-parallel isolated Git worktree slot -> edit -> verify -> integrate -> cleanup
  stage(4, 'dsh-berrycode-parallel: Isolated Git Worktree Slot, Verify, Integrate & Cleanup');
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).ok, true);

  const slotPort = service.getWorkspaceSlot();
  assert.notEqual(slotPort, null);

  const slot = await slotPort.acquireSlot(runId, 'u-2');
  assert.notEqual(slot.slotPath, repoRoot);
  assert.equal(existsSync(join(slot.slotPath, 'src/policy.mjs')), true);
  console.log(`Worktree slot  : ${slot.slotPath}`);

  const nextPolicyCode = [
    'export const AUTH_POLICY = {',
    '  version: 2,',
    '  enforceBoundary: true,',
    '  minClearance: 3,',
    '};',
    '',
  ].join('\n');
  writeFileSync(join(slot.slotPath, 'src/policy.mjs'), nextPolicyCode, 'utf8');
  assert.ok(readFileSync(join(repoRoot, 'src/policy.mjs'), 'utf8').includes('enforceBoundary: false'));
  console.log('Slot isolation : edited src/policy.mjs inside worktree; live repoRoot still on version 1');

  const rejected = await slotPort.integrateSlot(slot.slotPath, async () => false);
  assert.deepEqual(rejected, { ok: false });
  assert.ok(readFileSync(join(repoRoot, 'src/policy.mjs'), 'utf8').includes('enforceBoundary: false'));
  console.log('Verify gate    : failing verify() rejected integration (repoRoot untouched)');

  let verifiedSlotCwd = null;
  const integrated = await slotPort.integrateSlot(slot.slotPath, async (cwd) => {
    verifiedSlotCwd = cwd;
    execFileSync(process.execPath, ['--test', 'tests/policy.test.mjs'], { cwd, stdio: 'pipe' });
    return true;
  });
  assert.equal(verifiedSlotCwd, slot.slotPath);
  assert.equal(integrated.ok, true);
  assert.match(integrated.commitSha, /^[0-9a-f]{40}$/);

  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const headSubject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.equal(headSha, integrated.commitSha);
  assert.ok(headSubject.includes('berrycode(slot): integrate u-2'));
  assert.equal(readFileSync(join(repoRoot, 'src/policy.mjs'), 'utf8'), nextPolicyCode);
  console.log(`Integrated SHA : ${integrated.commitSha} (${headSubject})`);

  await slot.release();
  assert.equal(existsSync(slot.slotPath), false);
  const worktreesDir = join(repoRoot, '.git', 'worktrees');
  const remainingWorktrees = existsSync(worktreesDir) ? readdirSync(worktreesDir) : [];
  assert.deepEqual(remainingWorktrees, []);
  console.log('Slot cleaned   : worktree removed & pruned (0 worktrees remaining)');

  // Verify extension disposers detach cleanly
  disposeMutator();
  cockpitHandle.dispose();
  disposeParallel();
  assert.deepEqual(service.getVerifiers(), []);
  assert.equal(service.getWorkspaceSlot(), null);
  assert.equal(host.routes.has('/api/berrycode.v1/status'), false);

  const leakedTmp = readdirSync(tmpdir()).filter(
    (f) => (f.startsWith('berry-mutator-') || f.startsWith('berry-slot-')) && !tmpBefore.has(f),
  );
  assert.deepEqual(leakedTmp, []);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(`Summary        : PASS in ${elapsedSec}s | extensions=3/3 verified | zero repo pollution`);
} finally {
  try { disposeMutator?.(); } catch { /* ignore */ }
  try { cockpitHandle?.dispose(); } catch { /* ignore */ }
  try { disposeParallel?.(); } catch { /* ignore */ }
  host?.dispose();
  if (retainedModule) {
    const map = globalThis[retainedModule.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(retainedModule.name);
    bucket?.state?.disposeAllStores();
    map?.delete(retainedModule.name);
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
