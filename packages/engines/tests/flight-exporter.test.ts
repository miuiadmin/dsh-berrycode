import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { exportFlightReport } from '../src/flight-exporter.js';
import { SqliteStateStore } from '../src/sqlite-store.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const CHECK_DOCS_SRC = existsSync(resolve(REPO_ROOT, '.agents/tools/check-docs.mjs')) ? resolve(REPO_ROOT, '.agents/tools/check-docs.mjs') : resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');
const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedRun(store: SqliteStateStore, runId: string, workspaceRoot: string): void {
  const baseTs = Date.UTC(2026, 10, 28, 10, 0, 0);
  store.createRun({
    runId,
    workspaceRoot,
    ownerSessionId: 'sess-exporter-1',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 3,
    state: 'EXECUTING',
    originalObjective: 'Implement deterministic flight report exporter with Curia output',
    currentObjective: 'Implement deterministic flight report exporter with Curia output',
    baseCommitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    maxBudgetUsd: 12.5,
    maxHours: 4,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Export external markdown and JSON flight reports under 50ms', revisionIntroduced: 1 },
    { reqId: 'EDGE-1', kind: 'EDGE', status: 'active', statement: 'Pass Curia 2.7 check-docs strict mode with zero warnings', revisionIntroduced: 1 },
  ]);
  store.upsertUnits(runId, [
    {
      unitId: 'unit-1', parentId: null, kind: 'task', seq: 1, wave: 0, isSketch: false,
      title: 'Implement external flight exporter', reqIds: ['REQ-1'], dependsOn: [],
      allowedWriteGlobs: ['packages/engines/src/flight-exporter.ts'], retryRung: 0, status: 'done',
      commitSha: '11223344556677889900aabbccddeeff00112233',
    },
    {
      unitId: 'unit-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false,
      title: 'Add Curia 2.7 strict export and tests', reqIds: ['EDGE-1'], dependsOn: ['unit-1'],
      allowedWriteGlobs: ['packages/engines/tests/flight-exporter.test.ts'], retryRung: 1, status: 'done',
      commitSha: 'ffeeddccbbaa99887766554433221100ffeeddcc',
    },
  ]);
  store.upsertOracles(runId, [
    {
      oracleId: 'ora-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'],
      proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2, lastExitCode: 0,
    },
    {
      oracleId: 'ora-2', reqIds: ['EDGE-1'], kind: 'static', argv: ['node', '.agents/tools/check-docs.mjs', '--strict'],
      proofStatus: 'proven', dirtyEpoch: 2, provenEpoch: 2, lastExitCode: 0,
    },
  ]);
  store.runInShortTx((tx) => {
    tx.bumpWorkspaceEpoch(runId);
    tx.bumpWorkspaceEpoch(runId);
    tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' }));
    tx.appendEvent(runId, 'verification', JSON.stringify({ oracleId: 'ora-1', ok: true }), 'unit-1');
    tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'VERIFYING', to: 'IDLE', outcome: 'completed' }));
  });
  store.updateRunFields(runId, {
    state: 'IDLE',
    outcome: 'completed',
    spentUsd: 0.425,
    spentTokens: 18420,
    lastAssessVerdict: 'READY_FOR_100PCT_CLOSEOUT',
  });
  store.upsertLedgerNote(workspaceRoot, {
    noteId: 'note-dec-1',
    kind: 'decision',
    scopePath: 'packages/engines/src/flight-exporter.ts',
    title: '采用只读短事务导出战报',
    summary: '在 runInShortTx 内只读采样仓外 SQLite 状态与事件链，避免跨 await 持锁并保证零 LLM 开销。',
    status: 'active',
  });
  store.upsertLedgerNote(workspaceRoot, {
    noteId: 'note-debt-1',
    kind: 'debt',
    scopePath: 'packages/engines/src/flight-exporter.ts',
    title: '后续接入 CLI --curia 子命令',
    summary: 'M3 阶段由 packages/cli 暴露 berrycode export --curia 包装入口。',
    dueAt: baseTs + 86_400_000,
    maxFileLoc: 160,
    status: 'active',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('flight-exporter', () => {
  it('exports external <runId>.{md,json} in <1000ms with valid event chain, 0700/0600 modes, and zero target repo writes', () => {
    const root = mkTemp('berry-exporter-ext-');
    const targetRepo = join(root, 'target-repo');
    const dbPath = join(root, 'external-state', 'state.db');
    const exportDir = join(root, 'external-exports');
    mkdirSync(targetRepo, { recursive: true });

    const store = SqliteStateStore.open({ dbPath });
    try {
      seedRun(store, 'run-2026-001', targetRepo);
      const res = exportFlightReport({ store, runId: 'run-2026-001', exportDir, date: '2026-11-28' });

      expect(res.durationMs).toBeLessThan(1000);
      expect(res.eventChainValid).toBe(true);
      expect(res.curiaReportPath).toBeNull();
      expect(res.curiaNotePath).toBeNull();
      expect(res.jsonPath).toBe(join(exportDir, 'run-2026-001.json'));
      expect(res.mdPath).toBe(join(exportDir, 'run-2026-001.md'));
      expect(existsSync(res.jsonPath)).toBe(true);
      expect(existsSync(res.mdPath)).toBe(true);

      // Zero writes inside target repository when writeCuriaDir is omitted
      expect(readdirSync(targetRepo)).toEqual([]);

      // Strict external permissions: 0700 dir / 0600 files
      expect(statSync(exportDir).mode & 0o777).toBe(0o700);
      expect(statSync(res.jsonPath).mode & 0o777).toBe(0o600);
      expect(statSync(res.mdPath).mode & 0o777).toBe(0o600);

      // Verify JSON content
      const json = JSON.parse(readFileSync(res.jsonPath, 'utf8')) as {
        run: { runId: string; state: string; outcome: string; spentTokens: number; spentUsd: number };
        eventChain: { valid: boolean; count: number; headHash: string | null; brokenAtIndex: number | null };
        requirementMatrix: { reqId: string; proven: boolean }[];
        units: { unitId: string; status: string }[];
        ledgerNotes: { noteId: string; kind: string }[];
      };
      expect(json.run.runId).toBe('run-2026-001');
      expect(json.run.outcome).toBe('completed');
      expect(json.run.spentTokens).toBe(18420);
      expect(json.eventChain.valid).toBe(true);
      expect(json.eventChain.count).toBe(3);
      expect(json.eventChain.headHash).toMatch(/^[0-9a-f]{64}$/);
      expect(json.requirementMatrix.map((r) => [r.reqId, r.proven])).toEqual([
        ['EDGE-1', true],
        ['REQ-1', true],
      ]);
      expect(json.units).toHaveLength(2);
      expect(json.ledgerNotes.map((n) => n.noteId).sort()).toEqual(['note-debt-1', 'note-dec-1']);

      // Verify Markdown content
      const md = readFileSync(res.mdPath, 'utf8');
      expect(md).toContain('# BerryCode 飞行战报：run-2026-001');
      expect(md).toContain('`REQ-1`');
      expect(md).toContain('`unit-1`');
      expect(md).toContain('VALID');
      expect(md).toContain('18420 Token');
      expect(md).toContain('采用只读短事务导出战报');

      // Read-only export must not disturb RAM integrity sentinel
      expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    } finally {
      store.close();
    }
  });

  it('writes Curia 2.7 research report and implemented note that pass real check-docs.mjs --strict with 0 warnings', () => {
    expect(existsSync(CHECK_DOCS_SRC)).toBe(true);
    const root = mkTemp('berry-exporter-curia-');
    const curiaWs = join(root, 'curia-workspace');
    const agentsDir = join(curiaWs, '.agents');
    const checkDocsDst = join(agentsDir, 'tools', 'check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

    const dbPath = join(root, 'state', 'state.db');
    const exportDir = join(root, 'exports');
    const store = SqliteStateStore.open({ dbPath });
    try {
      seedRun(store, 'Run_Alpha/42', curiaWs);
      const res = exportFlightReport({
        store,
        runId: 'Run_Alpha/42',
        exportDir,
        writeCuriaDir: agentsDir,
        date: '2026-11-28',
      });

      expect(res.durationMs).toBeLessThan(1000);
      expect(res.eventChainValid).toBe(true);
      expect(res.curiaReportPath).toBe(join(agentsDir, 'research', '2026-11-28-berrycode-run-run-alpha-42.md'));
      expect(res.curiaNotePath).toBe(join(agentsDir, 'notes', 'implemented', '2026-11-28-berrycode-run-run-alpha-42.md'));

      const reportText = readFileSync(res.curiaReportPath!, 'utf8');
      const noteText = readFileSync(res.curiaNotePath!, 'utf8');

      // Validate strict Curia 2.7 structure and prose rules (no emoji, valid headers, required sections)
      const emojiRe = /\p{Extended_Pictographic}/u;
      expect(emojiRe.test(reportText)).toBe(false);
      expect(emojiRe.test(noteText)).toBe(false);

      expect(reportText).toContain('\nType: evidence\nStatus: current\nUpdated: 2026-11-28\n');
      expect(reportText).toContain('## 采集内容');
      expect(reportText).toContain('## 采集方式');
      expect(reportText).toContain('## 适用边界');

      expect(noteText).toMatch(/^# Agent Note: .+\n\nStatus: implemented\n/);
      expect(noteText).not.toContain('\nType:');
      expect(noteText).toContain('## Problem');
      expect(noteText).toContain('## Decision');
      expect(noteText).toContain('## Alternatives considered');
      expect(noteText).toContain('## Consequences');
      expect(noteText).toContain('## Related');

      // Run real Curia 2.7 checker in strict mode
      const check = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
        cwd: curiaWs,
        encoding: 'utf8',
      });
      expect(check.status, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`).toBe(0);
      expect(check.stdout).toContain('检查 2 篇 / 告警 0 条');
      expect(check.stderr.trim()).toBe('');
    } finally {
      store.close();
    }
  });

  it('detects a broken event hash chain and reports eventChainValid: false', () => {
    const root = mkTemp('berry-exporter-tamper-');
    const dbPath = join(root, 'state.db');
    const exportDir = join(root, 'exports');

    const store1 = SqliteStateStore.open({ dbPath });
    seedRun(store1, 'run-broken', root);
    store1.close();

    // Tamper with second event's stored hash on disk before reopening store
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE events SET event_hash = ? WHERE run_id = 'run-broken' AND seq = 2").run('0'.repeat(64));
    raw.close();

    // V2-R08: writable and plain read-only opens reject offline event-chain tampering;
    // only an explicit forensic read-only open may load it, so export can report eventChainValid: false.
    expect(() => SqliteStateStore.open({ dbPath })).toThrow(/Offline event hash chain tamper/);
    expect(() => SqliteStateStore.open({ dbPath, readOnly: true })).toThrow(/Offline event hash chain tamper/);
    expect(() => SqliteStateStore.open({ dbPath, forensic: true })).toThrow(/Offline event hash chain tamper/);
    const store2 = SqliteStateStore.open({ dbPath, readOnly: true, forensic: true });
    try {
      const res = exportFlightReport({ store: store2, runId: 'run-broken', exportDir, date: '2026-11-28' });
      expect(res.eventChainValid).toBe(false);
      const json = JSON.parse(readFileSync(res.jsonPath, 'utf8')) as {
        eventChain: { valid: boolean; brokenAtIndex: number | null };
      };
      expect(json.eventChain.valid).toBe(false);
      expect(json.eventChain.brokenAtIndex).toBe(1);
    } finally {
      store2.close();
    }
  });

  it('supports :memory: stores and validates missing runId and invalid date format', () => {
    const root = mkTemp('berry-exporter-mem-');
    const exportDir = join(root, 'exports');
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    try {
      seedRun(store, 'run-mem', root);
      const res = exportFlightReport({ store, runId: 'run-mem', exportDir });
      expect(res.eventChainValid).toBe(true);
      expect(existsSync(res.jsonPath)).toBe(true);

      expect(() => exportFlightReport({ store, runId: 'missing-run', exportDir })).toThrow(/Run not found/);
      expect(() => exportFlightReport({ store, runId: 'run-mem', exportDir, date: '2026/11/28' })).toThrow(/Invalid date/);
    } finally {
      store.close();
    }
  });

  it('ENG-20: requires all bound oracles proven, lists all :memory: notes, and redacts secrets in in-repo Curia markdown', () => {
    const root = mkTemp('berry-exporter-eng20-');
    const curiaWs = join(root, 'ws');
    const agentsDir = join(curiaWs, '.agents');
    const checkDocsDst = join(agentsDir, 'tools', 'check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
    const exportDir = join(root, 'exports');
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    try {
      seedRun(store, 'run-eng20', curiaWs);
      store.updateRunFields('run-eng20', {
        currentObjective: 'Rotate key sk-supersecret12345678 and token ghp_1234567890abcdef1234 with Bearer eyJhbGciOiJIUzI1NiJ9',
      });
      // Add a second failing oracle to REQ-1 and a requirement with zero oracles
      store.upsertRequirements('run-eng20', [
        { reqId: 'REQ-UNBOUND', kind: 'REQ', status: 'active', statement: 'Unbound requirement', revisionIntroduced: 1 },
      ]);
      store.upsertOracles('run-eng20', [
        { oracleId: 'ora-1b', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'], proofStatus: 'failed', dirtyEpoch: 2, provenEpoch: null, lastExitCode: 1 },
      ]);
      // Unrelated keyword note to confirm :memory: uses listLedgerNotes instead of FTS5 seed workaround
      store.upsertLedgerNote(curiaWs, {
        noteId: 'note-unrelated-secret',
        kind: 'decision',
        scopePath: 'src/auth.ts',
        title: 'Zzzqzxv',
        summary: 'API_KEY=topsecret999999',
        status: 'active',
      });

      const res = exportFlightReport({ store, runId: 'run-eng20', exportDir, writeCuriaDir: agentsDir, date: '2026-11-28' });
      const json = JSON.parse(readFileSync(res.jsonPath, 'utf8')) as {
        requirementMatrix: { reqId: string; proven: boolean }[];
        ledgerNotes: { noteId: string }[];
      };
      expect(json.requirementMatrix.map((r) => [r.reqId, r.proven])).toEqual([
        ['EDGE-1', true],
        ['REQ-1', false],
        ['REQ-UNBOUND', false],
      ]);
      expect(json.ledgerNotes.map((n) => n.noteId)).toContain('note-unrelated-secret');

      const reportText = readFileSync(res.curiaReportPath!, 'utf8');
      const noteText = readFileSync(res.curiaNotePath!, 'utf8');
      for (const secret of ['sk-supersecret12345678', 'ghp_1234567890abcdef1234', 'eyJhbGciOiJIUzI1NiJ9', 'topsecret999999']) {
        expect(reportText).not.toContain(secret);
        expect(noteText).not.toContain(secret);
      }
      expect(reportText).toContain('[REDACTED]');
      expect(noteText).toContain('[REDACTED]');
      const check = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], { cwd: curiaWs, encoding: 'utf8' });
      expect(check.status, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`).toBe(0);
    } finally {
      store.close();
    }
  });

  it('FE-01: redacts secrets across exported external .json (keeping valid JSON) and .md artifacts', () => {
    const root = mkTemp('berry-exporter-fe01-');
    const exportDir = join(root, 'exports');
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    const pemBody = 'MIIEvQIBADANBgkqhkiG9w0';
    const pem = `${'-----BEGIN '}PRIVATE KEY-----\n${pemBody}\n${'-----END '}PRIVATE KEY-----`;
    const skTok = `${'sk'}-secretkey1234567890`;
    const ghTok = `${'ghp'}_abcdef1234567890abcd`;
    const awsKey = `${'AKIA'}IOSFODNN7EXAMPLE`;
    const jwtTok = 'eyJhbGciOiJIUzI1NiJ9.payload';
    const bearer = `${'Bearer'} ${jwtTok}`;
    const secrets = [pemBody, skTok, ghTok, awsKey, jwtTok, 'superSecretPass123', 'topSecretApiVal999', 'evtTokenVal888'];
    try {
      store.createRun({
        runId: 'run-fe01',
        workspaceRoot: root,
        ownerSessionId: 'sess-fe01',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'IDLE',
        originalObjective: `Use ${pem} and ${skTok}`,
        currentObjective: `Auth ${bearer} with ${ghTok}`,
        baseCommitSha: 'a'.repeat(40),
      });
      store.upsertRequirements('run-fe01', [
        { reqId: 'REQ-SEC', kind: 'REQ', status: 'active', statement: `AWS key ${awsKey}`, revisionIntroduced: 1 },
      ]);
      store.upsertUnits('run-fe01', [
        {
          unitId: 'u-sec', parentId: null, kind: 'task', seq: 1, wave: 0, isSketch: false,
          title: 'Rotate PASSWORD=superSecretPass123', reqIds: ['REQ-SEC'], dependsOn: [],
          allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null, lastFailureSig: 'API_KEY="topSecretApiVal999"',
        },
      ]);
      store.upsertOracles('run-fe01', [
        { oracleId: 'ora-sec', reqIds: ['REQ-SEC'], kind: 'unit', argv: ['curl', '-H', `Authorization: ${bearer}`], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
      ]);
      store.runInShortTx((tx) => {
        tx.appendEvent('run-fe01', 'verification', JSON.stringify({ API_TOKEN: 'evtTokenVal888', key: skTok }), 'u-sec');
      });
      store.upsertLedgerNote(root, {
        noteId: 'note-fe01', kind: 'debt', scopePath: 'src/auth.ts',
        title: `Drop ${skTok}`, summary: 'API_KEY=topSecretApiVal999', upgradePlan: `Replace ${awsKey}`, status: 'active',
      });

      const res = exportFlightReport({ store, runId: 'run-fe01', exportDir, date: '2026-11-28' });
      const rawJson = readFileSync(res.jsonPath, 'utf8');
      const rawMd = readFileSync(res.mdPath, 'utf8');
      // Exported JSON must remain valid JSON (replacer redacts string values without stripping JSON quotes)
      const parsed = JSON.parse(rawJson) as { run: { currentObjective: string }; events: { payloadJson: string }[] };
      expect(parsed.run.currentObjective).toContain('[REDACTED]');
      expect(parsed.events[0]?.payloadJson).toContain('[REDACTED]');
      for (const s of secrets) {
        expect(rawJson).not.toContain(s);
        expect(rawMd).not.toContain(s);
      }
      expect(rawMd).toContain('[REDACTED]');
    } finally {
      store.close();
    }
  });
});
