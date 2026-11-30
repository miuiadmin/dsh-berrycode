import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-legacy-migration-and-scale-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-legacy-scale-demo-');

describe('examples/run-legacy-migration-and-scale-demo.mjs Large-Project Demo #15', () => {
  it('runs end-to-end under 65s with exit code 0, verifies all 5 stages on 1,200 files + linked worktree, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 1,200-File Legacy Scale Benchmark & Pre-Existing WIP Preservation',
      'Scale verified : files=1200 | commits=40 | godFile=legacy/v1/core/billing/engine/rules/tax/calculator.mjs (60 LOC)',
      'Human WIP safe : tracked(docs/架构迁移说明.md)=preserved | untracked(notes/人工迁移草稿-WIP.md)=preserved',
      '[Stage 2] Greenfield Draft-Test First-Green Lock vs Locked Legacy Regression Tests',
      'Legacy min-0   : legacy/tests/regression.test.mjs -> BLOCKED (R4_LOCKED_TEST) + bash rollback verified',
      'Draft freeze   : modern/tests/strangler.test.mjs editable(unproven) -> provenEpoch=',
      'permanently BLOCKED (R4_LOCKED_TEST)',
      '[Stage 3] Legacy Flaky Test 2-Probe Isolation + maxFileLoc Debt Ceiling Gate',
      '2-probe flake  : category=SUSPECTED_FLAKE -> decision=ISOLATE_DEBT | retryRung=0',
      '(maxFileLoc=30, actual=60) -> status=upgrade_due | close=GUARD_BLOCKED | retire=GUARD_BLOCKED',
      'legacy/v1/core/billing/engine/rules/tax/calculator.mjs refactored 60 -> 18 LOC (<= 30) | /berry retire-debt',
      '-> status=retired',
      '[Stage 4] C5_DEADLOCK Breaker on Thrashing Agent + Linked git worktree Parallel Hotfix Isolation',
      'C5_DEADLOCK    : tripped after 6 consecutive R2_NON_GOAL blocks on legacy/v1/core/billing/engine/rules/frozen/legacy-vault.mjs -> PAUSED (C5_DEADLOCK) -> /berry resume (EXECUTING)',
      'Worktree sync  : sharedDb=',
      'CLI both roots : main(check=0, status=',
      'wt(check=0, status=IDLE, export=',
      '| crossPollution=0',
      '[Stage 5] Final P1–P4 Closeout + Compiled CLI Production Gate (check, status, debt, export --curia)',
      'verdict=READY_FOR_100PCT_CLOSEOUT | state=IDLE / completed',
      'Hash chains    : mainRun(',
      'events)=VALID | wtRun(',
      'CLI 1/4 check  : exit=0 | BerryCode check (git): PASS',
      'CLI 2/4 status : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI 3/4 debt   : exit=0 | No active debt ledger',
      'CLI 4/4 export : exit=0 | eventChainValid=true',
      '告警 0 条',
      'Summary        : PASS in ',
      'files=1200 | commits=40',
      'draftLock+flake+maxFileLoc+c5+worktree+curia=verified | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(350));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const linkedWt = /Linked worktree:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(linkedWt).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(linkedWt!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
