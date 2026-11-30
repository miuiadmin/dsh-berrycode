import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-nested-worktree-bisect-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-nested-worktree-bisect-demo-');

describe('examples/run-nested-worktree-bisect-demo.mjs Large-Project Demo #58 (Nested Worktree-of-Worktree + git bisect run Regression Hunt + Mid-Bisect Rollback + Fabricated-UU Gate + Nested T2)', () => {
  it('runs all 4 live stages end-to-end (nested worktree topology, bisect first-bad proof, rollback fidelity, nested T2, deep CLI) within 120s with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(115000)),
        maxBuffer: 16 * 1024 * 1024,
      });
      out = r.stdout;
      err = r.stderr;
    } catch (e: unknown) {
      const ce = e as { code?: number; stdout?: string; stderr?: string };
      status = typeof ce.code === 'number' ? ce.code : 1;
      out = ce.stdout ?? '';
      err = ce.stderr ?? String(e);
    }

    expect(status, `Demo stderr:\n${err}\nDemo stdout:\n${out}`).toBe(0);
    for (const marker of [
      'Large-Project Demo #58: Nested Worktree (worktree-of-worktree) + git bisect run Regression Hunt (12-commit history + wt-hotfix + wt-nested)',
      '[Stage 1] Nested Worktree Topology (worktree added FROM a linked worktree) + Shared Control Plane + External state.db',
      'Topology       : 3 worktrees (main, wt-hotfix, wt-nested) | nestedAddedFrom=wt-hotfix | nestedMeta=main/.git/worktrees | commonDirIdentical=true | inspectGitHead(3/3)=PASS',
      'Shared state.db: repoHash=',
      '| tripleWorktreeIdentical=true | controlPlane=main=PASS, hotfix=PASS, nested=PASS | .dshInCheckouts=0',
      '[Stage 2] git bisect Detached-HEAD Control Plane + Out-of-Lease Rollback Preserving Bisect State + git bisect run node --test First-Bad-Commit Proof',
      'Mid-bisect     : detachedHEAD=',
      '| BISECT_EXPECTED_REV=present | rollback=PASS (calc byte-exact, bisectState+HEAD preserved) | fabricatedUU=ROLLED_BACK (no MERGE_HEAD/rebase state)',
      'Bisect hunt    : git bisect run node --test | firstBadCommit=',
      '(commit 8/12) | bisectReset=HEAD-UNTOUCHED | steps=',
      '[Stage 3] Nested-Worktree T2 Execution (node --test RED->GREEN) + Locked-Test & Out-of-Scope Byte-Exact Rollback',
      'Nested rollback: lockedTest=tests/calc.test.mjs + outOfScope=README.md both byte-exact rolledBack | leftovers=0 | cleanAfter=true',
      'Nested T2      : built-in runOracleInPlace | node --test | RED(fail=',
      ') -> GREEN(passed=',
      ') | IDLE/completed | events=',
      '(VALID) | customVerifiers=0',
      '[Stage 4] Compiled CLI From Deep Nested src/a/b/c (wt-nested) + Curia Strict (0 warnings) + Three-Worktree Cleanup Audit',
      'Deep CLI check : cwd=src/a/b/c (wt-nested) | exit=0 | zero node:sqlite | PASS',
      'Deep CLI status: wt-nested=IDLE/sentinel=OK | export=1/1 units & oracles (VALID) | curia=worktreeRoot/.agents',
      'Curia strict   : exit=0 | wt-nested=0warn | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | worktreePruned=true (3->1) | wtMetaLeftovers=0 | HEAD=UNTOUCHED | exposedBugs=0',
      'Summary        : PASS in ',
      '12 commits/3 worktrees (nested-of-linked)/bisect firstBad=',
      'mid-bisect rollback + fabricated-UU rollback + locked-test rollback | T2 RED->GREEN | 0 custom verifiers | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const redMatch = /RED\(fail=(\d+)\) -> GREEN\(passed=(\d+)\)/.exec(out);
    expect(redMatch).toBeTruthy();
    expect(Number(redMatch![1])).toBeGreaterThanOrEqual(1);
    expect(Number(redMatch![2])).toBe(1);

    const stepsMatch = /bisectReset=HEAD-UNTOUCHED \| steps=(\d+)/.exec(out);
    expect(stepsMatch).toBeTruthy();
    expect(Number(stepsMatch![1])).toBeGreaterThanOrEqual(1);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(115));

    const tempMain = /Temp Main repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempHotfix = /Temp Hotfix wt\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempNested = /Temp Nested wt\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempMain).toBeTruthy();
    expect(tempHotfix).toBeTruthy();
    expect(tempNested).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempMain!)).toBe(false);
    expect(existsSync(tempHotfix!)).toBe(false);
    expect(existsSync(tempNested!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(120000)));
});