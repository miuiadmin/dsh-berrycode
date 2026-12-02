#!/usr/bin/env node
/**
 * 5-stage storage-resilience showcase for dsh-berrycode (outside core LOC budget).
 * Run with: node examples/run-storage-resilience-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const MIGRATIONS_MOD = resolve(REPO_ROOT, 'packages/engines/src/sqlite-migrations.ts');
const COVERAGE_MOD = resolve(REPO_ROOT, 'packages/core/src/coverage-graph.ts');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};
const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');

function ensureBuiltBundles() {
  if (!existsSync(HOST_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  if (!existsSync(CLI_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/cli/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
}

function initGitRepo(dir, commitMsg) {
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Storage Demo']);
  git(['config', 'user.email', 'storage-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', commitMsg]);
}

function createTempSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-storage-demo-')));
  const repoRoot = join(root, 'repo');
  const tamperRepoRoot = join(root, 'tamper-repo');
  const dshHome = join(root, 'dsh-home');
  const migrationDir = join(root, 'migration-sandbox');
  const futureDir = join(root, 'future-sandbox');

  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(join(tamperRepoRoot, 'src'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(migrationDir, { recursive: true });
  mkdirSync(futureDir, { recursive: true });

  writeFileSync(
    join(repoRoot, 'src/journal.mjs'),
    [
      'export function appendLedgerEntry(entries, label) {',
      '  return [...entries, { seq: entries.length + 1, label }];',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/journal.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('appendLedgerEntry increments sequence monotonically', async () => {",
      "  const { appendLedgerEntry } = await import(new URL('../src/journal.mjs', import.meta.url));",
      "  const res = appendLedgerEntry([], 'wal-checkpoint');",
      '  assert.equal(res.length, 1);',
      '  assert.equal(res[0].seq, 1);',
      "  assert.equal(res[0].label, 'wal-checkpoint');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  initGitRepo(repoRoot, 'chore: seed storage resilience fixture');

  writeFileSync(join(tamperRepoRoot, 'src/sentinel.mjs'), 'export const healthy = true;\n', 'utf8');
  initGitRepo(tamperRepoRoot, 'chore: seed sentinel tamper fixture');

  return { root, repoRoot, tamperRepoRoot, dshHome, migrationDir, futureDir };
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
      create: async (opts) => ({ id: 'goal-storage-demo-1', objective: opts.objective, status: 'active' }),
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
    provide: (svcName, val) => {
      services[svcName] = val;
    },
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
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  async function dispatch(exec, leaf) {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = await fn(exec);
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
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
    emit: (event, ...args) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const def = toolsMap.get(toolName);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => def.execute(args, exec));
    },
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

function resetRetainedPluginBucket(mod) {
  if (!mod) return;
  const map = globalThis[mod.HMR_RETAINER_SYMBOL];
  const bucket = map?.get(mod.name);
  bucket?.state?.disposeAllStores();
  map?.delete(mod.name);
}

function runBuiltCli(args, cwd, dshHome) {
  return spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function readTableCounts(db) {
  const tables = ['runs', 'requirements', 'work_units', 'oracles', 'dep_index', 'events', 'ledger_notes'];
  const counts = {};
  for (const tbl of tables) {
    counts[tbl] = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt);
  }
  return counts;
}

function collectRepoDbFiles(dir) {
  const found = [];
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:db|sqlite|sqlite3|bak)$/i.test(entry.name)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

const parseJson = (res) => JSON.parse(String(res.content));

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode Storage Resilience & Control-Plane Integrity Showcase ===');
  ensureBuiltBundles();
  sandbox = createTempSandbox();
  const { repoRoot, tamperRepoRoot, dshHome, migrationDir, futureDir } = sandbox;

  const [hostMod, migMod, covMod] = await Promise.all([
    import(pathToFileURL(HOST_BUNDLE).href),
    import(pathToFileURL(MIGRATIONS_MOD).href),
    import(pathToFileURL(COVERAGE_MOD).href),
  ]);
  retainedModule = hostMod;
  const { CODE_SCHEMA_VERSION, runSqliteMigrations, SchemaVersionTooNewError } = migMod;
  const { verifyEventHashChain } = covMod;

  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;

  const sessionId = 'sess-storage-demo';
  const agent = { id: 'lead-storage-demo', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Loaded bundles : packages/dsh-host/lib/index.js (${hostMod.name}) + packages/cli/lib/bin.js`);

  // Stage 1: External state.db (0700/0600, zero files inside repo) + FTS5 ledger notes + SHA-256 event hash chain
  stage(1, 'External state.db (0700/0600, Zero Repo Pollution), FTS5 Ledger & SHA-256 Event Chain');
  const startReply = await host.runCommand(
    'berry',
    'ultracode "Verify external SQLite storage resilience, FTS5 ledger, and hash chain" --budget 8 --hours 1',
    execCtx,
  );
  assert.ok(startReply.includes('Started T3 run'));

  const store = state.stores.get(repoRoot);
  assert.ok(store, 'Expected external SqliteStateStore bound for repoRoot');
  const dbPath = store.dbPath;
  const dbDir = dirname(dbPath);
  const runId = store.getActiveRun(repoRoot).runId;

  // Verify external path + strict POSIX permissions + zero files created inside repo
  assert.equal(dbPath.startsWith(repoRoot), false);
  assert.equal(dbPath.startsWith(dshHome), true);
  const dirMode = statSync(dbDir).mode & 0o777;
  const fileMode = statSync(dbPath).mode & 0o777;
  assert.equal(dirMode, 0o700);
  assert.equal(fileMode, 0o600);
  assert.equal(existsSync(join(repoRoot, '.berrycode')), false);
  assert.deepEqual(collectRepoDbFiles(repoRoot), []);

  // Populate requirements, work_units, oracles, dep_index, and chained events through live host tools
  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-runstorage344-reader-${i}`, toolName: 'read', payload: { callId: `pf-runstorage344-read-${i}` } });
    }
    return {
      id: 'wf-storage-preflight',
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'ESM journal module with node --test oracle.',
        candidateRequirements: [
          { id: 'REQ-STORAGE-1', kind: 'REQ', statement: 'Keep journal sequence monotonic', source: 'objective' },
        ],
        autoResolvedDecisions: [{ topic: 'Storage', decision: 'External SQLite WAL', evidence: 'src/journal.mjs:1' }],
        blockingQuestions: [],
      }),
    };
  });
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'preflight' }, execCtx)).ok, true);
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'record_clarification', items: [] }, execCtx)).ok, true);

  const lockRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-STORAGE-1', kind: 'REQ', statement: 'Keep journal sequence monotonic in src/journal.mjs' },
        ],
        units: [
          {
            unitId: 'u-journal',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Verify journal oracle',
            reqIds: ['REQ-STORAGE-1'],
            allowedWriteGlobs: ['src/journal.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-journal',
            reqIds: ['REQ-STORAGE-1'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/journal.test.mjs'],
            lockedTestPaths: ['tests/journal.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockRes.ok, true);
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-journal' }, execCtx)).ok, true);
  const submitRes = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-journal', changedPaths: ['src/journal.mjs'] }, execCtx),
  );
  assert.equal(submitRes.ok, true);
  assert.equal(submitRes.unitStatus, 'done');

  // Record active debt & decision notes and query via FTS5 BM25 index
  const debtRec = parseJson(
    await host.callTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'src/journal.mjs',
        title: 'WAL checkpoint compaction debt',
        summary: 'Add periodic WAL checkpoint telemetry for high-throughput journal bursts.',
        ceiling: 'Before v2 schema rollout',
        upgradePlan: 'Emit checkpoint metrics on run closeout',
      },
      execCtx,
    ),
  );
  assert.equal(debtRec.ok, true);

  store.upsertLedgerNote(repoRoot, {
    noteId: 'dec-fts5-storage',
    kind: 'decision',
    scopePath: 'src/journal.mjs',
    title: 'External control plane isolation',
    summary: 'Keep SQLite state outside repository with strict 0700/0600 permissions and FTS5 triggers.',
    ceiling: null,
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: null,
    status: 'active',
  });

  const ftsDebtHits = store.searchLedgerNotes('WAL checkpoint compaction', 'src/journal.mjs');
  const ftsDecisionHits = store.searchLedgerNotes('isolation permissions', 'src/');
  assert.equal(ftsDebtHits.length, 1);
  assert.equal(ftsDebtHits[0].noteId, debtRec.noteId);
  assert.equal(ftsDecisionHits.length, 1);
  assert.equal(ftsDecisionHits[0].noteId, 'dec-fts5-storage');

  // Verify immutable SHA-256 event hash chain
  const events = store.listEvents(runId);
  assert.ok(events.length >= 3, `Expected >= 3 chained events, got ${events.length}`);
  const chainCheck = verifyEventHashChain(events);
  assert.equal(chainCheck.ok, true);

  // Confirm repo working tree remains 100% clean
  const gitPorcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.equal(gitPorcelain, '');

  console.log(`External DB    : ${dbPath}`);
  console.log(`Permissions    : dir=0${dirMode.toString(8)} file=0${fileMode.toString(8)} | repoFilesAdded=0 | gitDirty=false`);
  console.log(`FTS5 ledger    : debtHit=${ftsDebtHits[0].noteId} | decisionHit=${ftsDecisionHits[0].noteId}`);
  console.log(`Event chain    : verifyEventHashChain=VALID (${events.length} events, head=${chainCheck.headHash.slice(0, 16)}...)`);

  // Stage 2: Lossless online SQLite schema migrations (v1 -> v2 -> v3 -> v4 -> v5)
  stage(2, 'Lossless Online SQLite Schema Migrations (v1 -> v2 -> v3 -> v4 -> v5)');
  const migDbPath = join(migrationDir, 'state.db');
  const roSnap = new DatabaseSync(dbPath, { readOnly: true });
  try {
    roSnap.prepare('VACUUM INTO ?').run(migDbPath);
  } finally {
    roSnap.close();
  }
  chmodSync(migDbPath, 0o600);
  // Ensure read-only VACUUM INTO did not perturb the live store sentinel
  assert.equal(store.assertIntegritySentinel().ok, true);

  const migDb = new DatabaseSync(migDbPath);
  let preservedCounts;
  let remainingBackups;
  try {
    // Re-tag isolated cloned demo DB to user_version=1 so Stage 2 exercises the full v1->v2->v3->v4->v5 rebuild + backup pruning sequence
    migDb.exec('PRAGMA user_version = 1;');
    assert.equal(Number(migDb.prepare('PRAGMA user_version').get().user_version), 1);
    const countsBefore = readTableCounts(migDb);
    assert.ok(countsBefore.runs >= 1);
    assert.ok(countsBefore.requirements >= 1);
    assert.ok(countsBefore.work_units >= 1);
    assert.ok(countsBefore.oracles >= 1);
    assert.ok(countsBefore.dep_index >= 1);
    assert.ok(countsBefore.events >= 3);
    assert.ok(countsBefore.ledger_notes >= 2);

    const v2RebuildRuns = {
      toVersion: 2,
      description: '12-step parent runs table rebuild adding migration_tag',
      up: (conn) => {
        conn.exec(`
          CREATE TABLE runs_v2 (
            run_id TEXT PRIMARY KEY,
            workspace_root TEXT NOT NULL, owner_session_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
            lease_expires_at INTEGER NOT NULL, active_unit_id TEXT,
            tier INTEGER NOT NULL CHECK (tier IN (2, 3)),
            state TEXT NOT NULL CHECK (state IN ('IDLE','SCOPING','EXECUTING','VERIFYING','PAUSED')),
            outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed','cancelled','aborted')),
            original_objective TEXT NOT NULL, current_objective TEXT NOT NULL,
            objective_revision INTEGER NOT NULL DEFAULT 1, base_commit_sha TEXT NOT NULL,
            active_checkpoint_ref TEXT, pending_integration_tree_sha TEXT,
            workspace_tree_epoch INTEGER NOT NULL DEFAULT 0, ultracode_clarified INTEGER NOT NULL DEFAULT 0,
            units_done_since_assess INTEGER NOT NULL DEFAULT 0, remediation_rounds INTEGER NOT NULL DEFAULT 0,
            last_assess_workflow_id TEXT, last_assess_epoch INTEGER NOT NULL DEFAULT 0,
            last_assess_verdict TEXT CHECK (last_assess_verdict IS NULL OR last_assess_verdict IN ('CONTINUE','REFINE_NEXT_SLICE','REMEDIATION_REQUIRED','READY_FOR_100PCT_CLOSEOUT','PAUSE_FOR_HUMAN')),
            max_budget_usd REAL, spent_usd REAL NOT NULL DEFAULT 0, spent_tokens INTEGER NOT NULL DEFAULT 0,
            max_hours REAL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
            migration_tag TEXT NOT NULL DEFAULT 'v2-rebuilt'
          );
          INSERT INTO runs_v2 (
            run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at, active_unit_id,
            tier, state, outcome, original_objective, current_objective, objective_revision, base_commit_sha,
            active_checkpoint_ref, pending_integration_tree_sha, workspace_tree_epoch, ultracode_clarified,
            units_done_since_assess, remediation_rounds, last_assess_workflow_id, last_assess_epoch,
            last_assess_verdict, max_budget_usd, spent_usd, spent_tokens, max_hours, started_at, updated_at
          ) SELECT
            run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at, active_unit_id,
            tier, state, outcome, original_objective, current_objective, objective_revision, base_commit_sha,
            active_checkpoint_ref, pending_integration_tree_sha, workspace_tree_epoch, ultracode_clarified,
            units_done_since_assess, remediation_rounds, last_assess_workflow_id, last_assess_epoch,
            last_assess_verdict, max_budget_usd, spent_usd, spent_tokens, max_hours, started_at, updated_at
          FROM runs;
          DROP TABLE runs;
          ALTER TABLE runs_v2 RENAME TO runs;
          CREATE INDEX idx_runs_workspace_state ON runs(workspace_root, state);
        `);
      },
    };

    const customMigrations = [
      v2RebuildRuns,
      { toVersion: 3, description: 'Add v3 audit_label column', up: (c) => c.exec("ALTER TABLE runs ADD COLUMN audit_label TEXT NOT NULL DEFAULT 'v3-audited';") },
      { toVersion: 4, description: 'Add v4 checkpoint_note column', up: (c) => c.exec("ALTER TABLE runs ADD COLUMN checkpoint_note TEXT NOT NULL DEFAULT 'v4-checkpointed';") },
      {
        toVersion: 5,
        description: 'Add v5 resilience_level column and index',
        up: (c) => {
          c.exec('ALTER TABLE runs ADD COLUMN resilience_level INTEGER NOT NULL DEFAULT 5;');
          c.exec('CREATE INDEX idx_runs_resilience ON runs(resilience_level, state);');
        },
      },
    ];

    const r2 = runSqliteMigrations(migDb, { dbPath: migDbPath, targetVersion: 2, migrations: customMigrations, maxBackups: 3 });
    assert.deepEqual(r2.appliedVersions, [2]);
    assert.ok(r2.backupPath);
    assert.equal(statSync(r2.backupPath).mode & 0o777, 0o600);

    // Verify v1 backup was WAL-checkpointed and is self-contained & readable at user_version=1
    const v1Bak = new DatabaseSync(r2.backupPath, { readOnly: true });
    try {
      assert.equal(Number(v1Bak.prepare('PRAGMA user_version').get().user_version), 1);
      const bakRun = v1Bak.prepare('SELECT run_id FROM runs WHERE run_id = ?').get(runId);
      assert.equal(bakRun?.run_id, runId);
    } finally {
      v1Bak.close();
    }

    const r3 = runSqliteMigrations(migDb, { dbPath: migDbPath, targetVersion: 3, migrations: customMigrations, maxBackups: 3 });
    const r4 = runSqliteMigrations(migDb, { dbPath: migDbPath, targetVersion: 4, migrations: customMigrations, maxBackups: 3 });
    const r5 = runSqliteMigrations(migDb, { dbPath: migDbPath, targetVersion: 5, migrations: customMigrations, maxBackups: 3 });
    assert.deepEqual(r3.appliedVersions, [3]);
    assert.deepEqual(r4.appliedVersions, [4]);
    assert.deepEqual(r5.appliedVersions, [5]);
    assert.equal(Number(migDb.prepare('PRAGMA user_version').get().user_version), 5);
    assert.equal(Number(migDb.prepare('PRAGMA foreign_keys').get().foreign_keys), 1);

    const fkViolations = migDb.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fkViolations.length, 0);

    // 4 upgrades created 4 backups, pruned to latest 3 (<= 3), each mode 0600 and readable
    remainingBackups = readdirSync(migrationDir).filter((f) => f.endsWith('.bak')).sort();
    assert.equal(remainingBackups.length, 3);
    assert.deepEqual(
      remainingBackups.map((f) => join(migrationDir, f)),
      [r3.backupPath, r4.backupPath, r5.backupPath],
    );
    const expectedBakVersions = [2, 3, 4];
    remainingBackups.forEach((f, idx) => {
      const bakFull = join(migrationDir, f);
      assert.equal(statSync(bakFull).mode & 0o777, 0o600);
      const roBak = new DatabaseSync(bakFull, { readOnly: true });
      try {
        assert.equal(Number(roBak.prepare('PRAGMA user_version').get().user_version), expectedBakVersions[idx]);
      } finally {
        roBak.close();
      }
    });

    // 100% row preservation across all tables + intact FTS5 + intact event hash chain
    preservedCounts = readTableCounts(migDb);
    assert.deepEqual(preservedCounts, countsBefore);

    const upgradedRun = migDb
      .prepare('SELECT run_id, migration_tag, audit_label, checkpoint_note, resilience_level FROM runs WHERE run_id = ?')
      .get(runId);
    assert.deepEqual(
      { ...upgradedRun },
      {
        run_id: runId,
        migration_tag: 'v2-rebuilt',
        audit_label: 'v3-audited',
        checkpoint_note: 'v4-checkpointed',
        resilience_level: 5,
      },
    );

    const migFts = migDb.prepare("SELECT title FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'compaction'").all();
    assert.equal(migFts.length, 1);

    const migEvents = migDb
      .prepare('SELECT kind, event_hash AS eventHash, payload_json AS payloadJson FROM events WHERE run_id = ? ORDER BY seq ASC')
      .all(runId);
    assert.equal(verifyEventHashChain(migEvents).ok, true);
  } finally {
    migDb.close();
  }

  console.log('Migration path : v1 -> v2 (table-rebuild) -> v3 -> v4 -> v5 | WAL checkpointed');
  console.log(`Backups pruned : ${remainingBackups.length} retained (<= 3), all mode=0600 (${remainingBackups.join(', ')})`);
  console.log(`Integrity      : PRAGMA foreign_key_check=0 violations | rowPreservation=100% (${JSON.stringify(preservedCounts)})`);

  // Stage 3: Forward-compatibility refusal (user_version = 99 -> SCHEMA_VERSION_TOO_NEW)
  stage(3, 'Forward-Compatibility Refusal (user_version = 99 -> SCHEMA_VERSION_TOO_NEW)');
  const futureDbPath = join(futureDir, 'state.db');
  const seedFuture = new DatabaseSync(futureDbPath);
  try {
    seedFuture.exec("CREATE TABLE future_v99_state (id INTEGER PRIMARY KEY, marker TEXT); INSERT INTO future_v99_state VALUES (1, 'v99-sentinel'); PRAGMA user_version = 99;");
  } finally {
    seedFuture.close();
  }
  chmodSync(futureDbPath, 0o600);

  const futureBytesBefore = readFileSync(futureDbPath);
  const futureShaBefore = sha256Buf(futureBytesBefore);

  const futureDb = new DatabaseSync(futureDbPath);
  let futureErr;
  try {
    runSqliteMigrations(futureDb, { dbPath: futureDbPath });
  } catch (err) {
    futureErr = err;
  } finally {
    assert.equal(Number(futureDb.prepare('PRAGMA user_version').get().user_version), 99);
    futureDb.close();
  }

  assert.ok(futureErr instanceof SchemaVersionTooNewError, 'Expected SchemaVersionTooNewError');
  assert.equal(futureErr.code, 'SCHEMA_VERSION_TOO_NEW');
  assert.equal(futureErr.diskVersion, 99);
  assert.equal(futureErr.codeVersion, CODE_SCHEMA_VERSION);

  const futureBytesAfter = readFileSync(futureDbPath);
  const futureShaAfter = sha256Buf(futureBytesAfter);
  assert.equal(futureBytesAfter.equals(futureBytesBefore), true);
  assert.equal(futureShaAfter, futureShaBefore);
  const futureSidecars = readdirSync(futureDir).filter((f) => f.endsWith('.bak') || f.endsWith('-wal') || f.endsWith('-shm'));
  assert.deepEqual(futureSidecars, []);

  console.log(`Future refused : ${futureErr.code} (diskVersion=${futureErr.diskVersion} > codeVersion=${futureErr.codeVersion})`);
  console.log(`Byte equality  : identical=true (sha256=${futureShaAfter.slice(0, 16)}...) | sidecars=${futureSidecars.length}`);

  // Stage 4: External out-of-band DatabaseSync tamper caught by RAM (ino, data_version, criticalTableSha256) sentinel
  stage(4, 'Out-of-Band DatabaseSync Tamper Caught by RAM (ino, data_version, criticalTableSha256) Sentinel');
  const tamperSession = 'sess-storage-tamper';
  const tamperAgent = { id: 'lead-storage-tamper', sessionId: tamperSession, workspaceRoot: tamperRepoRoot, cwd: tamperRepoRoot };
  const tamperExec = { sessionId: tamperSession, workspaceRoot: tamperRepoRoot, agent: tamperAgent };

  await host.runCommand('berry', 'Verify RAM sentinel fail-closed behavior', tamperExec);
  const tamperStore = state.stores.get(tamperRepoRoot);
  const tamperRunId = tamperStore.getActiveRun(tamperRepoRoot).runId;
  assert.equal(tamperStore.assertIntegritySentinel().ok, true);

  // 4a) Out-of-band SQLite row mutation via independent DatabaseSync connection
  const extDb = new DatabaseSync(tamperStore.dbPath);
  try {
    extDb.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = ?").run(tamperRunId);
  } finally {
    extDb.close();
  }

  const sentinelAfterWrite = tamperStore.assertIntegritySentinel();
  assert.equal(sentinelAfterWrite.ok, false);
  assert.equal(sentinelAfterWrite.code, 'CONTROL_PLANE_TAMPERED');
  assert.ok(sentinelAfterWrite.detail.includes('data_version'));
  assert.ok(sentinelAfterWrite.detail.includes('criticalTableSha256 mismatch'));

  const blockedStep = parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-fake' }, tamperExec));
  assert.equal(blockedStep.ok, false);
  assert.equal(blockedStep.info?.code ?? blockedStep.code, 'CONTROL_PLANE_TAMPERED');

  const tamperedStatus = await host.runCommand('berry', 'status', tamperExec);
  assert.ok(tamperedStatus.includes('sentinel=TAMPERED'));

  // 4b) Out-of-band file inode replacement caught via ino delta in RAM sentinel
  const swapPath = `${tamperStore.dbPath}.swap`;
  copyFileSync(tamperStore.dbPath, swapPath);
  chmodSync(swapPath, 0o600);
  renameSync(swapPath, tamperStore.dbPath);

  const sentinelAfterSwap = tamperStore.assertIntegritySentinel();
  assert.equal(sentinelAfterSwap.ok, false);
  assert.equal(sentinelAfterSwap.code, 'CONTROL_PLANE_TAMPERED');
  assert.ok(sentinelAfterSwap.detail.includes('ino '));

  console.log(`OOB SQL tamper : ${sentinelAfterWrite.code} -> ${sentinelAfterWrite.detail}`);
  console.log(`Inode swap     : ${sentinelAfterSwap.code} -> ${sentinelAfterSwap.detail}`);
  console.log(`Host fail-close: berry_step=${blockedStep.info?.code ?? blockedStep.code} | /berry status -> sentinel=TAMPERED`);

  // Stage 5: Built CLI status, debt, and export --json -> exit 0 healthy vs fail-closed exit 1 tampered/corrupted
  stage(5, 'Built CLI (status / debt / export --json): Exit 0 Healthy vs Fail-Closed Exit 1 Tampered');
  assert.equal(store.assertIntegritySentinel().ok, true);

  // 5a) Healthy DB: status, debt, export --json all exit 0
  const cliStatusOk = runBuiltCli(['status'], repoRoot, dshHome);
  assert.equal(cliStatusOk.status, 0, `Healthy CLI status failed: ${cliStatusOk.stderr}`);
  assert.ok(cliStatusOk.stdout.includes(`run=${runId}`));
  assert.ok(cliStatusOk.stdout.includes('sentinel=PINNED@open'));

  const cliDebtOk = runBuiltCli(['debt'], repoRoot, dshHome);
  assert.equal(cliDebtOk.status, 0, `Healthy CLI debt failed: ${cliDebtOk.stderr}`);
  assert.ok(cliDebtOk.stdout.includes('Active debt ledger (1):'));
  assert.ok(cliDebtOk.stdout.includes(debtRec.noteId));
  assert.ok(cliDebtOk.stdout.includes('WAL checkpoint compaction debt'));

  const cliExportOk = runBuiltCli(['export', '--json'], repoRoot, dshHome);
  assert.equal(cliExportOk.status, 0, `Healthy CLI export --json failed: ${cliExportOk.stderr}`);
  const exported = JSON.parse(cliExportOk.stdout);
  assert.equal(exported.eventChainValid, true);
  assert.equal(existsSync(exported.jsonPath), true);
  assert.equal(existsSync(exported.mdPath), true);
  assert.equal(exported.jsonPath.startsWith(repoRoot), false);
  assert.equal(exported.jsonPath.startsWith(dshHome), true);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim(), '');

  console.log(`CLI healthy    : status=0 | debt=0 | export --json=0 (eventChainValid=${exported.eventChainValid})`);

  // Close in-process stores cleanly before mutating repoRoot's DB for CLI fail-closed checks
  host.dispose();
  host = undefined;
  resetRetainedPluginBucket(retainedModule);

  // 5b) Tampered event hash chain inside valid SQLite DB -> CLI status fails closed with exit 1 (CONTROL_PLANE_TAMPERED)
  const tamperChainDb = new DatabaseSync(dbPath);
  try {
    const firstSeq = Number(
      tamperChainDb.prepare('SELECT MIN(seq) AS min_seq FROM events WHERE run_id = ?').get(runId).min_seq,
    );
    tamperChainDb.prepare("UPDATE events SET payload_json = '{\"tampered\":true}' WHERE seq = ?").run(firstSeq);
  } finally {
    tamperChainDb.close();
  }

  const cliStatusBrokenChain = runBuiltCli(['status'], repoRoot, dshHome);
  assert.equal(cliStatusBrokenChain.status, 1);
  assert.ok(cliStatusBrokenChain.stderr.includes('CONTROL_PLANE_TAMPERED'));
  assert.ok(cliStatusBrokenChain.stderr.includes('Offline event hash chain tamper detected on open'));
  assert.ok(cliStatusBrokenChain.stderr.includes('at index 0'));

  // 5c) Corrupted state.db bytes -> CLI status, debt, and export --json all fail closed with exit 1 (CONTROL_PLANE_TAMPERED)
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  writeFileSync(dbPath, 'CORRUPTED_BERRYCODE_CONTROL_PLANE_BYTES\n', 'utf8');

  const cliStatusCorrupt = runBuiltCli(['status'], repoRoot, dshHome);
  const cliDebtCorrupt = runBuiltCli(['debt'], repoRoot, dshHome);
  const cliExportCorrupt = runBuiltCli(['export', '--json'], repoRoot, dshHome);

  for (const [label, res] of [
    ['status', cliStatusCorrupt],
    ['debt', cliDebtCorrupt],
    ['export --json', cliExportCorrupt],
  ]) {
    assert.equal(res.status, 1, `Expected CLI ${label} exit=1 on corrupted DB, got ${res.status}`);
    assert.ok(res.stderr.includes('CONTROL_PLANE_TAMPERED'), `Expected CONTROL_PLANE_TAMPERED in ${label} stderr: ${res.stderr}`);
  }

  const chainErrLine = cliStatusBrokenChain.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.includes('CONTROL_PLANE_TAMPERED')) ?? cliStatusBrokenChain.stderr.trim();
  console.log(`CLI chain fail : status=${cliStatusBrokenChain.status} (${chainErrLine})`);
  console.log(
    `CLI corrupt    : status=${cliStatusCorrupt.status} | debt=${cliDebtCorrupt.status} | export --json=${cliExportCorrupt.status} (all CONTROL_PLANE_TAMPERED)`,
  );

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | migrations=v1..v5(.bak<=3) | futureRefused=true | tamperCaught=true | cliExit=0/1 | zero repo pollution | proves=storage migrations refuse future refs and tamper`,
  );
} finally {
  try {
    host?.dispose();
  } catch {
    /* ignore */
  }
  resetRetainedPluginBucket(retainedModule);
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
