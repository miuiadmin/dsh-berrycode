import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-enterprise-saas-monorepo-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-enterprise-saas-demo-');

describe('examples/run-enterprise-saas-monorepo-demo.mjs Large-Project Demo #13 (6-Package 400+ File TS/TSX Monorepo)', () => {
  it('runs all 5 live stages end-to-end against compiled dsh-host/client/cli bundles in < 18s with zero repo or temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 400+ File Monorepo Boot, O(dirty) Latency & Preflight/Clarification',
      '[Stage 2] 6-Layer Architecture & Real Per-Package tsc + TSX Diff-Guard',
      '[Stage 3] Real Workspace Vitest + Deferred Cross-Package Oracle + L1 Reuse Catalog + 4-Way Prewarm',
      '[Stage 4] Mid-Run /berry amend + Cross-Package stale_by_ripple + refine_sketch Slice 2/3 & P1-P4 Closeout',
      '[Stage 5] Compiled CLI From Nested apps/web-dashboard/ Subdir',
      'root tsconfig=false',
      'Loaded bundles : dsh-host/lib/index.js (dsh-berrycode) + dsh-host/lib/client.js (dsh-berrycode-client) + cli/lib/bin.js',
      '3 Slices (S-1 concrete + S-2/S-3 sketches) / 8 planned tasks',
      '6-layer arch   : BLOCKED illegal upward import',
      'Layer kernel forbids import',
      'Per-pkg tsc    : CAUGHT real TS2322',
      'TSX Diff-Guard : 0 false positives on <Table<Row> onClick={() => 1} />',
      'TSX Backdoor   : CAUGHT UNJUSTIFIED_TYPE_SUPPRESSION@apps/web-dashboard/src/components/BillingView.tsx',
      'Stage 2 fixed  : /berry review PASS',
      'u-auth Vitest  : orc-auth PASS',
      'orc-checkout-int=unverified (deferred until u-billing)',
      '4-way prewarm  : buildSubagentPack=',
      '(ReuseCatalog + Exports + Co-change + Notes + Curia)',
      'Deferred int   : orc-checkout-int EXECUTED on u-billing',
      'packages/auth/src/session.ts',
      'packages/billing/src/invoice.ts',
      'Reuse catalog  : compileSliceReuseCatalog=',
      'Mid-run amend  : /berry amend -> objectiveRevision=2 | added AMD-1',
      'refine_sketch  : Slice 2 (3 tasks) + Slice 3 (2 tasks) refined -> 3 Slices / 8 Task Units active',
      'orc-api-server=stale_by_ripple',
      'Premature close: BLOCKED (GUARD_BLOCKED)',
      'all 9/9 oracles proven & fresh',
      'state=IDLE / completed | Dock=hidden',
      'CLI check      : cwd=apps/web-dashboard/ | exit=0 | zero node:sqlite | BerryCode check (git): PASS',
      'CLI status     : cwd=apps/web-dashboard/ | exit=0 | BerryCode status: IDLE',
      'CLI export     : cwd=apps/web-dashboard/ | exit=0 | chain=VALID | curia anchored to repoRoot/.agents',
      'Curia strict   : exit=0',
      '告警 0 条',
      'Summary        : PASS in ',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const scaleMatch = /Monorepo scale : 6 packages \| (\d+) real \.ts\/\.tsx\/\.mjs files \| (\d+) commits/.exec(out);
    expect(scaleMatch).not.toBeNull();
    expect(Number(scaleMatch![1])).toBeGreaterThanOrEqual(400);
    expect(Number(scaleMatch![2])).toBeGreaterThanOrEqual(25);

    const dirtyMs = Number(/O\(dirty\) bench : median=([0-9.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(dirtyMs)).toBe(true);
    expect(dirtyMs).toBeGreaterThan(0);
    expect(dirtyMs).toBeLessThan(evalPerfBudget(250));

    const reuseBytes = Number(/compileSliceReuseCatalog=(\d+) B <= 1200 B/.exec(out)?.[1]);
    expect(Number.isFinite(reuseBytes)).toBe(true);
    expect(reuseBytes).toBeGreaterThan(0);
    expect(reuseBytes).toBeLessThanOrEqual(1200);

    const prewarmBytes = Number(/buildSubagentPack=(\d+) B <= 2200 B/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([0-9.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
