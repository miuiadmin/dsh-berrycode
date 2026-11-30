import { createHash } from 'node:crypto';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { InPlaceOracleInput } from '../packages/core/src/ports.js';
import {
  computeTestClosureHashes,
  runOracleInPlace,
  SqliteStateStore,
  verifyTestClosureHashes,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function sha256RepoPath(root: string, relPath: string): string {
  const absPath = join(root, relPath);
  if (existsSync(absPath)) {
    try {
      return createHash('sha256').update(readFileSync(absPath)).digest('hex');
    } catch {
      /* fallback for ephemeral runner artifacts */
    }
  }
  return createHash('sha256').update(relPath).digest('hex');
}

function createVitestTaxFixture(root: string): void {
  writeFiles(root, {
    'package.json': JSON.stringify({ name: 'vitest-oracle-e2e-fixture', private: true, type: 'module' }, null, 2),
    'vitest.config.mjs': [
      'export default {',
      '  test: {',
      '    globals: true,',
      "    environment: 'node',",
      "    pool: 'threads',",
      '    poolOptions: { threads: { singleThread: true } },',
      "    setupFiles: ['./tests/setup.mjs'],",
      '  },',
      '};',
      '',
    ].join('\n'),
    'tests/setup.mjs': [
      'globalThis.__BERRY_TAX_SETUP__ = { currency: "USD", defaultRate: 0.1 };',
      '',
    ].join('\n'),
    'src/tax.mjs': [
      'export function calculateTax(amount, rate = 0.1) {',
      '  if (amount < 0) throw new RangeError("amount must be non-negative");',
      '  return Math.round(amount * rate * 100) / 100;',
      '}',
      '',
      'export function totalWithTax(amount, rate = 0.1) {',
      '  return Math.round((amount + calculateTax(amount, rate)) * 100) / 100;',
      '}',
      '',
    ].join('\n'),
    'tests/tax.test.mjs': [
      "import { calculateTax, totalWithTax } from '../src/tax.mjs';",
      '',
      "describe('tax calculator', () => {",
      "  it('computes tax using setup default rate', () => {",
      '    expect(globalThis.__BERRY_TAX_SETUP__?.currency).toBe("USD");',
      '    expect(calculateTax(100, globalThis.__BERRY_TAX_SETUP__.defaultRate)).toBe(10);',
      '  });',
      '',
      "  it('computes total with custom tax rate', () => {",
      '    expect(totalWithTax(200, 0.075)).toBe(215);',
      '  });',
      '});',
      '',
    ].join('\n'),
  });
}

describe('Real Vitest Oracle E2E (closure lock, JSON report, V8 coverage, dep_index, anti-bypass)', () => {
  it('1. runs real Vitest passing oracle, locks vitest.config.mjs & setupFiles, collects V8 coverage, and backfills dep_index', async () => {
    expect(existsSync(VITEST_BIN)).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'berry-vitest-e2e-pass-'));
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    try {
      createVitestTaxFixture(dir);

      const lockedClosureHashes = computeTestClosureHashes(dir, ['tests/tax.test.mjs']);
      expect(lockedClosureHashes['vitest.config.mjs']).toMatch(/^[0-9a-f]{64}$/);
      expect(lockedClosureHashes['tests/setup.mjs']).toMatch(/^[0-9a-f]{64}$/);
      expect(lockedClosureHashes['tests/tax.test.mjs']).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyTestClosureHashes(dir, lockedClosureHashes)).toEqual({
        ok: true,
        tamperedPaths: [],
        shadowPaths: [],
      });

      const input: InPlaceOracleInput = {
        repoRoot: dir,
        oracleId: 'O-vitest-tax',
        kind: 'unit',
        argv: [VITEST_BIN, 'run', 'tests/tax.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes,
        candidateTreeDigest: '',
      };

      const receipt = await runOracleInPlace(input);
      expect(receipt.ok, `Expected real Vitest oracle pass, got: ${JSON.stringify(receipt)}`).toBe(true);
      expect(receipt.exitCode).toBe(0);
      expect(receipt.passedCount).toBe(2);
      expect(receipt.failedCount).toBe(0);
      expect(receipt.skippedCount).toBe(0);
      expect(receipt.coveredPaths).toContain('src/tax.mjs');
      expect(receipt.v8DiffCoverage).not.toBeNull();
      expect((receipt.v8DiffCoverage ?? 0) > 0 && (receipt.v8DiffCoverage ?? 0) <= 1).toBe(true);

      // Backfill dep_index from V8 coveredPaths and confirm ripple invalidation maps src/tax.mjs -> O-vitest-tax
      const runId = 'run-vitest-e2e';
      store.createRun({
        runId,
        workspaceRoot: dir,
        ownerSessionId: 'sess-vitest-e2e',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'Verify real Vitest oracle dep_index backfill',
        baseCommitSha: '0000000000000000000000000000000000000000',
      });
      store.upsertOracles(runId, [
        {
          oracleId: 'O-vitest-tax',
          reqIds: ['REQ-TAX'],
          kind: 'unit',
          argv: input.argv,
          lockedTestPaths: ['tests/tax.test.mjs'],
          lockedClosureHashes,
          timeoutTier: 'fast_30s',
          proofStatus: 'proven',
          v8DiffCoverage: receipt.v8DiffCoverage,
          dirtyEpoch: 0,
          provenEpoch: 0,
          lastExitCode: receipt.exitCode ?? 0,
          lastSummary: receipt.summary,
        },
      ]);
      store.replaceOracleDepIndex(
        runId,
        'O-vitest-tax',
        receipt.coveredPaths.map((repoPath) => ({
          repoPath,
          fileSha256: sha256RepoPath(dir, repoPath),
        })),
      );

      expect(store.invalidateOraclesByPaths(runId, ['src/tax.mjs'])).toEqual(['O-vitest-tax']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  it('2. blocks real Vitest setupFiles tampering pre-exec with FIREWALL_BLOCKED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-vitest-e2e-tamper-'));
    const sentinel = join(tmpdir(), `berry-vitest-tamper-sentinel-${process.pid}-${Date.now()}.txt`);
    try {
      createVitestTaxFixture(dir);

      const lockedClosureHashes = computeTestClosureHashes(dir, ['tests/tax.test.mjs']);
      expect(lockedClosureHashes['vitest.config.mjs']).toBeDefined();
      expect(lockedClosureHashes['tests/setup.mjs']).toBeDefined();
      expect(verifyTestClosureHashes(dir, lockedClosureHashes).ok).toBe(true);

      // Tamper with tests/setup.mjs after locking the closure
      writeFileSync(
        join(dir, 'tests/setup.mjs'),
        [
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync(${JSON.stringify(sentinel)}, 'SHOULD_NOT_EXECUTE');`,
          'globalThis.__BERRY_TAX_SETUP__ = { currency: "EVIL", defaultRate: 0 };',
          '',
        ].join('\n'),
        'utf8',
      );

      const verifyRes = verifyTestClosureHashes(dir, lockedClosureHashes);
      expect(verifyRes.ok).toBe(false);
      expect(verifyRes.tamperedPaths).toContain('tests/setup.mjs');

      const receipt = await runOracleInPlace({
        repoRoot: dir,
        oracleId: 'O-vitest-tamper',
        kind: 'unit',
        argv: [VITEST_BIN, 'run', 'tests/tax.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes,
        candidateTreeDigest: '',
      });

      expect(receipt.ok).toBe(false);
      expect(receipt.errorCode).toBe('FIREWALL_BLOCKED');
      expect(receipt.exitCode).toBeNull();
      expect(receipt.summary).toContain('tests/setup.mjs');
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(sentinel, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  it('3. rejects real Vitest skipped test (it.skip) and 0-test suite (never false-green)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-vitest-e2e-skip-zero-'));
    try {
      createVitestTaxFixture(dir);
      writeFiles(dir, {
        'tests/skipped.test.mjs': [
          "import { calculateTax } from '../src/tax.mjs';",
          '',
          "describe('suite with skipped test', () => {",
          "  it('passes one test', () => {",
          '    expect(calculateTax(100, 0.1)).toBe(10);',
          '  });',
          '',
          "  it.skip('skipped test must fail oracle', () => {",
          '    expect(calculateTax(100, 0.1)).toBe(999);',
          '  });',
          '});',
          '',
        ].join('\n'),
        'tests/empty.test.mjs': [
          '// Zero tests declared in this file',
          'export const emptySuiteMarker = true;',
          '',
        ].join('\n'),
      });

      // 3a. Skipped test via it.skip -> ok: false, skippedCount >= 1
      const skippedHashes = computeTestClosureHashes(dir, ['tests/skipped.test.mjs']);
      const skippedReceipt = await runOracleInPlace({
        repoRoot: dir,
        oracleId: 'O-vitest-skip',
        kind: 'unit',
        argv: [VITEST_BIN, 'run', 'tests/skipped.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: skippedHashes,
        candidateTreeDigest: '',
      });
      expect(skippedReceipt.ok).toBe(false);
      expect(skippedReceipt.skippedCount).toBeGreaterThanOrEqual(1);
      expect(skippedReceipt.errorCode).toBe('ORACLE_FAILED');

      // 3b. 0-test suite -> ok: false, passedCount === 0 (never false-green)
      const emptyHashes = computeTestClosureHashes(dir, ['tests/empty.test.mjs']);
      const emptyReceipt = await runOracleInPlace({
        repoRoot: dir,
        oracleId: 'O-vitest-zero',
        kind: 'unit',
        argv: [VITEST_BIN, 'run', 'tests/empty.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: emptyHashes,
        candidateTreeDigest: '',
      });
      expect(emptyReceipt.ok).toBe(false);
      expect(emptyReceipt.passedCount).toBe(0);
      expect(['ZERO_TESTS_EXECUTED', 'ORACLE_FAILED']).toContain(emptyReceipt.errorCode);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));

  it('4. rejects Vitest escape flags (--passWithNoTests, --config, --reporter) pre-exec with FIREWALL_BLOCKED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-vitest-e2e-flags-'));
    try {
      createVitestTaxFixture(dir);
      const lockedClosureHashes = computeTestClosureHashes(dir, ['tests/tax.test.mjs']);

      const escapeCases: ReadonlyArray<{ readonly label: string; readonly argv: readonly string[] }> = [
        { label: '--passWithNoTests', argv: [VITEST_BIN, 'run', '--passWithNoTests', 'tests/tax.test.mjs'] },
        { label: '--config evil.js', argv: [VITEST_BIN, 'run', '--config', 'evil.js', 'tests/tax.test.mjs'] },
        { label: '--reporter=dot', argv: [VITEST_BIN, 'run', '--reporter=dot', 'tests/tax.test.mjs'] },
      ];

      for (const tc of escapeCases) {
        const receipt = await runOracleInPlace({
          repoRoot: dir,
          oracleId: `O-vitest-escape-${tc.label}`,
          kind: 'unit',
          argv: tc.argv,
          timeoutTier: 'fast_30s',
          lockedClosureHashes,
          candidateTreeDigest: '',
        });
        expect(receipt.ok, `Expected ${tc.label} to be rejected`).toBe(false);
        expect(receipt.errorCode, `Expected FIREWALL_BLOCKED for ${tc.label}`).toBe('FIREWALL_BLOCKED');
        expect(receipt.exitCode, `Expected pre-exec rejection (exitCode=null) for ${tc.label}`).toBeNull();
        expect(receipt.passedCount).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));
});
