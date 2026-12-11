import { execFileSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { capsuleBytes, verifyEventHashChain } from '../packages/core/src/index.js';
import {
  ContextPrewarmerEngine,
  exportFlightReport,
  GitWorkspaceEngine,
  PREWARM_PACK_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  SqliteStateStore,
  type DepIndexEntry,
  type UpsertOracleInput,
  type UpsertRequirementInput,
  type UpsertUnitInput,
} from '../packages/engines/src/index.js';

const PACKAGES = ['shared', 'billing', 'gateway', 'web'] as const;
type PkgName = (typeof PACKAGES)[number];
const FILES_PER_PACKAGE = 250;
const TOTAL_TRACKED_FILES = PACKAGES.length * FILES_PER_PACKAGE;

function writeRel(repoRoot: string, relPath: string, content: string): void {
  const abs = join(repoRoot, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function sha256File(repoRoot: string, relPath: string): string {
  return createHash('sha256').update(readFileSync(join(repoRoot, relPath))).digest('hex');
}

function runGit(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function seedSyntheticMonorepo(repoRoot: string): { readonly headSha: string } {
  runGit(repoRoot, ['init', '-b', 'main']);
  runGit(repoRoot, ['config', 'user.name', 'Berry Scale Eval']);
  runGit(repoRoot, ['config', 'user.email', 'scale@berrycode.local']);
  runGit(repoRoot, ['config', 'gc.auto', '0']);
  runGit(repoRoot, ['config', 'maintenance.auto', 'false']);

  // 5 named files per package + 245 generated modules = 250 files/package = 1,000 tracked files total.
  const namedByPkg: Record<PkgName, readonly [string, string][]> = {
    shared: [
      ['packages/shared/package.json', '{"name":"@mono/shared","version":"1.0.0","type":"module"}\n'],
      [
        'packages/shared/src/money.ts',
        [
          'export interface Money { readonly minorUnits: number; readonly currency: "USD" | "EUR" | "CNY"; }',
          'export function createMoney(minorUnits: number, currency: Money["currency"]): Money { return { minorUnits, currency }; }',
          'export function addMoney(a: Money, b: Money): Money {',
          '  if (a.currency !== b.currency) throw new Error("Currency mismatch");',
          '  return { minorUnits: a.minorUnits + b.minorUnits, currency: a.currency };',
          '}',
          'export function formatCurrency(m: Money): string { return `${m.currency} ${(m.minorUnits / 100).toFixed(2)}`; }',
          'export const DEFAULT_CURRENCY: Money["currency"] = "USD";',
          '',
        ].join('\n'),
      ],
      [
        'packages/shared/src/validators.ts',
        [
          'export function assertPositiveInt(value: number, label: string): number {',
          '  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be > 0`);',
          '  return value;',
          '}',
          'export function normalizeTenantId(raw: string): string { return raw.trim().toLowerCase(); }',
          'export type ValidationResult = { readonly ok: boolean; readonly reason?: string };',
          '',
        ].join('\n'),
      ],
      [
        'packages/shared/src/errors.ts',
        [
          'export class DomainError extends Error {',
          '  readonly code: string;',
          '  constructor(code: string, message: string) { super(message); this.code = code; }',
          '}',
          'export function isDomainError(err: unknown): err is DomainError { return err instanceof DomainError; }',
          '',
        ].join('\n'),
      ],
      [
        'packages/shared/src/index.ts',
        [
          'export const SHARED_PROTOCOL_VERSION = "1.0.0";',
          'export function getSharedCapabilities(): readonly string[] { return ["money", "validators", "errors"]; }',
          '',
        ].join('\n'),
      ],
    ],
    billing: [
      ['packages/billing/package.json', '{"name":"@mono/billing","version":"1.0.0","type":"module"}\n'],
      [
        'packages/billing/src/invoice.ts',
        [
          'import { addMoney, createMoney, formatCurrency, type Money } from "../../shared/src/money.js";',
          'export interface InvoiceLine { readonly sku: string; readonly amount: Money; }',
          'export function sumInvoice(lines: readonly InvoiceLine[]): Money {',
          '  return lines.reduce((acc, item) => addMoney(acc, item.amount), createMoney(0, "USD"));',
          '}',
          'export function renderInvoiceTotal(lines: readonly InvoiceLine[]): string { return formatCurrency(sumInvoice(lines)); }',
          '',
        ].join('\n'),
      ],
      [
        'packages/billing/src/ledger.ts',
        [
          'import { createMoney, type Money } from "../../shared/src/money.js";',
          'export interface LedgerEntry { readonly entryId: string; readonly delta: Money; }',
          'export function computeBalance(entries: readonly LedgerEntry[]): Money {',
          '  return createMoney(entries.reduce((s, e) => s + e.delta.minorUnits, 0), "USD");',
          '}',
          '',
        ].join('\n'),
      ],
      [
        'packages/billing/src/tax.ts',
        [
          'import { createMoney, type Money } from "../../shared/src/money.js";',
          'export function applyVat(amount: Money, bps: number): Money {',
          '  return createMoney(Math.round((amount.minorUnits * bps) / 10_000), amount.currency);',
          '}',
          '',
        ].join('\n'),
      ],
      [
        'packages/billing/tests/billing.test.ts',
        'export const BILLING_LOCKED_TEST_SPEC = "v1";\n',
      ],
    ],
    gateway: [
      ['packages/gateway/package.json', '{"name":"@mono/gateway","version":"1.0.0","type":"module"}\n'],
      [
        'packages/gateway/src/router.ts',
        [
          'import { formatCurrency, createMoney } from "../../shared/src/money.js";',
          'import { renderInvoiceTotal } from "../../billing/src/invoice.js";',
          'export interface RouteQuote { readonly route: string; readonly total: string; }',
          'export function buildCheckoutQuote(minorUnits: number): RouteQuote {',
          '  const total = renderInvoiceTotal([{ sku: "pro", amount: createMoney(minorUnits, "USD") }]);',
          '  return { route: "/v1/checkout", total: total || formatCurrency(createMoney(0, "USD")) };',
          '}',
          '',
        ].join('\n'),
      ],
      [
        'packages/gateway/src/auth.ts',
        [
          'import { normalizeTenantId } from "../../shared/src/validators.js";',
          'export function verifyTenantHeader(raw: string): string { return normalizeTenantId(raw); }',
          '',
        ].join('\n'),
      ],
      [
        'packages/gateway/src/rate-limit.ts',
        [
          'export interface QuotaWindow { readonly limit: number; readonly used: number; }',
          'export function allowRequest(q: QuotaWindow): boolean { return q.used < q.limit; }',
          '',
        ].join('\n'),
      ],
      [
        'packages/gateway/tests/gateway.test.ts',
        'export const GATEWAY_LOCKED_TEST_SPEC = "v1";\n',
      ],
    ],
    web: [
      ['packages/web/package.json', '{"name":"@mono/web","version":"1.0.0","type":"module"}\n'],
      [
        'packages/web/src/app.ts',
        [
          'export interface AppShellState { readonly route: string; readonly ready: boolean; }',
          'export function createAppShell(route: string): AppShellState { return { route, ready: true }; }',
          '',
        ].join('\n'),
      ],
      [
        'packages/web/src/checkout.ts',
        [
          'export function formatStepBadge(step: number): string { return `Step ${step}/5`; }',
          '',
        ].join('\n'),
      ],
      [
        'packages/web/src/dashboard.ts',
        [
          'export function summarizeWidgets(count: number): string { return `${count} active widgets`; }',
          '',
        ].join('\n'),
      ],
      [
        'packages/web/tests/web.test.ts',
        'export const WEB_LOCKED_TEST_SPEC = "v1";\n',
      ],
    ],
  };

  for (const pkg of PACKAGES) {
    const named = namedByPkg[pkg];
    for (const [rel, content] of named) {
      writeRel(repoRoot, rel, content);
    }
    const generatedCount = FILES_PER_PACKAGE - named.length;
    for (let idx = 1; idx <= generatedCount; idx += 1) {
      const padded = String(idx).padStart(3, '0');
      const rel = `packages/${pkg}/src/mod-${padded}.ts`;
      const fnName = `compute${pkg[0]!.toUpperCase()}${pkg.slice(1)}Mod${padded}`;
      const content =
        pkg === 'shared'
          ? [
              `export interface SharedContract${padded} { readonly id: string; readonly weight: number; }`,
              `export function ${fnName}(input: number): number { return input + ${idx}; }`,
              `export const SHARED_MOD_${padded}_TAG = "${pkg}-${padded}";`,
              '',
            ].join('\n')
          : [
              `export const ${pkg.toUpperCase()}_MOD_${padded}_ID = "${pkg}-${padded}";`,
              `export function ${fnName}(seed: number): number { return seed * 2 + ${idx}; }`,
              '',
            ].join('\n');
      writeRel(repoRoot, rel, content);
    }
  }

  runGit(repoRoot, ['add', '-A']);
  runGit(repoRoot, ['commit', '-m', 'chore: seed 1000-file 4-package synthetic monorepo']);
  const headSha = runGit(repoRoot, ['rev-parse', 'HEAD']);
  return { headSha };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

describe('Monorepo Scale & 50-Task UltraCode Endurance', () => {
  it(
    'verifies O(dirty) reconciliation latency on a 1,000-file monorepo and drives a 50-task / 5-slice T3 UltraCode run end-to-end',
    async () => {
      const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-monorepo-scale-')));
      const repoRoot = join(tempRoot, 'repo');
      const dshHome = join(tempRoot, 'dsh-home');
      const exportDir = join(tempRoot, 'flight-export');
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(dshHome, { recursive: true });

      let store: SqliteStateStore | null = null;

      try {
        // 0) Build realistic 1,000-file, 4-package monorepo (250 tracked files each)
        const { headSha } = seedSyntheticMonorepo(repoRoot);
        const trackedFiles = runGit(repoRoot, ['ls-files']).split('\n').filter(Boolean);
        expect(trackedFiles.length).toBe(TOTAL_TRACKED_FILES);
        for (const pkg of PACKAGES) {
          const pkgFiles = trackedFiles.filter((p) => p.startsWith(`packages/${pkg}/`));
          expect(pkgFiles.length).toBe(FILES_PER_PACKAGE);
        }

        // =========================================================================
        // 1) O(dirty) Reconciliation Latency on 1,000-file Monorepo (10 iterations)
        // =========================================================================
        const gitEngine = new GitWorkspaceEngine({ dshHome });
        const lockedPaths = [
          'packages/billing/tests/billing.test.ts',
          'packages/gateway/tests/gateway.test.ts',
          'packages/web/tests/web.test.ts',
        ];
        const dirtyFileA = 'packages/billing/src/invoice.ts';
        const dirtyFileB = 'packages/gateway/src/router.ts';
        const expectedChanged = [dirtyFileA, dirtyFileB].sort();
        const reconcileLatenciesMs: number[] = [];

        for (let iter = 0; iter < 10; iter += 1) {
          const t0 = performance.now();
          const snapshot = await gitEngine.capturePreDispatchSnapshot(repoRoot, lockedPaths);

          writeRel(
            repoRoot,
            dirtyFileA,
            [
              'import { addMoney, createMoney, formatCurrency, type Money } from "../../shared/src/money.js";',
              `export const INVOICE_REV = ${iter + 1};`,
              'export interface InvoiceLine { readonly sku: string; readonly amount: Money; }',
              'export function sumInvoice(lines: readonly InvoiceLine[]): Money {',
              '  return lines.reduce((acc, item) => addMoney(acc, item.amount), createMoney(0, "USD"));',
              '}',
              'export function renderInvoiceTotal(lines: readonly InvoiceLine[]): string { return formatCurrency(sumInvoice(lines)); }',
              '',
            ].join('\n'),
          );
          writeRel(
            repoRoot,
            dirtyFileB,
            [
              'import { formatCurrency, createMoney } from "../../shared/src/money.js";',
              'import { renderInvoiceTotal } from "../../billing/src/invoice.js";',
              `export const ROUTER_REV = ${iter + 1};`,
              'export interface RouteQuote { readonly route: string; readonly total: string; }',
              'export function buildCheckoutQuote(minorUnits: number): RouteQuote {',
              '  const total = renderInvoiceTotal([{ sku: "pro", amount: createMoney(minorUnits, "USD") }]);',
              '  return { route: "/v1/checkout", total: total || formatCurrency(createMoney(0, "USD")) };',
              '}',
              '',
            ].join('\n'),
          );

          const reconcile = await gitEngine.reconcilePostDispatch({
            repoRoot,
            snapshot,
            forbiddenGlobs: ['packages/web/**'],
            allowedWriteGlobs: ['packages/billing/src/**', 'packages/gateway/src/**'],
            lockedPaths,
          });
          const elapsedMs = performance.now() - t0;
          reconcileLatenciesMs.push(elapsedMs);

          expect(reconcile.ok, reconcile.detail).toBe(true);
          expect(reconcile.controlPlaneTampered).toBe(false);
          expect(reconcile.rolledBackPaths).toEqual([]);
          expect(reconcile.changedPaths).toEqual(expectedChanged);
        }

        const medianReconcileMs = median(reconcileLatenciesMs);
        expect(medianReconcileMs).toBeLessThan(evalPerfBudget(500));

        // Restore working tree before Phase 2
        runGit(repoRoot, ['checkout', '--', dirtyFileA, dirtyFileB]);

        // =========================================================================
        // 2) 50-Task / 5-Slice UltraCode Scale Endurance
        // =========================================================================
        store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
        const runId = 'run-monorepo-scale-50';
        store.createRun({
          runId,
          workspaceRoot: repoRoot,
          ownerSessionId: 'sess-scale-50',
          ownerPid: process.pid,
          leaseMs: 30 * 60_000,
          tier: 3,
          state: 'SCOPING',
          originalObjective: 'Deliver 50-task 5-slice UltraCode monorepo release across shared, billing, gateway, and web',
          baseCommitSha: headSha,
          maxBudgetUsd: 100,
          maxHours: 12,
        });

        store.updateRunFields(runId, { ultracodeClarified: true, state: 'EXECUTING' });
        store.runInShortTx((tx) => {
          tx.bumpWorkspaceEpoch(runId);
          tx.appendEvent(runId, 'transition', JSON.stringify({ event: 'run_started', tier: 3, trackedFiles: TOTAL_TRACKED_FILES }));
          tx.appendEvent(runId, 'ruling', JSON.stringify({ event: 'clarification_recorded', clarified: true }));
          tx.appendEvent(runId, 'checkpoint', JSON.stringify({ event: 'plan_locked', slices: 5, tasks: 50, requirements: 50 }));
        });

        // 50 requirements (REQ-1..REQ-50)
        const requirements: UpsertRequirementInput[] = Array.from({ length: 50 }, (_, idx) => {
          const n = idx + 1;
          const pkg = PACKAGES[Math.min(Math.floor(idx / 10), 3)]!;
          return {
            reqId: `REQ-${n}`,
            kind: 'REQ',
            status: 'active',
            statement: `Deliver monorepo capability ${n} for packages/${pkg}`,
            revisionIntroduced: 1,
          };
        });
        store.upsertRequirements(runId, requirements);

        // Map each of the 50 tasks to a real target file across the 4 packages
        const wave0SharedTargets = [
          'packages/shared/src/money.ts',
          'packages/shared/src/validators.ts',
          'packages/shared/src/errors.ts',
          'packages/shared/src/index.ts',
          'packages/shared/src/mod-001.ts',
          'packages/shared/src/mod-002.ts',
          'packages/shared/src/mod-003.ts',
          'packages/shared/src/mod-004.ts',
          'packages/shared/src/mod-005.ts',
          'packages/shared/src/mod-006.ts',
        ] as const;

        const targetPathForTask = (taskNum: number): string => {
          if (taskNum <= 10) return wave0SharedTargets[taskNum - 1]!;
          if (taskNum <= 20) {
            const k = taskNum - 10;
            if (k === 1) return 'packages/billing/src/invoice.ts';
            if (k === 2) return 'packages/billing/src/ledger.ts';
            if (k === 3) return 'packages/billing/src/tax.ts';
            return `packages/billing/src/mod-${String(k - 3).padStart(3, '0')}.ts`;
          }
          if (taskNum <= 30) {
            const k = taskNum - 20;
            if (k === 1) return 'packages/gateway/src/router.ts';
            if (k === 2) return 'packages/gateway/src/auth.ts';
            if (k === 3) return 'packages/gateway/src/rate-limit.ts';
            return `packages/gateway/src/mod-${String(k - 3).padStart(3, '0')}.ts`;
          }
          if (taskNum <= 40) {
            const k = taskNum - 30;
            if (k === 1) return 'packages/web/src/app.ts';
            if (k === 2) return 'packages/web/src/checkout.ts';
            if (k === 3) return 'packages/web/src/dashboard.ts';
            return `packages/web/src/mod-${String(k - 3).padStart(3, '0')}.ts`;
          }
          const k = taskNum - 40;
          const pkg = PACKAGES[(k - 1) % PACKAGES.length]!;
          return `packages/${pkg}/src/mod-${String(50 + k).padStart(3, '0')}.ts`;
        };

        // 5 Slices (S-1..S-5) + 50 atomic tasks (u-1..u-50)
        const slices: UpsertUnitInput[] = Array.from({ length: 5 }, (_, sIdx) => {
          const sNum = sIdx + 1;
          const reqIds = Array.from({ length: 10 }, (_, j) => `REQ-${sIdx * 10 + j + 1}`);
          return {
            unitId: `S-${sNum}`,
            parentId: null,
            kind: 'slice',
            seq: sNum,
            wave: sIdx,
            isSketch: false,
            title: `Slice ${sNum}: Monorepo Wave ${sIdx}`,
            reqIds,
            dependsOn: sNum === 1 ? [] : [`S-${sNum - 1}`],
            allowedWriteGlobs: [],
            retryRung: 0,
            status: 'pending',
            commitSha: null,
          };
        });

        const tasks: UpsertUnitInput[] = Array.from({ length: 50 }, (_, idx) => {
          const n = idx + 1;
          const sliceIdx = Math.floor(idx / 10);
          const sliceId = `S-${sliceIdx + 1}`;
          const targetPath = targetPathForTask(n);
          return {
            unitId: `u-${n}`,
            parentId: sliceId,
            kind: 'task',
            seq: n,
            wave: sliceIdx,
            isSketch: false,
            title: `Implement task u-${n} (${targetPath})`,
            reqIds: [`REQ-${n}`],
            dependsOn: idx % 10 === 0 ? [] : [`u-${n - 1}`],
            allowedWriteGlobs: [targetPath],
            retryRung: 0,
            status: 'pending',
            commitSha: null,
          };
        });

        store.upsertUnits(runId, [...slices, ...tasks]);

        // Real oracles across the 4 packages covering all REQ-1..REQ-50
        const oracles: UpsertOracleInput[] = [
          {
            oracleId: 'orc-shared',
            reqIds: Array.from({ length: 10 }, (_, i) => `REQ-${i + 1}`),
            kind: 'unit',
            argv: ['vitest', 'run', 'packages/shared'],
            proofStatus: 'proven',
            dirtyEpoch: 1,
            provenEpoch: 1,
            lastExitCode: 0,
          },
          {
            oracleId: 'orc-billing-invoice',
            reqIds: Array.from({ length: 5 }, (_, i) => `REQ-${i + 11}`),
            kind: 'unit',
            argv: ['vitest', 'run', 'packages/billing/tests/billing.test.ts'],
            lockedTestPaths: ['packages/billing/tests/billing.test.ts'],
            proofStatus: 'proven',
            dirtyEpoch: 1,
            provenEpoch: 1,
            lastExitCode: 0,
          },
          {
            oracleId: 'orc-billing-ledger',
            reqIds: [...Array.from({ length: 5 }, (_, i) => `REQ-${i + 16}`), ...Array.from({ length: 5 }, (_, i) => `REQ-${i + 41}`)],
            kind: 'integration',
            argv: ['vitest', 'run', 'packages/billing/tests/billing.test.ts'],
            lockedTestPaths: ['packages/billing/tests/billing.test.ts'],
            proofStatus: 'proven',
            dirtyEpoch: 1,
            provenEpoch: 1,
            lastExitCode: 0,
          },
          {
            oracleId: 'orc-gateway-router',
            reqIds: [...Array.from({ length: 5 }, (_, i) => `REQ-${i + 21}`), ...Array.from({ length: 5 }, (_, i) => `REQ-${i + 46}`)],
            kind: 'integration',
            argv: ['vitest', 'run', 'packages/gateway/tests/gateway.test.ts'],
            lockedTestPaths: ['packages/gateway/tests/gateway.test.ts'],
            proofStatus: 'proven',
            dirtyEpoch: 1,
            provenEpoch: 1,
            lastExitCode: 0,
          },
          {
            oracleId: 'orc-gateway-auth',
            reqIds: Array.from({ length: 5 }, (_, i) => `REQ-${i + 26}`),
            kind: 'unit',
            argv: ['vitest', 'run', 'packages/gateway/tests/gateway.test.ts'],
            lockedTestPaths: ['packages/gateway/tests/gateway.test.ts'],
            proofStatus: 'proven',
            dirtyEpoch: 1,
            provenEpoch: 1,
            lastExitCode: 0,
          },
          {
            oracleId: 'orc-web-app',
            reqIds: Array.from({ length: 10 }, (_, i) => `REQ-${i + 31}`),
            kind: 'unit',
            argv: ['vitest', 'run', 'packages/web/tests/web.test.ts'],
            lockedTestPaths: ['packages/web/tests/web.test.ts'],
            proofStatus: 'proven',
            dirtyEpoch: 1,
            provenEpoch: 1,
            lastExitCode: 0,
          },
        ];
        store.upsertOracles(runId, oracles);

        // Populate real dep_index entries across all 4 packages using real file SHA-256 hashes
        const toDepEntries = (paths: readonly string[]): readonly DepIndexEntry[] =>
          paths.map((repoPath) => ({ repoPath, fileSha256: sha256File(repoRoot, repoPath) }));

        const modRange = (pkg: PkgName, from: number, to: number): string[] =>
          Array.from({ length: to - from + 1 }, (_, i) => `packages/${pkg}/src/mod-${String(from + i).padStart(3, '0')}.ts`);

        store.replaceOracleDepIndex(
          runId,
          'orc-shared',
          toDepEntries([
            'packages/shared/src/money.ts',
            'packages/shared/src/validators.ts',
            'packages/shared/src/errors.ts',
            'packages/shared/src/index.ts',
            ...modRange('shared', 1, 20),
          ]),
        );
        store.replaceOracleDepIndex(
          runId,
          'orc-billing-invoice',
          toDepEntries([
            'packages/shared/src/money.ts',
            'packages/shared/src/errors.ts',
            'packages/billing/src/invoice.ts',
            'packages/billing/src/tax.ts',
            ...modRange('billing', 1, 20),
          ]),
        );
        store.replaceOracleDepIndex(
          runId,
          'orc-billing-ledger',
          toDepEntries([
            'packages/shared/src/money.ts',
            'packages/billing/src/ledger.ts',
            ...modRange('billing', 21, 40),
          ]),
        );
        store.replaceOracleDepIndex(
          runId,
          'orc-gateway-router',
          toDepEntries([
            'packages/shared/src/money.ts',
            'packages/billing/src/invoice.ts',
            'packages/gateway/src/router.ts',
            ...modRange('gateway', 1, 20),
          ]),
        );
        store.replaceOracleDepIndex(
          runId,
          'orc-gateway-auth',
          toDepEntries([
            'packages/shared/src/money.ts',
            'packages/shared/src/validators.ts',
            'packages/gateway/src/auth.ts',
            'packages/gateway/src/rate-limit.ts',
            ...modRange('gateway', 21, 40),
          ]),
        );
        // Web oracle does NOT depend on packages/shared/src/money.ts
        store.replaceOracleDepIndex(
          runId,
          'orc-web-app',
          toDepEntries([
            'packages/web/src/app.ts',
            'packages/web/src/checkout.ts',
            'packages/web/src/dashboard.ts',
            ...modRange('web', 1, 20),
          ]),
        );

        // Seed decision ledger notes to exercise FTS5 recall inside ContextPrewarmerEngine
        store.upsertLedgerNote(repoRoot, {
          noteId: 'dec-money-minor-units',
          kind: 'decision',
          scopePath: 'packages/shared/src/money.ts',
          title: 'Use integer minor units for all currency math',
          summary: 'Billing invoice and gateway router must consume shared Money minorUnits without floating-point drift.',
          status: 'active',
        });
        store.upsertLedgerNote(repoRoot, {
          noteId: 'dec-gateway-isolation',
          kind: 'decision',
          scopePath: 'packages/gateway/src/router.ts',
          title: 'Gateway quotes delegate invoice totals to billing',
          summary: 'Gateway router delegates invoice summation to billing and formats currency via shared money helpers.',
          status: 'active',
        });

        const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });

        // Drive all 50 units through SQLite transactions + ContextPrewarmerEngine
        let totalRecordedWave0Exports = 0;
        for (let idx = 0; idx < tasks.length; idx += 1) {
          const task = tasks[idx]!;
          const targetPath = task.allowedWriteGlobs[0]!;

          // Claim unit
          store.updateRunFields(runId, { activeUnitId: task.unitId });
          store.upsertUnits(runId, [{ ...task, status: 'in_progress' }]);
          store.runInShortTx((tx) => {
            tx.appendEvent(runId, 'transition', JSON.stringify({ event: 'unit_claimed', unitId: task.unitId, wave: task.wave, targetPath }), task.unitId);
          });

          // Build prewarmed subagent context pack & enforce hard byte/latency budgets
          const tPack0 = performance.now();
          const pack = await prewarmer.buildSubagentPack({
            repoRoot,
            runId,
            unitId: task.unitId,
            targetPaths: [targetPath],
          });
          const packMs = performance.now() - tPack0;

          expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
          expect(capsuleBytes(JSON.stringify(pack))).toBeLessThanOrEqual(2_200);
          expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
          expect(packMs).toBeLessThan(evalPerfBudget(2000));

          // Wave 0 shared exports feed Living Reuse Catalog
          if (task.wave === 0) {
            const recorded = prewarmer.recordGreenExports(repoRoot, [targetPath]);
            expect(recorded.length).toBeGreaterThan(0);
            totalRecordedWave0Exports += recorded.length;
          }

          const reuseCatalog = prewarmer.compileSliceReuseCatalog(runId);
          expect(capsuleBytes(reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
          if (idx === 0) {
            expect(reuseCatalog).toContain('packages/shared/src/money.ts');
          }
          if (task.wave > 0) {
            expect(reuseCatalog.length).toBeGreaterThan(0);
            expect(reuseCatalog).toContain('packages/shared/src/');
          }

          // Mark task done in SQLite + append completion event
          store.upsertUnits(runId, [{ ...task, status: 'done', commitSha: headSha }]);
          store.runInShortTx((tx) => {
            tx.appendEvent(runId, 'verification', JSON.stringify({ event: 'unit_completed', unitId: task.unitId, packBytes: pack.totalBytes }), task.unitId);
          });

          // Close slice every 10 tasks (S-1..S-5)
          if ((idx + 1) % 10 === 0) {
            const sliceIdx = Math.floor(idx / 10);
            const slice = slices[sliceIdx]!;
            store.upsertUnits(runId, [{ ...slice, status: 'done', commitSha: headSha }]);
            store.runInShortTx((tx) => {
              tx.appendEvent(runId, 'assessment', JSON.stringify({ event: 'slice_completed', sliceId: slice.unitId, wave: slice.wave }), slice.unitId);
            });
          }

          // RAM integrity sentinel MUST remain green across all 50 units
          expect(store.assertIntegritySentinel()).toEqual({ ok: true });
        }

        expect(totalRecordedWave0Exports).toBeGreaterThanOrEqual(25);
        expect(capsuleBytes(prewarmer.compileSliceReuseCatalog(runId))).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);

        // =========================================================================
        // 3) Mutate packages/shared/src/money.ts -> O(k) Ripple Invalidation < 500ms
        // =========================================================================
        const moneyPath = 'packages/shared/src/money.ts';
        const originalMoney = readFileSync(join(repoRoot, moneyPath), 'utf8');
        writeRel(
          repoRoot,
          moneyPath,
          `${originalMoney}\nexport function multiplyMoney(m: Money, factor: number): Money { return { minorUnits: Math.round(m.minorUnits * factor), currency: m.currency }; }\n`,
        );

        const tRipple0 = performance.now();
        const invalidatedOracles = store.invalidateOraclesByPaths(runId, [moneyPath]);
        const rippleMs = performance.now() - tRipple0;

        expect(rippleMs).toBeLessThan(evalPerfBudget(500));
        expect(invalidatedOracles).toEqual([
          'orc-billing-invoice',
          'orc-billing-ledger',
          'orc-gateway-auth',
          'orc-gateway-router',
          'orc-shared',
        ]);
        expect(invalidatedOracles).not.toContain('orc-web-app');

        const oraclesAfterRipple = store.runInShortTx((tx) => {
          tx.appendEvent(
            runId,
            'verification',
            JSON.stringify({ event: 'ripple_invalidation', changedPaths: [moneyPath], invalidatedOracles, rippleMs }),
          );
          return tx.listOracles(runId);
        });

        const byId = new Map(oraclesAfterRipple.map((o) => [o.oracleId, o]));
        for (const id of ['orc-billing-invoice', 'orc-billing-ledger', 'orc-gateway-auth', 'orc-gateway-router', 'orc-shared']) {
          const orc = byId.get(id)!;
          expect(orc.proofStatus).toBe('stale_by_ripple');
          expect(orc.dirtyEpoch).toBeGreaterThan(orc.provenEpoch ?? 0);
        }
        expect(byId.get('orc-web-app')?.proofStatus).toBe('proven');
        expect(store.assertIntegritySentinel()).toEqual({ ok: true });

        // =========================================================================
        // 4) Event Hash Chain (>= 100 events) + Flight Report Export (< 1000ms)
        // =========================================================================
        store.updateRunFields(runId, {
          activeUnitId: null,
          unitsDoneSinceAssess: 50,
          spentUsd: 4.25,
          spentTokens: 185_000,
        });

        const events = store.listEvents(runId);
        expect(events.length).toBeGreaterThanOrEqual(100);
        const chainCheck = verifyEventHashChain(events);
        expect(chainCheck.ok).toBe(true);

        const tExport0 = performance.now();
        const flight = exportFlightReport({ store, runId, exportDir });
        const exportWallMs = performance.now() - tExport0;

        expect(flight.eventChainValid).toBe(true);
        expect(flight.durationMs).toBeLessThan(evalPerfBudget(150));
        expect(exportWallMs).toBeLessThan(evalPerfBudget(1000));
        expect(existsSync(flight.mdPath)).toBe(true);
        expect(existsSync(flight.jsonPath)).toBe(true);

        const exportedJson = JSON.parse(readFileSync(flight.jsonPath, 'utf8')) as {
          readonly eventChain: { readonly valid: boolean; readonly count: number };
          readonly requirementMatrix: readonly unknown[];
          readonly units: readonly unknown[];
        };
        expect(exportedJson.eventChain.valid).toBe(true);
        expect(exportedJson.eventChain.count).toBe(events.length);
        expect(exportedJson.requirementMatrix.length).toBe(50);
        expect(exportedJson.units.length).toBe(55);
      } finally {
        try {
          store?.close();
        } catch {
          /* ignore */
        }
        if (existsSync(tempRoot)) {
          rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
  }, Math.round(harnessBudget(30000)));
});
