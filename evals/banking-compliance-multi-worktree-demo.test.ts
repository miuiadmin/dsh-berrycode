import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-banking-compliance-multi-worktree-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-banking-worktree-demo-');

describe('examples/run-banking-compliance-multi-worktree-demo.mjs Large-Project Demo #23 (800-File Banking & Compliance Monorepo Across 3 Simultaneous Linked git worktrees)', () => {
  it('runs all 4 live multi-worktree stages end-to-end within 75s CI headroom with zero temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 800-File Repo + 3 Simultaneous Linked git worktrees Sharing ONE External state.db',
      '(>= 800) | worktrees=3 (main, audit/q4, hotfix/aml)',
      '| all3Identical=true | .dshInCheckouts=0',
      'Control plane  : verifyGitControlPlane=PASS on all 3 | digests=[',
      'O(dirty) bench : median=',
      '(< 450ms)',
      '[Stage 2] 3-Way Simultaneous Active Runs & Per-Worktree Debt Isolation',
      '3-way active   : main=',
      '(T3/EXECUTING) | audit=',
      '(T2/EXECUTING) | hotfix=',
      '(T2/VERIFYING)',
      'Python oracle  : wt-hotfix built-in python3 -m unittest (cwd=services/kyc-py) | passed=3/3 | __pycache__=0',
      'Debt isolation : main=',
      '| crossWorktreeLeaks=0',
      'Sentinel check : 3 simultaneous SQLite writers on 1 state.db | falseTamperCount=0',
      '[Stage 3] Out-of-Band Tamper Detection in wt-hotfix Without Uncaught Throw',
      'wt-hotfix OOB  : /berry status -> CONTROL_PLANE_TAMPERED | CLI status exit=1 (CONTROL_PLANE_TAMPERED, no uncaught throw)',
      'main-repo close: Vitest passed=4/4 | final_100pct=READY | -> IDLE / completed (chain=VALID)',
      'wt-audit close : go test -json (cwd=services/clearing-go) passed=5/5 | -> IDLE / completed (chain=VALID)',
      '[Stage 4] Compiled CLI check, status, debt, and export --json --curia From Deep Nested Subdirs Across ALL 3 Worktrees',
      'Deep CLI check : exit=0 on all 3 nested subdirs | zero node:sqlite | BerryCode check (git): PASS',
      'Deep CLI status: main=IDLE/OK | audit=IDLE/OK | hotfix=CONTROL_PLANE_TAMPERED(exit=1)',
      'Deep CLI debt  : main=1(',
      '| crossLeaks=0',
      'Deep CLI export: main=VALID | audit=VALID | hotfix=BROKEN(forensic) | Curia strict=[main-repo=0warn, wt-audit=0warn, wt-hotfix=0warn]',
      'Worktree clean : removed wt-audit & wt-hotfix | remainingWorktrees=1 | .dshInCheckouts=0 | exposedBugs=0',
      'Summary        : PASS in ',
      'files x 3 linked worktrees',
      '3-way Vitest+Go+Py simultaneous runs',
      'per-worktree debt=0 leaks',
      'OOB tamper isolated',
      'Curia --strict 0 warnings',
      'clean worktree removal',
    ]) {
      expect(out).toContain(marker);
    }

    const fileCount = Number(/Monorepo scale\s+:\s+files=(\d+)/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(800);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(450));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const mainCheckout = /Main checkout\s+:\s+(\S+)/.exec(out)?.[1]?.trim();
    const wtAudit = /Linked wt-audit:\s+(\S+)/.exec(out)?.[1]?.trim();
    const wtHotfix = /Linked wt-hotfix:\s+(\S+)/.exec(out)?.[1]?.trim();
    const externalDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(mainCheckout).toBeTruthy();
    expect(wtAudit).toBeTruthy();
    expect(wtHotfix).toBeTruthy();
    expect(externalDsh).toBeTruthy();
    expect(existsSync(mainCheckout!)).toBe(false);
    expect(existsSync(wtAudit!)).toBe(false);
    expect(existsSync(wtHotfix!)).toBe(false);
    expect(existsSync(externalDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
