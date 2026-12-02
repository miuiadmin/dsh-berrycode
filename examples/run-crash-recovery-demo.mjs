#!/usr/bin/env node
/**
 * End-to-end crash-recovery, /berry review anti-slop, and post-IDLE export demo (outside core LOC budget).
 * Run with: node examples/run-crash-recovery-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const RECOVERY_BRIEFING_MAX_BYTES = 1536;

const ORIGINAL_LEDGER = [
  'export function summarizeLedger() {',
  '  return { total: 0, count: 0 };',
  '}',
  '',
].join('\n');

const HUMAN_WIP_CONTENT = 'Pre-run developer notes in notes/wip.txt — must survive SIGKILL recovery untouched.\n';
const DEMO_API_SECRET = 'sk-demo9999999999999999';
const DEMO_PEM_INLINE = '-----BEGIN RSA PRIVATE KEY-----MIIEDEMO9999-----END RSA PRIVATE KEY-----';
const DEMO_PEM_BLOCK = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEADemoCrashRecoverySecretPayload9999999999999999',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

function ensureBuiltBundle() {
  if (existsSync(HOST_BUNDLE)) return;
  execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
}

function createTempSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-berrycode-crash-demo-'));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  writeFileSync(join(repoRoot, 'src/ledger.mjs'), ORIGINAL_LEDGER, 'utf8');
  writeFileSync(
    join(repoRoot, 'tests/ledger.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('summarizeLedger aggregates ledger entries accurately', async () => {",
      "  const { summarizeLedger } = await import(new URL('../src/ledger.mjs', import.meta.url));",
      '  assert.deepEqual(summarizeLedger([{ amount: 12.5 }, { amount: -2.25 }, { amount: 5 }]), {',
      '    total: 15.25,',
      '    count: 3,',
      '  });',
      '  assert.deepEqual(summarizeLedger([]), { total: 0, count: 0 });',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Crash Demo']);
  git(['config', 'user.email', 'crash-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed ledger crash-recovery fixture']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, headSha };
}

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  let tokenSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: 'goal-crash-demo-1', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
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
    provide: (svcName, val) => { services[svcName] = val; },
    inject: (deps, cb) => {
      if (deps.every((d) => d in services)) void cb(ctx);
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
    setWorkflowHandler: (fn) => { workflowHandler = fn; },
    emit: (ev, ...args) => { for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args); },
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

function resetRetainedPluginBucket(mod) {
  if (!mod) return;
  const map = globalThis[mod.HMR_RETAINER_SYMBOL];
  const bucket = map?.get(mod.name);
  bucket?.state?.disposeAllStores();
  map?.delete(mod.name);
}

const parseJson = (res) => JSON.parse(String(res.content));

let sandbox;
let crashedHost;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode Crash Recovery & Review End-to-End Demo ===');

  // Stage 1: Isolated temp Git repo + external $DSH_HOME + built bundle boot
  stage(1, 'Isolated Sandbox & Built Bundle Boot');
  ensureBuiltBundle();
  sandbox = createTempSandbox();
  const { repoRoot, dshHome, headSha } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  retainedModule = hostMod;

  crashedHost = createDemoHost();
  hostMod.apply(crashedHost.ctx, { dshHome });
  const crashedState = hostMod.acquireRetainedState(hostMod.name).state;
  const crashedSession = 'sess-crash-initial';
  const crashedAgent = { id: 'lead-crash-initial', sessionId: crashedSession, workspaceRoot: repoRoot, cwd: repoRoot };
  const crashedExec = { sessionId: crashedSession, workspaceRoot: repoRoot, agent: crashedAgent };

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Loaded bundle  : packages/dsh-host/lib/index.js (${hostMod.name})`);
  console.log(`Initial HEAD   : ${headSha.slice(0, 12)}`);

  // Stage 2: Start T3 UltraCode run, lock plan for src/ledger.mjs, claim u-1, write notes/wip.txt, simulate SIGKILL
  stage(2, 'T3 UltraCode Run, Claim u-1, Human WIP & Simulated Mid-EXECUTING SIGKILL');
  const startReply = await crashedHost.runCommand(
    'berry',
    'ultracode "Implement ledger aggregation in src/ledger.mjs" --budget 10 --hours 2',
    crashedExec,
  );
  const crashedStore = crashedState.stores.get(repoRoot);
  const runId = crashedStore.getActiveRun(repoRoot).runId;
  assert.equal(crashedStore.dbPath.startsWith(repoRoot), false);

  crashedHost.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      crashedHost.emit('session/event', { type: 'tool/executed', agentId: `pf-runcrashre249-reader-${i}`, toolName: 'read', payload: { callId: `pf-runcrashre249-read-${i}` } });
    }
    return {
      id: 'wf-crash-preflight',
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'ESM ledger module with node --test oracle in tests/ledger.test.mjs.',
        candidateRequirements: [
          { id: 'REQ-1', kind: 'REQ', statement: 'Implement summarizeLedger in src/ledger.mjs', source: 'objective' },
        ],
        autoResolvedDecisions: [{ topic: 'Test runner', decision: 'Use node --test', evidence: 'tests/ledger.test.mjs:1' }],
        blockingQuestions: [],
      }),
    };
  });
  const preflight = parseJson(await crashedHost.callTool('berry_plan', { action: 'preflight' }, crashedExec));
  assert.equal(preflight.ok, true);

  const clar = parseJson(await crashedHost.callTool('berry_plan', { action: 'record_clarification', items: [] }, crashedExec));
  assert.equal(clar.ok, true);
  assert.equal(clar.ultracodeClarified, true);

  const locked = parseJson(await crashedHost.callTool('berry_plan', {
    action: 'lock_plan',
    reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Implement summarizeLedger in src/ledger.mjs' }],
    units: [
      {
        unitId: 'u-1',
        kind: 'task',
        seq: 1,
        wave: 1,
        title: 'Implement ledger summary helper',
        reqIds: ['REQ-1'],
        allowedWriteGlobs: ['src/ledger.mjs'],
      },
    ],
    oracles: [
      {
        oracleId: 'orc-ledger',
        reqIds: ['REQ-1'],
        kind: 'unit',
        argv: [process.execPath, '--test', 'tests/ledger.test.mjs'],
        lockedTestPaths: ['tests/ledger.test.mjs'],
        timeoutTier: 'fast_30s',
      },
    ],
  }, crashedExec));
  assert.equal(locked.ok, true);
  assert.equal(locked.state, 'EXECUTING');

  const claimed = parseJson(await crashedHost.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, crashedExec));
  assert.equal(claimed.ok, true);

  // Pre-run / unmanaged human WIP file outside allowedWriteGlobs
  const wipPath = join(repoRoot, 'notes/wip.txt');
  mkdirSync(dirname(wipPath), { recursive: true });
  writeFileSync(wipPath, HUMAN_WIP_CONTENT, 'utf8');

  // Record secret-bearing pre-crash events + external crash log file (never printed raw to stdout)
  const trace1 = parseJson(await crashedHost.callTool('berry_step', {
    action: 'record_ruling',
    scopePath: 'src/ledger.mjs',
    title: `Crash trace apiKey=${DEMO_API_SECRET}`,
    summary: `Captured auth credential ${DEMO_API_SECRET} before SIGKILL`,
  }, crashedExec));
  assert.equal(trace1.ok, true);

  const trace2 = parseJson(await crashedHost.callTool('berry_step', {
    action: 'record_ruling',
    scopePath: 'src/ledger.mjs',
    title: `Key ${DEMO_PEM_INLINE}`,
    summary: 'Captured PEM block before SIGKILL',
  }, crashedExec));
  assert.equal(trace2.ok, true);

  const crashLogDir = join(dshHome, 'berrycode', 'logs');
  const crashLogPath = join(crashLogDir, `${runId}.log`);
  mkdirSync(crashLogDir, { recursive: true });
  writeFileSync(
    crashLogPath,
    `[FATAL] SIGKILL mid-EXECUTING u-1; auth=${DEMO_API_SECRET}\n${DEMO_PEM_BLOCK}\n`,
    'utf8',
  );

  // Simulate mid-EXECUTING SIGKILL crash artifacts:
  // 1) Corrupt/dirty managed file src/ledger.mjs
  const ledgerPath = join(repoRoot, 'src/ledger.mjs');
  writeFileSync(ledgerPath, 'export const PARTIAL_SIGKILL_CORRUPTION = true;\n// truncated write...\n', 'utf8');
  // 2) Expired .git/index.lock (backdated 5 minutes past STALE_LOCK_AGE_MS)
  const indexLockPath = join(repoRoot, '.git', 'index.lock');
  writeFileSync(indexLockPath, '999999\n', 'utf8');
  const expiredAt = new Date(Date.now() - 5 * 60_000);
  utimesSync(indexLockPath, expiredAt, expiredAt);
  // 3) Expire run lease while state stays EXECUTING, then tear down host memory
  crashedStore.updateRunFields(runId, { leaseExpiresAt: Date.now() - 10_000 });
  assert.equal(crashedStore.runInShortTx((tx) => tx.getRun(runId))?.state, 'EXECUTING');

  crashedHost.dispose();
  crashedHost = undefined;
  resetRetainedPluginBucket(hostMod);

  console.log(`Started run    : ${startReply}`);
  console.log(`Claimed unit   : u-1 (allowedWriteGlobs=[src/ledger.mjs])`);
  console.log(`Human WIP file : notes/wip.txt (preserved outside allowedWriteGlobs)`);
  console.log(`Crash injected : dirty src/ledger.mjs + expired .git/index.lock + secret-bearing log (${crashLogPath})`);

  // Stage 3: Cold restart & live /berry resume
  stage(3, 'Cold Restart & Live /berry resume (Forensics, Preservation & Redacted Briefing)');
  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const recoveredState = hostMod.acquireRetainedState(hostMod.name).state;
  const recoveredSession = 'sess-crash-recovered';
  const recoveredAgent = { id: 'lead-crash-recovered', sessionId: recoveredSession, workspaceRoot: repoRoot, cwd: repoRoot };
  const execCtx = { sessionId: recoveredSession, workspaceRoot: repoRoot, agent: recoveredAgent };

  // T3 recoveryDrift=true escalates A4 recovery checkpoint to host-direct workflow audit
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.args?.checkpoint, 'recovery');
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-rec-1', toolName: 'read', payload: { callId: 'a4-read' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-rec-2', toolName: 'grep', payload: { callId: 'a4-grep' } });
    return {
      id: 'wf-crash-a4-recovery',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'CONTINUE',
        requirementAudit: [
          { reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/ledger.mjs:1', gap: 'u-1 restored cleanly after crash; implementation pending' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: false, blockingFindings: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const resumeReply = await host.runCommand('berry', 'resume', execCtx);
  assert.ok(resumeReply.includes('EXECUTING -> PAUSED -> EXECUTING'));
  const jsonStart = resumeReply.indexOf('{');
  assert.ok(jsonStart > -1);
  const resumePayload = JSON.parse(resumeReply.slice(jsonStart));
  const { briefing, assessment } = resumePayload;

  assert.match(briefing.crashRef, /^refs\/berrycode\/crash\//);
  const crashRefSha = execFileSync('git', ['rev-parse', '--verify', briefing.crashRef], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  assert.match(crashRefSha, /^[0-9a-f]{40}$/);
  const headAfterResume = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.equal(headAfterResume, headSha);
  assert.equal(existsSync(indexLockPath), false);
  assert.equal(readFileSync(wipPath, 'utf8'), HUMAN_WIP_CONTENT);
  assert.ok(briefing.preservedWipPaths.includes('notes/wip.txt'));
  assert.equal(readFileSync(ledgerPath, 'utf8'), ORIGINAL_LEDGER);
  assert.ok(briefing.restoredPaths.includes('src/ledger.mjs'));
  assert.equal(assessment.ok, true);
  assert.equal(assessment.mode, 'workflow');

  const briefingJson = JSON.stringify(briefing);
  const briefingBytes = Buffer.byteLength(briefingJson, 'utf8');
  assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES);
  assert.equal(briefingJson.includes(DEMO_API_SECRET), false);
  assert.equal(briefingJson.includes('BEGIN RSA PRIVATE KEY'), false);
  assert.equal(briefingJson.includes('MIIEDEMO'), false);
  assert.ok(briefing.lastEventsSummary.filter((s) => s.includes('[REDACTED]')).length >= 2);

  console.log(`Resume state   : ${resumeReply.split('\n')[0]}`);
  console.log(`Crash snapshot : ${briefing.crashRef} (${crashRefSha.slice(0, 12)}) | HEAD unchanged=${headAfterResume === headSha}`);
  console.log(`Stale lock     : .git/index.lock cleared (exists=${existsSync(indexLockPath)})`);
  console.log(`Restored file  : ${briefing.restoredPaths.join(', ')} (matches baseline)`);
  console.log(`Preserved WIP  : ${briefing.preservedWipPaths.join(', ')} (intact)`);
  console.log(`A4 recovery    : mode=${assessment.mode} | ok=${assessment.ok} | verdict=${assessment.verdict}`);
  console.log(`Briefing size  : ${briefingBytes} B <= ${RECOVERY_BRIEFING_MAX_BYTES} B | redacted=true`);
  console.log(`RecoveryBriefing: ${briefingJson}`);

  // Stage 4: Live /berry review catches injected `as any` defect -> clean fix -> submit_unit u-1
  stage(4, 'Live /berry review Anti-Slop Catch, Clean Fix & u-1 Verification');
  const sloppyLedger = [
    'export function summarizeLedger(entries) {',
    '  const rows = entries as any;',
    '  const total = rows.reduce((sum, item) => sum + item.amount, 0);',
    '  return { total, count: rows.length };',
    '}',
    '',
  ].join('\n');
  const writeSlop = await host.dispatchTool('write', { file_path: 'src/ledger.mjs', content: sloppyLedger }, execCtx, async () => {
    writeFileSync(ledgerPath, sloppyLedger, 'utf8');
    return { isError: false, content: 'wrote sloppy src/ledger.mjs' };
  });
  assert.equal(writeSlop.isError, false);

  const reviewDefect = JSON.parse(await host.runCommand('berry', 'review', execCtx));
  assert.equal(reviewDefect.ok, false);
  assert.equal(reviewDefect.diffGuardOk, false);
  const typeSuppressionFinding = reviewDefect.findings.find(
    (f) => f.source === 'diff-guard' && f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION' && f.path === 'src/ledger.mjs',
  );
  assert.ok(typeSuppressionFinding);
  console.log(`Review caught  : ${typeSuppressionFinding.ruleId} at ${typeSuppressionFinding.path}:${typeSuppressionFinding.line} (${typeSuppressionFinding.message})`);

  const cleanLedger = [
    'export function summarizeLedger(entries = []) {',
    '  const list = Array.isArray(entries) ? entries : [];',
    '  const total = Math.round(list.reduce((sum, item) => sum + Number(item.amount ?? 0), 0) * 100) / 100;',
    '  return { total, count: list.length };',
    '}',
    '',
  ].join('\n');
  const writeClean = await host.dispatchTool('write', { file_path: 'src/ledger.mjs', content: cleanLedger }, execCtx, async () => {
    writeFileSync(ledgerPath, cleanLedger, 'utf8');
    return { isError: false, content: 'wrote clean src/ledger.mjs' };
  });
  assert.equal(writeClean.isError, false);

  const reviewClean = JSON.parse(await host.runCommand('berry', 'review', execCtx));
  assert.equal(reviewClean.ok, true);
  assert.equal(reviewClean.diffGuardOk, true);
  assert.equal(reviewClean.findings.length, 0);
  console.log(`Review clean   : ok=${reviewClean.ok} | diffGuardOk=${reviewClean.diffGuardOk} | findings=0`);

  const sub1 = parseJson(await host.callTool('berry_step', {
    action: 'submit_unit',
    unitId: 'u-1',
    changedPaths: ['src/ledger.mjs'],
  }, execCtx));
  assert.equal(sub1.ok, true);
  assert.equal(sub1.unitStatus, 'done');
  assert.equal(sub1.state, 'VERIFYING');
  const r1 = sub1.receipts[0];
  assert.ok(r1.ok && r1.passedCount >= 1);
  console.log(`submit_unit u-1: ${r1.summary} | state=${sub1.state} | V8 coverage=${r1.v8DiffCoverage !== null ? `${(r1.v8DiffCoverage * 100).toFixed(1)}%` : 'n/a'}`);

  // Stage 5: P1-P4 closeout -> IDLE -> post-IDLE /berry export --json with valid hash chain
  stage(5, 'Host-Direct P1-P4 Closeout & Post-IDLE /berry export --json');
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.args?.checkpoint, 'final_100pct');
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-req', toolName: 'read', payload: { callId: 'p2-final-read' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-ev', toolName: 'grep', payload: { callId: 'p2-final-grep' } });
    return {
      id: 'wf-crash-final-p1p4',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/ledger.mjs:1', evidenceSymbol: 'summarizeLedger', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(finalAssess.ok, true);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(hostMod.isHostAttestedWorkflowId(recoveredState, runId, finalAssess.workflowId), true);
  console.log(`P1-P4 assess   : verdict=${finalAssess.verdict} | workflow=${finalAssess.workflowId} | attested=true`);

  const closed = parseJson(await host.callTool('berry_step', {
    action: 'close',
    finalSummary: 'Recovered from mid-EXECUTING SIGKILL, remediated anti-slop defect, and verified summarizeLedger.',
  }, execCtx));
  assert.equal(closed.ok, true);
  assert.equal(closed.state, 'IDLE');
  assert.equal(closed.outcome, 'completed');
  console.log(`Run closed     : runId=${closed.runId} | state=${closed.state} | outcome=${closed.outcome}`);

  const exportPath = await host.runCommand('berry', 'export --json', execCtx);
  assert.ok(exportPath.endsWith('.json') && existsSync(exportPath) && !exportPath.startsWith(repoRoot));
  const report = JSON.parse(readFileSync(exportPath, 'utf8'));
  assert.equal(report.run.runId, runId);
  assert.equal(report.run.state, 'IDLE');
  assert.equal(report.run.outcome, 'completed');
  assert.equal(report.eventChain.valid, true);
  assert.ok(report.eventChain.count >= 10);
  assert.equal(readFileSync(wipPath, 'utf8'), HUMAN_WIP_CONTENT);
  console.log(`Post-IDLE JSON : ${exportPath} (events=${report.eventChain.count}, chainValid=${report.eventChain.valid})`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(`Summary        : PASS in ${elapsedSec}s | crashRef=${briefing.crashRef} | briefing=${briefingBytes}B/${RECOVERY_BRIEFING_MAX_BYTES}B | chainValid=${report.eventChain.valid} | zero repo pollution | proves=SIGKILL recovery resumes a T3 run with redacted briefing`);
} finally {
  try { crashedHost?.dispose(); } catch { /* ignore */ }
  try { host?.dispose(); } catch { /* ignore */ }
  resetRetainedPluginBucket(retainedModule);
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
