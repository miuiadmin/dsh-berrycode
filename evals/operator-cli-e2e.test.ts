import { execFileSync, spawnSync } from 'node:child_process';
import { checkAnalyzerRan, checkAnalyzersGreen, checkErrorFindings, checkHeadlinePass } from './helpers/cli-check-output.js';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveExternalDbPath, SqliteStateStore } from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');
const CHECK_DOCS_SRC = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

interface CliSubprocessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ExportJsonOutput {
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly curiaReportPath: string | null;
  readonly curiaNotePath: string | null;
  readonly durationMs: number;
  readonly eventChainValid: boolean;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function spawnCompiledCli(
  args: readonly string[],
  cwd: string,
  dshHome: string,
): CliSubprocessResult {
  const proc = spawnSync(process.execPath, ['--no-warnings', BIN_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
    },
    encoding: 'utf8',
    timeout: Math.round(harnessBudget(25000)),
  });
  if (proc.error) {
    throw proc.error;
  }
  return {
    status: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

describe('Operator CLI Zero-Mock Subprocess E2E Workflow', () => {
  it(
    'executes all 6 compiled CLI subcommands (status, check, debt, rollback, export, selftest) across an evolving temp Git repo + external $DSH_HOME',
    () => {
      expect(existsSync(BIN_PATH), `Compiled CLI binary missing: ${BIN_PATH}`).toBe(true);
      expect(existsSync(CHECK_DOCS_SRC), `Curia checker missing: ${CHECK_DOCS_SRC}`).toBe(true);

      const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-operator-cli-e2e-')));
      const repoDir = join(tempRoot, 'repo');
      const dshHome = join(tempRoot, 'dsh-home');

      try {
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(dshHome, { recursive: true });

        // Initialize a real Git repo with an opt-in .berrycode/arch-manifest.yaml and custom .git/hooks/pre-commit
        gitSync(repoDir, ['init', '-b', 'main']);
        gitSync(repoDir, ['config', 'user.name', 'Berry Operator E2E']);
        gitSync(repoDir, ['config', 'user.email', 'operator-e2e@berrycode.local']);

        writeRel(
          repoDir,
          '.berrycode/arch-manifest.yaml',
          [
            'layers:',
            '  - name: domain',
            '    globs:',
            '      - src/domain/**',
            '    forbid_imports:',
            '      - ../infra/*',
            '      - src/infra/**',
            '',
          ].join('\n'),
        );
        writeRel(
          repoDir,
          'src/infra/db.ts',
          'export function queryOrderTotal(orderId: string): number {\n  return orderId.length * 10;\n}\n',
        );
        writeRel(
          repoDir,
          'src/domain/order.ts',
          'export function computeOrderTotal(items: readonly number[]): number {\n  return items.reduce((sum, price) => sum + price, 0);\n}\n',
        );

        const hooksDir = join(repoDir, '.git', 'hooks');
        mkdirSync(hooksDir, { recursive: true });
        const preCommitPath = join(hooksDir, 'pre-commit');
        const customHookBody = '#!/bin/sh\necho operator-custom-hook\n';
        writeFileSync(preCommitPath, customHookBody, 'utf8');
        const hooksBefore = readdirSync(hooksDir).sort();

        gitSync(repoDir, ['add', '-A']);
        gitSync(repoDir, ['commit', '-m', 'chore: seed clean operator workspace']);

        const externalDb = resolveExternalDbPath(join(repoDir, '.git'), dshHome);
        const berryExternalDir = join(dshHome, 'berrycode');

        // -------------------------------------------------------------------
        // 1. Subcommand 1 (`status` on clean repo): exits 0, IDLE, zero DB files
        // -------------------------------------------------------------------
        const idleStatus = spawnCompiledCli(['status'], repoDir, dshHome);
        expect(idleStatus.status, idleStatus.stderr).toBe(0);
        expect(idleStatus.stderr).toBe('');
        expect(idleStatus.stdout).toContain('IDLE');
        expect(existsSync(berryExternalDir)).toBe(false);
        expect(existsSync(externalDb.dbPath)).toBe(false);
        expect(existsSync(join(repoDir, '.dsh'))).toBe(false);

        // -------------------------------------------------------------------
        // 2. Subcommand 2 (`check` red -> green): anti-slop empty catch {} + arch layer violation
        // -------------------------------------------------------------------
        writeRel(
          repoDir,
          'src/domain/order.ts',
          [
            "import { queryOrderTotal } from '../infra/db.js';",
            '',
            'export function computeOrderTotal(items: readonly number[], orderId = "ord-1"): number {',
            '  try {',
            '    const base = items.reduce((sum, price) => sum + price, 0);',
            '    return base + queryOrderTotal(orderId);',
            '  } catch {}',
            '  return 0;',
            '}',
            '',
          ].join('\n'),
        );

        const checkRed = spawnCompiledCli(['check'], repoDir, dshHome);
        expect(checkRed.status, checkRed.stderr).toBe(1);
        expect(checkRed.stderr).toBe('');
        expect(checkRed.stdout).toContain('BerryCode check (git): FAIL');
        expect(checkRed.stdout).toContain('diff-guard: FAIL');
        expect(checkRed.stdout).toContain('EMPTY_CATCH');
        expect(checkRed.stdout).toContain('analyzers: FAIL');
        expect(checkRed.stdout).toContain('arch-manifest');
        expect(checkRed.stdout).toContain('Layer domain forbids import "../infra/db.js"');
        expect(readdirSync(hooksDir).sort()).toEqual(hooksBefore);
        expect(readFileSync(preCommitPath, 'utf8')).toBe(customHookBody);
        expect(existsSync(berryExternalDir)).toBe(false);
        expect(existsSync(externalDb.dbPath)).toBe(false);

        // Fix both findings -> `check` must turn green (exit 0)
        writeRel(
          repoDir,
          'src/domain/order.ts',
          [
            'export function computeOrderTotal(items: readonly number[]): number {',
            '  try {',
            '    return items.reduce((sum, price) => sum + price, 0);',
            '  } catch (err) {',
            '    throw new Error(`Order total failed: ${String(err)}`);',
            '  }',
            '}',
            '',
          ].join('\n'),
        );

        const checkGreen = spawnCompiledCli(['check'], repoDir, dshHome);
        expect(checkGreen.status, checkGreen.stderr).toBe(0);
        expect(checkGreen.stderr).toBe('');
        expect(checkGreen.stdout).toContain('BerryCode check (git): PASS');
        expect(checkGreen.stdout).toContain('diff-guard: PASS (0 findings');
        // Parse the report instead of matching a frozen analyzer list: the dogfood repo carries an
        // arch-manifest, so that analyzer must really have RUN (a "did not run" warn is not a run),
        // the leg is green, and no error finding is left. Which other analyzers run is host tooling;
        // it is never pinned here.
        expect(checkHeadlinePass(checkGreen.stdout), checkGreen.stdout).toBe(true);
        expect(checkAnalyzersGreen(checkGreen.stdout), checkGreen.stdout).toBe(true);
        expect(checkAnalyzerRan(checkGreen.stdout, 'arch-manifest'), checkGreen.stdout).toBe(true);
        expect(checkErrorFindings(checkGreen.stdout), checkGreen.stdout).toEqual([]);
        expect(readdirSync(hooksDir).sort()).toEqual(hooksBefore);
        expect(readFileSync(preCommitPath, 'utf8')).toBe(customHookBody);
        expect(existsSync(berryExternalDir)).toBe(false);
        expect(existsSync(externalDb.dbPath)).toBe(false);

        gitSync(repoDir, ['add', 'src/domain/order.ts']);
        gitSync(repoDir, ['commit', '-m', 'fix: remove empty catch and illegal infra import']);

        // -------------------------------------------------------------------
        // 3. Subcommands 3, 4, 5 (`status`, `debt`, `rollback` on active crashed T3 Run)
        // -------------------------------------------------------------------
        const runId = 'run-op-t3-01';
        const headBeforeRollback = gitSync(repoDir, ['rev-parse', 'HEAD']);

        const store = SqliteStateStore.open({ gitCommonDir: join(repoDir, '.git'), dshHome });
        try {
          store.createRun({
            runId,
            workspaceRoot: repoDir,
            ownerSessionId: 'sess-op-t3',
            ownerPid: 999_999,
            leaseMs: 60_000,
            tier: 3,
            state: 'EXECUTING',
            originalObjective: 'Harden checkout order pricing and verify operator CLI recovery',
            baseCommitSha: headBeforeRollback,
            maxBudgetUsd: 5.0,
          });
          store.upsertRequirements(runId, [
            {
              reqId: 'REQ-OP-1',
              kind: 'REQ',
              status: 'active',
              statement: 'Order domain layer stays isolated from infra DB imports',
              revisionIntroduced: 1,
              forbiddenGlobs: [],
            },
            {
              reqId: 'REQ-OP-2',
              kind: 'REQ',
              status: 'active',
              statement: 'Crashed T3 workspace recovers without mutating HEAD',
              revisionIntroduced: 1,
              forbiddenGlobs: [],
            },
          ]);
          store.upsertUnits(runId, [
            {
              unitId: 'U-OP-1',
              parentId: null,
              kind: 'task',
              seq: 1,
              wave: 0,
              isSketch: false,
              title: 'Enforce domain layer boundary',
              reqIds: ['REQ-OP-1'],
              dependsOn: [],
              allowedWriteGlobs: ['src/domain/**'],
              retryRung: 0,
              status: 'done',
              commitSha: headBeforeRollback,
            },
            {
              unitId: 'U-OP-2',
              parentId: null,
              kind: 'task',
              seq: 2,
              wave: 1,
              isSketch: false,
              title: 'Finalize batch pricing recovery',
              reqIds: ['REQ-OP-2'],
              dependsOn: ['U-OP-1'],
              allowedWriteGlobs: ['src/domain/**'],
              retryRung: 0,
              status: 'in_progress',
              commitSha: null,
            },
          ]);
          store.upsertOracles(runId, [
            {
              oracleId: 'O-OP-1',
              reqIds: ['REQ-OP-1'],
              kind: 'static',
              argv: ['node', '--version'],
              proofStatus: 'proven',
              dirtyEpoch: 0,
              provenEpoch: 0,
              lastExitCode: 0,
            },
            {
              oracleId: 'O-OP-2',
              reqIds: ['REQ-OP-2'],
              kind: 'unit',
              argv: ['node', '--test'],
              proofStatus: 'unverified',
              dirtyEpoch: 0,
              provenEpoch: null,
              lastExitCode: null,
            },
          ]);
          store.runInShortTx((tx) => {
            tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING', tier: 3 }));
            tx.appendEvent(runId, 'verification', JSON.stringify({ oracleId: 'O-OP-1', ok: true }), 'U-OP-1');
          });
          store.upsertLedgerNote(repoDir, {
            noteId: 'debt-op-1',
            kind: 'debt',
            scopePath: 'src/domain/order.ts',
            title: 'Temporary fallback pricing path',
            summary: 'Remove legacy fallback once batch pricer lands',
            ceiling: 'v1.1',
            dueAt: null,
            maxFileLoc: 250,
            upgradePlan: 'Replace with streaming order pricer',
            status: 'active',
          });
          store.upsertLedgerNote(repoDir, {
            noteId: 'debt-op-retired',
            kind: 'debt',
            scopePath: 'src/infra/db.ts',
            title: 'Retired legacy connector',
            summary: 'Already removed prior to T3 run',
            ceiling: null,
            dueAt: null,
            maxFileLoc: null,
            upgradePlan: null,
            status: 'retired',
          });
        } finally {
          store.close();
        }

        // Plant a dirty file + expired .git/index.lock (> 60s old)
        writeRel(repoDir, 'src/crashed-wip.ts', 'export const crashedDraft = "unsaved-t3-wip";\n');
        const indexLockPath = join(repoDir, '.git', 'index.lock');
        writeFileSync(indexLockPath, '', 'utf8');
        const expiredEpochSec = Date.now() / 1000 - 180;
        utimesSync(indexLockPath, expiredEpochSec, expiredEpochSec);
        expect(existsSync(indexLockPath)).toBe(true);

        // Subcommand 3 (`status` on active T3 Run)
        const activeStatus = spawnCompiledCli(['status'], repoDir, dshHome);
        expect(activeStatus.status, activeStatus.stderr).toBe(0);
        expect(activeStatus.stderr).toBe('');
        expect(activeStatus.stdout).toContain(`run=${runId}`);
        expect(activeStatus.stdout).toContain('state=EXECUTING');
        expect(activeStatus.stdout).toContain('tier=T3');
        expect(activeStatus.stdout).toContain('reqs=2');
        expect(activeStatus.stdout).toContain('units=1/2');
        expect(activeStatus.stdout).toContain('oracles=1/2');
        expect(activeStatus.stdout).toContain('sentinel=PINNED@open');

        // Subcommand 4 (`debt` lists active `debt-op-1`)
        const debtRes = spawnCompiledCli(['debt'], repoDir, dshHome);
        expect(debtRes.status, debtRes.stderr).toBe(0);
        expect(debtRes.stderr).toBe('');
        expect(debtRes.stdout).toContain('Active debt ledger (1):');
        expect(debtRes.stdout).toContain('debt-op-1');
        expect(debtRes.stdout).toContain('Temporary fallback pricing path');
        expect(debtRes.stdout).not.toContain('debt-op-retired');

        // Subcommand 5 (`rollback` clears .git/index.lock, creates refs/berrycode/crash/..., leaves HEAD unchanged)
        const rollbackRes = spawnCompiledCli(['rollback', runId], repoDir, dshHome);
        expect(rollbackRes.status, rollbackRes.stderr).toBe(0);
        expect(rollbackRes.stderr).toBe('');
        expect(rollbackRes.stdout).toContain(`Rollback snapshot complete: run=${runId}`);
        // W97-F10 contract: an ownerless lock older than STALE_LOCK_AGE_MS (60s) is cleared.
        expect(rollbackRes.stdout).toContain('clearedLocks=1');
        const crashRefMatch = /crashRef=(refs\/berrycode\/crash\/[^\s]+)/.exec(rollbackRes.stdout);
        expect(crashRefMatch?.[1]).toBeTruthy();
        const crashRef = crashRefMatch![1]!;

        expect(existsSync(indexLockPath)).toBe(false);
        const crashCommitSha = gitSync(repoDir, ['rev-parse', '--verify', crashRef]);
        expect(crashCommitSha).toMatch(/^[0-9a-f]{40}$/);
        expect(gitSync(repoDir, ['show', `${crashRef}:src/crashed-wip.ts`])).toContain('unsaved-t3-wip');

        const headAfterRollback = gitSync(repoDir, ['rev-parse', 'HEAD']);
        expect(headAfterRollback).toBe(headBeforeRollback);
        expect(
          Buffer.compare(Buffer.from(headAfterRollback, 'utf8'), Buffer.from(headBeforeRollback, 'utf8')),
        ).toBe(0);

        // -------------------------------------------------------------------
        // 4. Subcommand 6 (`export --json --curia` + real check-docs.mjs --strict + `selftest`)
        // -------------------------------------------------------------------
        const exportRes = spawnCompiledCli(['export', '--json', '--curia'], repoDir, dshHome);
        expect(exportRes.status, exportRes.stderr).toBe(0);
        expect(exportRes.stderr).toBe('');

        const exported = JSON.parse(exportRes.stdout) as ExportJsonOutput;
        expect(exported.eventChainValid).toBe(true);
        expect(exported.jsonPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
        expect(exported.mdPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
        expect(existsSync(exported.jsonPath)).toBe(true);
        expect(existsSync(exported.mdPath)).toBe(true);

        expect(exported.curiaReportPath).toBeTruthy();
        expect(exported.curiaNotePath).toBeTruthy();
        expect(exported.curiaReportPath!.startsWith(join(repoDir, '.agents', 'research'))).toBe(true);
        expect(exported.curiaNotePath!.startsWith(join(repoDir, '.agents', 'notes', 'implemented'))).toBe(true);
        expect(existsSync(exported.curiaReportPath!)).toBe(true);
        expect(existsSync(exported.curiaNotePath!)).toBe(true);

        const flightJson = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as {
          run: { runId: string; tier: number };
          eventChain: { valid: boolean; count: number };
          ledgerNotes: Array<{ noteId: string }>;
        };
        expect(flightJson.run.runId).toBe(runId);
        expect(flightJson.run.tier).toBe(3);
        expect(flightJson.eventChain.valid).toBe(true);
        expect(flightJson.eventChain.count).toBe(2);
        expect(flightJson.ledgerNotes.some((n) => n.noteId === 'debt-op-1')).toBe(true);
        expect(readFileSync(exported.mdPath, 'utf8')).toContain(runId);
        expect(readFileSync(exported.curiaReportPath!, 'utf8')).toContain('Type: evidence');
        expect(readFileSync(exported.curiaNotePath!, 'utf8')).toContain('Status: implemented');

        // Validate exported in-repo .agents/ Curia report & note with real check-docs.mjs --strict (0 warnings)
        const checkDocsDst = join(repoDir, '.agents', 'tools', 'check-docs.mjs');
        mkdirSync(dirname(checkDocsDst), { recursive: true });
        copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

        const checkDocsRes = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
          cwd: repoDir,
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(15000)),
        });
        expect(
          checkDocsRes.status,
          `check-docs --strict failed:\nstdout:\n${checkDocsRes.stdout}\nstderr:\n${checkDocsRes.stderr}`,
        ).toBe(0);
        expect(checkDocsRes.stderr.trim()).toBe('');
        expect(checkDocsRes.stdout).toMatch(/检查\s+2\s+篇\s*\/\s*告警\s+0\s+条/);

        // Run compiled CLI `selftest`: exits 0, PASS (17/17), temp repo git status --porcelain completely unchanged
        const gitStatusBeforeSelftest = gitSync(repoDir, ['status', '--porcelain']);
        const selftestRes = spawnCompiledCli(['selftest'], repoDir, dshHome);
        expect(selftestRes.status, selftestRes.stderr).toBe(0);
        expect(selftestRes.stderr).toBe('');
        expect(selftestRes.stdout).toContain('PASS (17/17)');
        expect(gitSync(repoDir, ['status', '--porcelain'])).toBe(gitStatusBeforeSelftest);

        // Zero in-repo .dsh state pollution throughout the entire workflow
        expect(existsSync(join(repoDir, '.dsh'))).toBe(false);
      } finally {
        if (existsSync(tempRoot)) {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }
  }, Math.round(harnessBudget(30000)));
});
