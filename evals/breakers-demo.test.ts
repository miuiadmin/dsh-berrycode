import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-ci-pipeline-and-budget-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-breakers-demo-');

describe('examples/run-ci-pipeline-and-budget-demo.mjs circuit breakers & CLI gate demo', () => {
  it('runs end-to-end with exit code 0, verifies all 4 breaker & CLI stages, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Debt-Ceiling & Overdue upgrade_due Gate',
      'debt-bigfile (maxFileLoc=25, actual=35) -> status=upgrade_due | close=GUARD_BLOCKED',
      '/berry retire-debt debt-bigfile -> status=retired',
      '[Stage 2] Dollar & Wall-Clock Budget Circuit Breakers (BUDGET_EXCEEDED / HOURS_EXCEEDED)',
      'spend=$0.06 > $0.05',
      'PAUSED (BUDGET_EXCEEDED) -> /berry resume (SCOPING)',
      'HOURS_EXCEEDED',
      '[Stage 3] Duplicate-Gap Remediation Breaker (REMEDIATION_LIMIT_REACHED) -> Human /berry amend Rescue',
      'PAUSED (REMEDIATION_LIMIT_REACHED)',
      'advisory=true, paused=false, rounds=0',
      'P1-P4=READY_FOR_100PCT_CLOSEOUT (attested=true) | state=IDLE / completed',
      '[Stage 4] Built CLI Production Gate (check + status + debt + export --curia + selftest)',
      'CLI 1/5 check  : exit=0 —',
      'CLI 2/5 status : exit=0 | BerryCode status: IDLE',
      'CLI 3/5 debt   : exit=0 | No active debt ledger',
      'CLI 4/5 export : exit=0 | eventChainValid=true',
      '告警 0 条',
      'CLI 5/5 self   : exit=0 — BerryCode selftest: PASS (',
      'Summary        : PASS in ',
      'debtGate=verified | budgetBreaker=verified | remRescue=verified | cliGate=5/5 | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    // The CLI gate rows are derived: `exit=` from each spawned process, the CLI's own first line
    // echoed for check/selftest, and the analyzers that really ran. Pin them semantically: the check
    // headline is a footnote-free PASS, and the selftest reports a full pass (passed leg == total
    // legs, measured from the CLI's own report, not the demo's copy of the number).
    expect(out, `CLI 1/5 row must stay derived:\n${out}`).toMatch(
      /^CLI 1\/5 check  : exit=0 — BerryCode check \(git\): PASS \| analyzers=(ok|FAIL) ran=\[/m,
    );
    expect(out, `CLI 5/5 row must echo the selftest report:\n${out}`).toMatch(/^CLI 5\/5 self   : exit=0 — BerryCode selftest: PASS \((\d+)\/(\d+)\) in [\d.]+ms$/m);
    const selftestLegs = /^CLI 5\/5 self .*?PASS \((\d+)\/(\d+)\)/m.exec(out);
    expect(selftestLegs, out).toBeTruthy();
    expect(Number(selftestLegs![1])).toBe(Number(selftestLegs![2]));
    expect(Number(selftestLegs![2])).toBeGreaterThanOrEqual(10);

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter(
      (name) => isDemoTempDir(name) && !beforeTmp.has(name),
    );
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(30000)));
});
