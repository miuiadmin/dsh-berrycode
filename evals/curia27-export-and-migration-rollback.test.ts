import { execFileSync, spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget } from '../examples/perf-budget.mjs';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { capsuleBytes } from '../packages/core/src/index.js';
import {
  ContextPrewarmerEngine,
  PREWARM_PACK_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  SqliteStateStore,
  resolveCuriaActivePointers,
  resolveExternalDbPath,
  runArchFitnessCheck,
  runSqliteMigrations,
  type SchemaMigration,
} from '../packages/engines/src/index.js';
import { runCli } from '../packages/cli/src/bin.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHECK_DOCS_SRC = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry Eval',
      GIT_AUTHOR_EMAIL: 'berry-eval@test.local',
      GIT_COMMITTER_NAME: 'Berry Eval',
      GIT_COMMITTER_EMAIL: 'berry-eval@test.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isStrictlyInsideDir(parentDir: string, childPath: string): boolean {
  const realParent = realpathSync(parentDir);
  const realChild = realpathSync(childPath);
  const rel = relative(realParent, realChild);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !relative(realParent, dirname(realChild)).startsWith('..');
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close();
    } catch {
      /* ignore close errors in cleanup */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Curia 2.7.0 Export Compliance, Migration Rollback Atomicity, Prewarmer Cycles & Circular Barrels', () => {
  it('1. --curia export neutralizes adversarial runId path traversal, redacts secrets, preserves CJK & passes real Curia 2.7.0 check-docs --strict (0 warnings)', async () => {
    expect(existsSync(CHECK_DOCS_SRC)).toBe(true);

    const sandbox = makeTempDir('berry-curia27-export-');
    const repoDir = join(sandbox, 'nested', 'workspace');
    const dshHome = join(sandbox, 'dsh-home');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    // Initialize real Git workspace and copy real Curia 2.7.0 checker
    git(repoDir, ['init', '-b', 'main']);
    writeRel(repoDir, 'README.md', '# Billing Gateway Workspace\n');
    const checkDocsDst = join(repoDir, '.agents', 'tools', 'check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init workspace']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    const realRepoDir = realpathSync(repoDir);
    const gitCommonDir = resolve(realRepoDir, git(realRepoDir, ['rev-parse', '--git-common-dir']));
    const { dbPath } = resolveExternalDbPath(gitCommonDir, dshHome);

    const adversarialRunId = '../../etc/evil-run';
    const rawSkSecret = ['sk', 'liveSecret1234567890abcdef'].join('-');
    const rawBearerJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'demoPayloadPart', 'demoSignaturePart'].join('.');
    const rawApiToken = ['superSecretApiToken', '987654321'].join('');

    const objectiveWithCjkAndSecrets = [
      '完成跨区清算网关上线并轮换泄露凭据',
      rawSkSecret,
      `以及鉴权令牌 Bearer ${rawBearerJwt}`,
    ].join(' ');

    const store = SqliteStateStore.open({ dbPath });
    openStores.push(store);
    store.createRun({
      runId: adversarialRunId,
      workspaceRoot: realRepoDir,
      ownerSessionId: 'sess-curia27-adv',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 3,
      state: 'EXECUTING',
      originalObjective: objectiveWithCjkAndSecrets,
      currentObjective: objectiveWithCjkAndSecrets,
      baseCommitSha: headSha,
      maxBudgetUsd: 10.0,
      maxHours: 2.0,
    });
    store.upsertRequirements(adversarialRunId, [
      {
        reqId: 'REQ-CJK-1',
        kind: 'REQ',
        status: 'active',
        statement: '导出产物严格落盘在外部导出目录内并杜绝路径穿越逃逸',
        revisionIntroduced: 1,
      },
      {
        reqId: 'EDGE-CJK-1',
        kind: 'EDGE',
        status: 'active',
        statement: '仓内 Curia 2.7.0 战报与决策笔记必须脱敏敏感凭据并通过严格校验',
        revisionIntroduced: 1,
      },
    ]);
    store.upsertUnits(adversarialRunId, [
      {
        unitId: 'unit-cjk-1',
        parentId: null,
        kind: 'task',
        seq: 1,
        wave: 0,
        isSketch: false,
        title: `核心结算签名模块实现（禁止明文 ${rawSkSecret}）`,
        reqIds: ['REQ-CJK-1'],
        dependsOn: [],
        allowedWriteGlobs: ['src/billing/*.ts'],
        retryRung: 0,
        status: 'done',
        commitSha: headSha,
      },
      {
        unitId: 'unit-cjk-2',
        parentId: null,
        kind: 'task',
        seq: 2,
        wave: 1,
        isSketch: false,
        title: `对账审计与鉴权头脱敏校验（Bearer ${rawBearerJwt}）`,
        reqIds: ['EDGE-CJK-1'],
        dependsOn: ['unit-cjk-1'],
        allowedWriteGlobs: ['src/audit/*.ts'],
        retryRung: 1,
        status: 'done',
        commitSha: headSha,
      },
    ]);
    store.upsertOracles(adversarialRunId, [
      {
        oracleId: 'ora-cjk-1',
        reqIds: ['REQ-CJK-1'],
        kind: 'unit',
        argv: ['vitest', 'run'],
        proofStatus: 'proven',
        dirtyEpoch: 2,
        provenEpoch: 2,
        lastExitCode: 0,
      },
      {
        oracleId: 'ora-cjk-2',
        reqIds: ['EDGE-CJK-1'],
        kind: 'static',
        argv: ['node', '.agents/tools/check-docs.mjs', '--strict'],
        proofStatus: 'proven',
        dirtyEpoch: 2,
        provenEpoch: 2,
        lastExitCode: 0,
      },
    ]);
    store.runInShortTx((tx) => {
      tx.bumpWorkspaceEpoch(adversarialRunId);
      tx.bumpWorkspaceEpoch(adversarialRunId);
      tx.appendEvent(adversarialRunId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' }));
      tx.appendEvent(adversarialRunId, 'verification', JSON.stringify({ oracleId: 'ora-cjk-1', ok: true }), 'unit-cjk-1');
      tx.appendEvent(adversarialRunId, 'transition', JSON.stringify({ from: 'VERIFYING', to: 'IDLE', outcome: 'completed' }));
    });
    store.updateRunFields(adversarialRunId, {
      state: 'IDLE',
      outcome: 'completed',
      spentUsd: 0.256,
      spentTokens: 9640,
      lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
    });
    store.upsertLedgerNote(realRepoDir, {
      noteId: 'note-cjk-secret-1',
      kind: 'decision',
      scopePath: 'src/billing/gateway.ts',
      title: '敏感凭据脱敏与路径归一化策略',
      summary: `拦截泄露密钥 ${rawSkSecret} 与 Bearer ${rawBearerJwt}，并移除 API_TOKEN=${rawApiToken}。`,
      status: 'active',
    });
    store.close();

    // Invoke real CLI `berrycode export --curia --json --run ../../etc/evil-run`
    const cliRes = await runCli(['export', '--curia', '--json', '--run', adversarialRunId], {
      cwd: realRepoDir,
      dshHome,
    });
    expect(cliRes.exitCode, `stderr:\n${cliRes.stderr}\nstdout:\n${cliRes.stdout}`).toBe(0);

    const exported = JSON.parse(cliRes.stdout) as {
      mdPath: string;
      jsonPath: string;
      curiaReportPath: string | null;
      curiaNotePath: string | null;
      durationMs: number;
      eventChainValid: boolean;
    };

    expect(exported.eventChainValid).toBe(true);
    expect(exported.curiaReportPath).not.toBeNull();
    expect(exported.curiaNotePath).not.toBeNull();

    // Zero path traversal: JSON & MD land strictly inside exportDir (0700 dir / 0600 files)
    const exportDir = join(dshHome, 'berrycode', 'exports');
    expect(existsSync(exported.jsonPath)).toBe(true);
    expect(existsSync(exported.mdPath)).toBe(true);
    expect(isStrictlyInsideDir(exportDir, exported.jsonPath)).toBe(true);
    expect(isStrictlyInsideDir(exportDir, exported.mdPath)).toBe(true);
    expect(dirname(realpathSync(exported.jsonPath))).toBe(realpathSync(exportDir));
    expect(dirname(realpathSync(exported.mdPath))).toBe(realpathSync(exportDir));
    expect(statSync(exportDir).mode & 0o777).toBe(0o700);
    expect(statSync(exported.jsonPath).mode & 0o777).toBe(0o600);
    expect(statSync(exported.mdPath).mode & 0o777).toBe(0o600);
    // Confirm zero escaped traversal files were created anywhere above exportDir
    expect(existsSync(join(dshHome, 'etc'))).toBe(false);
    expect(existsSync(join(sandbox, 'etc'))).toBe(false);

    // Zero path traversal for Curia 2.7.0 .agents/ artifacts
    const researchDir = join(realRepoDir, '.agents', 'research');
    const implementedNotesDir = join(realRepoDir, '.agents', 'notes', 'implemented');
    expect(isStrictlyInsideDir(researchDir, exported.curiaReportPath!)).toBe(true);
    expect(isStrictlyInsideDir(implementedNotesDir, exported.curiaNotePath!)).toBe(true);
    expect(dirname(realpathSync(exported.curiaReportPath!))).toBe(realpathSync(researchDir));
    expect(dirname(realpathSync(exported.curiaNotePath!))).toBe(realpathSync(implementedNotesDir));

    // Verify JSON payload integrity
    const jsonPayload = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as {
      run: { runId: string; state: string; outcome: string; currentObjective: string };
      eventChain: { valid: boolean; count: number; headHash: string | null };
      requirementMatrix: { reqId: string; proven: boolean }[];
    };
    expect(jsonPayload.run.runId).toBe(adversarialRunId);
    expect(jsonPayload.run.state).toBe('IDLE');
    expect(jsonPayload.run.outcome).toBe('completed');
    expect(jsonPayload.eventChain.valid).toBe(true);
    expect(jsonPayload.eventChain.count).toBe(3);
    expect(jsonPayload.eventChain.headHash).toMatch(/^[0-9a-f]{64}$/);
    expect(jsonPayload.requirementMatrix.every((r) => r.proven)).toBe(true);

    // Verify secrets are completely redacted in exported Curia artifacts while CJK content is preserved
    const curiaReport = readFileSync(exported.curiaReportPath!, 'utf8');
    const curiaNote = readFileSync(exported.curiaNotePath!, 'utf8');
    for (const secret of [rawSkSecret, rawBearerJwt, rawApiToken]) {
      expect(curiaReport).not.toContain(secret);
      expect(curiaNote).not.toContain(secret);
    }
    expect(curiaReport).toContain('[REDACTED]');
    expect(curiaReport).toContain('Bearer [REDACTED]');
    expect(curiaNote).toContain('[REDACTED]');
    expect(curiaNote).toContain('Bearer [REDACTED]');
    expect(curiaReport).toContain('完成跨区清算网关上线并轮换泄露凭据');
    expect(curiaReport).toContain('核心结算签名模块实现');
    expect(curiaNote).toContain('敏感凭据脱敏与路径归一化策略');

    // Run REAL Curia 2.7.0 check-docs.mjs --strict on the exported .agents/ tree
    const check = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: realRepoDir,
      encoding: 'utf8',
    });
    expect(check.status, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`).toBe(0);
    expect(check.stdout).toContain('检查 2 篇 / 告警 0 条');
    expect(check.stderr.trim()).toBe('');
  });

  it('2. Mid-migration failure atomicity (v1 -> v2 ok -> v3 throws mid-SQL) rolls back v3 cleanly, keeps user_version=2, integrity_check=ok, foreign_keys=1, and preserves v1/v2 data & 0600 .bak', () => {
    const dir = makeTempDir('berry-mig-rollback-');
    const dbPath = join(dir, 'state.db');

    const db = new DatabaseSync(dbPath);
    try {
      // Initialize v1 schema and seed real v1 relational + FTS5 data
      const r1 = runSqliteMigrations(db, { dbPath, targetVersion: 1 });
      expect(r1.toVersion).toBe(1);
      expect(r1.backupPath).toBeNull();

      const now = Date.now();
      db.prepare(
        `INSERT INTO runs (
          run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at,
          tier, state, outcome, original_objective, current_objective,
          base_commit_sha, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'run-mig-v1',
        '/tmp/mig-repo',
        'sess-mig',
        process.pid,
        now + 60_000,
        3,
        'EXECUTING',
        null,
        '保留既有 v1 运行数据',
        '保留既有 v1 运行数据',
        'abcdef0123456789abcdef0123456789abcdef01',
        now,
        now,
      );
      db.prepare(
        `INSERT INTO requirements (req_id, run_id, kind, statement, revision_introduced, status, created_at)
         VALUES ('REQ-V1-KEEP', 'run-mig-v1', 'REQ', 'v1 requirement must survive v3 failure', 1, 'active', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO ledger_notes (note_id, workspace_root, kind, scope_path, title, summary, status, updated_at)
         VALUES ('note-v1-keep', '/tmp/mig-repo', 'decision', 'packages/engines', 'Migration Atomicity', 'WAL transaction rollback preserves v1 and v2 rows', 'active', ?)`,
      ).run(now);

      // Custom v2 succeeds and commits schema + data; custom v3 creates a table then throws mid-SQL
      const v2Migration: SchemaMigration = {
        toVersion: 2,
        description: 'Add v2_tag column and migration_v2_audit table with seeded row',
        up: (conn) => {
          conn.exec(`
            ALTER TABLE runs ADD COLUMN v2_tag TEXT NOT NULL DEFAULT 'v2-applied';
            CREATE TABLE migration_v2_audit (
              audit_id TEXT PRIMARY KEY,
              run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
              label TEXT NOT NULL
            );
            INSERT INTO migration_v2_audit (audit_id, run_id, label)
            VALUES ('audit-v2-1', 'run-mig-v1', 'v2-committed-intact');
          `);
        },
      };

      const v3BrokenMigration: SchemaMigration = {
        toVersion: 3,
        description: 'Creates partial_v3_table then throws SQL error midway',
        up: (conn) => {
          conn.exec(`
            CREATE TABLE partial_v3_table (
              id INTEGER PRIMARY KEY,
              payload TEXT NOT NULL
            );
            INSERT INTO partial_v3_table (id, payload) VALUES (1, 'must-be-rolled-back');
          `);
          // Mid-SQL failure after partial DDL/DML inside the same v3 transaction
          conn.exec('INSERT INTO nonexistent_v3_table (col) VALUES (42);');
        },
      };

      let thrown: unknown;
      try {
        runSqliteMigrations(db, {
          dbPath,
          targetVersion: 3,
          migrations: [v2Migration, v3BrokenMigration],
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/no such table: nonexistent_v3_table/i);

      // PRAGMA user_version must be 2 (v2 committed, v3 rolled back — NOT 3!)
      const userVersion = db.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(userVersion.user_version).toBe(2);

      // PRAGMA integrity_check === "ok", PRAGMA foreign_keys === 1, zero FK violations
      const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      expect(integrity.integrity_check).toBe('ok');
      const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // sqlite_master must NOT contain partial_v3_table, and MUST contain migration_v2_audit
      const tableNames = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
      ).map((r) => r.name);
      expect(tableNames).not.toContain('partial_v3_table');
      expect(tableNames).toContain('migration_v2_audit');

      // Existing v1 & v2 data remain 100% intact (including FTS5 index)
      const v1Run = db
        .prepare("SELECT run_id, current_objective, v2_tag FROM runs WHERE run_id = 'run-mig-v1'")
        .get() as { run_id: string; current_objective: string; v2_tag: string };
      expect(v1Run).toEqual({
        run_id: 'run-mig-v1',
        current_objective: '保留既有 v1 运行数据',
        v2_tag: 'v2-applied',
      });
      const v1Req = db
        .prepare("SELECT req_id, statement FROM requirements WHERE req_id = 'REQ-V1-KEEP'")
        .get() as { req_id: string; statement: string };
      expect(v1Req).toEqual({
        req_id: 'REQ-V1-KEEP',
        statement: 'v1 requirement must survive v3 failure',
      });
      const v2Audit = db
        .prepare("SELECT audit_id, run_id, label FROM migration_v2_audit WHERE audit_id = 'audit-v2-1'")
        .get() as { audit_id: string; run_id: string; label: string };
      expect(v2Audit).toEqual({
        audit_id: 'audit-v2-1',
        run_id: 'run-mig-v1',
        label: 'v2-committed-intact',
      });
      const ftsRows = db
        .prepare("SELECT title FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'rollback'")
        .all() as { title: string }[];
      expect(ftsRows).toEqual([{ title: 'Migration Atomicity' }]);
    } finally {
      db.close();
    }

    // Reopen persisted DB from disk to confirm durability of v2 commit & v3 rollback
    const reopened = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
      expect((reopened.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      expect(
        reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_v3_table'").get(),
      ).toBeUndefined();
      expect(
        reopened.prepare("SELECT label FROM migration_v2_audit WHERE audit_id = 'audit-v2-1'").get(),
      ).toEqual({ label: 'v2-committed-intact' });
    } finally {
      reopened.close();
    }

    // Verify 0600 .bak pre-migration backup exists and preserves original v1 snapshot 100% intact
    const backups = readdirSync(dir).filter((f) => f.startsWith('state.db.') && f.endsWith('.v1.bak'));
    expect(backups).toHaveLength(1);
    const bakPath = join(dir, backups[0]!);
    expect(statSync(bakPath).mode & 0o777).toBe(0o600);

    const bakDb = new DatabaseSync(bakPath, { readOnly: true });
    try {
      expect((bakDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      expect((bakDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1);
      expect(
        bakDb.prepare("SELECT run_id, current_objective FROM runs WHERE run_id = 'run-mig-v1'").get(),
      ).toEqual({ run_id: 'run-mig-v1', current_objective: '保留既有 v1 运行数据' });
      expect(
        bakDb.prepare("SELECT req_id FROM requirements WHERE req_id = 'REQ-V1-KEEP'").get(),
      ).toEqual({ req_id: 'REQ-V1-KEEP' });
    } finally {
      bakDb.close();
    }
  });

  it('3. ContextPrewarmerEngine terminates in <2000ms on circular Superseded-by (A<->B) + Status: done|historical + Archived, surfaces ONLY docs/ACTIVE.md, and enforces strict <=2,200 B pack & <=1,200 B reuseCatalog under pure-CJK payloads', async () => {
    const repo = makeTempDir('berry-prewarm-cycle-cjk-');
    const dbDir = makeTempDir('berry-prewarm-cycle-db-');

    git(repo, ['init', '-b', 'main']);

    // Circular Superseded-by chain: docs/A.md <-> docs/B.md
    writeRel(
      repo,
      'docs/A.md',
      [
        '# 规范甲',
        '',
        'Type: standard',
        'Status: superseded',
        'Updated: 2026-10-01',
        'Version: 1.0.0',
        'Superseded-by: [规范乙](./B.md)',
      ].join('\n'),
    );
    writeRel(
      repo,
      'docs/B.md',
      [
        '# 规范乙',
        '',
        'Type: standard',
        'Status: superseded',
        'Updated: 2026-10-02',
        'Version: 1.1.0',
        'Superseded-by: [规范甲](./A.md)',
      ].join('\n'),
    );
    // Completed plan (Status: done) & archived done doc
    writeRel(
      repo,
      '.agents/plans/2026-11-01-completed-migration.md',
      [
        '# 已完结计划',
        '',
        'Type: plan',
        'Status: done',
        'Updated: 2026-11-01',
      ].join('\n'),
    );
    writeRel(
      repo,
      'docs/DONE_ARCHIVED.md',
      [
        '# 已完成归档规范',
        '',
        'Type: standard',
        'Status: done',
        'Updated: 2026-10-15',
        'Archived: 2026-11-01',
      ].join('\n'),
    );
    // Historical standard (Status: historical)
    writeRel(
      repo,
      'docs/HISTORICAL.md',
      [
        '# 历史基线标准',
        '',
        'Type: standard',
        'Status: historical',
        'Updated: 2026-09-01',
        'Version: 0.9.0',
      ].join('\n'),
    );
    // Archived current standard (Archived: 2026-11-01)
    writeRel(
      repo,
      'docs/ARCHIVED.md',
      [
        '# 冷封存标准',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-08-01',
        'Archived: 2026-11-01',
      ].join('\n'),
    );
    // Single valid active standard
    writeRel(
      repo,
      'docs/ACTIVE.md',
      [
        '# 现行核心标准',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-11-29',
        'Version: 2.0.0',
      ].join('\n'),
    );

    // Pure-CJK source files and real git co-change history
    writeRel(
      repo,
      'src/计费/结算引擎.ts',
      [
        'export function settleBillingLedger(amount: number): number { return amount; }',
        'export interface BillingSettlementSummary { readonly totalCents: number; }',
      ].join('\n'),
    );
    writeRel(
      repo,
      'src/计费/对账调度器.ts',
      [
        'export function reconcileLedgerEntries(batchId: string): boolean { return Boolean(batchId); }',
        'export class ReconciliationCoordinator {}',
      ].join('\n'),
    );
    writeRel(
      repo,
      'src/计费/发票校验器.ts',
      'export function validateInvoiceChecksum(code: string): boolean { return code.length > 0; }\n',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', '初始化中文计费模块']);

    writeRel(
      repo,
      'src/计费/结算引擎.ts',
      [
        'export function settleBillingLedger(amount: number, currency = "CNY"): number { return currency ? amount : 0; }',
        'export interface BillingSettlementSummary { readonly totalCents: number; readonly currency: string; }',
      ].join('\n'),
    );
    writeRel(
      repo,
      'src/计费/对账调度器.ts',
      [
        'export function reconcileLedgerEntries(batchId: string, strict = true): boolean { return strict && Boolean(batchId); }',
        'export class ReconciliationCoordinator { readonly strict = true; }',
      ].join('\n'),
    );
    writeRel(
      repo,
      'src/计费/发票校验器.ts',
      'export function validateInvoiceChecksum(code: string, region = "CN"): boolean { return code.length > 0 && region.length > 0; }\n',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', '联动更新中文结算与对账模块']);

    const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
    openStores.push(store);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });

    // Flood 25 pure-CJK shared_primitive notes (~7,500 UTF-8 bytes >> 1,200 B cap)
    for (let i = 0; i < 25; i += 1) {
      const idx = String(i).padStart(2, '0');
      store.upsertLedgerNote(repo, {
        noteId: `sp-cjk-${idx}`,
        kind: 'shared_primitive',
        scopePath: `src/计费/共享原语模块${idx}.ts`,
        title: `纯中文共享结算原语函数甲乙丙丁${idx}`,
        summary: `用于高并发跨区清算网关账单金额精确汇总与对账幂等校验的核心共享原语实现编号${idx}禁止重复造轮子`,
        status: 'active',
      });
    }
    // Flood 6 pure-CJK decision notes matching unitId token so FTS5 loads heavy relevantNotes
    for (let i = 0; i < 6; i += 1) {
      store.upsertLedgerNote(repo, {
        noteId: `dec-cjk-${i}`,
        kind: 'decision',
        scopePath: `src/计费/策略${i}.ts`,
        title: `清算网关约束规则第${i}条`,
        summary: `billing 结算引擎全链路必须严格遵守字节上限约束并保持中文字符编码零截断损坏第${i}条说明`,
        status: 'active',
      });
    }

    // Verify direct resolveCuriaActivePointers & compileSliceReuseCatalog first
    const tPointers0 = performance.now();
    const pointers = resolveCuriaActivePointers(repo);
    expect(performance.now() - tPointers0).toBeLessThan(500);
    expect(pointers).toEqual(['docs/ACTIVE.md (standard v2.0.0)']);

    const rawCatalog = engine.compileSliceReuseCatalog('run-cjk-stress');
    expect(rawCatalog.length).toBeGreaterThan(0);
    expect(capsuleBytes(rawCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(Buffer.byteLength(rawCatalog, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(rawCatalog).not.toContain('\uFFFD');
    expect(hasLoneSurrogate(rawCatalog)).toBe(false);

    // Run full buildSubagentPack under pure-CJK pressure and assert < 2000ms + strict byte caps
    const t0 = performance.now();
    const pack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-cjk-stress',
      unitId: 'unit-billing-cjk',
      targetPaths: ['src/计费/结算引擎.ts'],
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(evalPerfBudget(2000));
    expect(pack.curiaActivePointers).toEqual(['docs/ACTIVE.md (standard v2.0.0)']);
    for (const bad of ['docs/A.md', 'docs/B.md', 'DONE_ARCHIVED', 'completed-migration', 'HISTORICAL', 'ARCHIVED.md']) {
      expect(pack.curiaActivePointers.some((p) => p.includes(bad))).toBe(false);
    }

    const serialized = JSON.stringify(pack);
    expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(pack.totalBytes).toBeLessThanOrEqual(2200);
    expect(pack.totalBytes).toBe(Buffer.byteLength(serialized, 'utf8'));
    expect(pack.reuseCatalog.length).toBeGreaterThan(0);
    expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(Buffer.byteLength(pack.reuseCatalog, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(serialized).not.toContain('\uFFFD');
    expect(hasLoneSurrogate(serialized)).toBe(false);

    // Tight pure-CJK budget also truncates cleanly on UTF-8 character boundaries
    const tightPack = await engine.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-cjk-stress',
      unitId: 'unit-billing-cjk',
      targetPaths: ['src/计费/结算引擎.ts'],
      maxBytes: 360,
    });
    const tightSerialized = JSON.stringify(tightPack);
    expect(tightPack.totalBytes).toBeLessThanOrEqual(360);
    expect(tightPack.totalBytes).toBe(Buffer.byteLength(tightSerialized, 'utf8'));
    expect(tightSerialized).not.toContain('\uFFFD');
    expect(hasLoneSurrogate(tightSerialized)).toBe(false);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });

  it('4. runArchFitnessCheck terminates in <500ms with zero stack overflow on circular export * from barrels (a.ts <-> b.ts) and accurately verifies public_api', () => {
    const repo = makeTempDir('berry-arch-cycle-');

    writeRel(
      repo,
      '.berrycode/arch-manifest.yaml',
      [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/src/**"]',
        '    forbid_imports: ["node:*"]',
        'public_api:',
        '  packages/core/src/a.ts:',
        '    - ok',
        '  packages/core/src/b.ts:',
        '    - ok',
      ].join('\n'),
    );
    writeRel(repo, 'packages/core/src/a.ts', 'export * from "./b.js";\n');
    writeRel(repo, 'packages/core/src/b.ts', 'export * from "./a.js";\nexport const ok = 1;\n');

    // 2-node circular barrel satisfies public_api in <500ms with zero stack overflow
    const t0 = performance.now();
    const passFindings = runArchFitnessCheck(repo);
    const passElapsedMs = performance.now() - t0;
    expect(passElapsedMs).toBeLessThan(evalPerfBudget(500));
    expect(passFindings).toEqual([]);

    // Expand to 3-node circular barrel (a -> b -> c -> a) and require one present + one missing symbol
    writeRel(repo, 'packages/core/src/b.ts', 'export * from "./a.js";\nexport * from "./c.js";\nexport const ok = 1;\n');
    writeRel(repo, 'packages/core/src/c.ts', 'export * from "./a.js";\nexport const deepOk = 2;\n');
    writeRel(
      repo,
      '.berrycode/arch-manifest.yaml',
      [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/src/**"]',
        '    forbid_imports: ["node:*"]',
        'public_api:',
        '  packages/core/src/a.ts:',
        '    - ok',
        '    - deepOk',
        '    - missingFromCycle',
      ].join('\n'),
    );

    const t1 = performance.now();
    const regressionFindings = runArchFitnessCheck(repo);
    const regressionElapsedMs = performance.now() - t1;
    expect(regressionElapsedMs).toBeLessThan(evalPerfBudget(500));
    expect(regressionFindings).toEqual([
      {
        analyzer: 'arch-manifest',
        severity: 'error',
        path: 'packages/core/src/a.ts',
        message: 'Public API regression: missing required export "missingFromCycle"',
      },
    ]);
  });
});
