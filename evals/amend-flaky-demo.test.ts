import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-amend-flaky-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-amend-flaky-demo-');

describe('examples/run-amend-flaky-demo.mjs mid-run amend & flaky self-healing showcase', () => {
  it('runs end-to-end with exit code 0, emits all stage markers, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Mid-Run /berry amend, A3 Gate, Subagent Cancel & dep_index Cleanup',
      '[Stage 2] 2-Probe Flaky Discrimination (SUSPECTED_FLAKE vs FLAKY_REGRESSION)',
      '[Stage 3] Restart-Resilient lastFailureSig R0 -> R2 Fresh Subagent (frontier Orthogonal Routing)',
      '[Stage 4] Human-Authorized /berry retire-debt <noteId> & P1–P4 Closeout',
      'Unauth amend   : BLOCKED (GUARD_BLOCKED)',
      'Human amend token issued for ',
      'superseded=[REQ-OLD] added=[AMD-1] retiredOracle=[orc-old] dep_index deleted=2 cancelledSubagents=1 A3=amendment/CONTINUE',
      'category=SUSPECTED_FLAKE | decision=ISOLATE_DEBT | retryRung=0 (unspent) | debt=flake-',
      'category=FLAKY_REGRESSION | decision=FIX_RACE | retryRung=1 | no flake debt added',
      'sqlite last_failure_sig=',
      'After HMR R0->R2: decision=FRESH_SUBAGENT | retryRung=2 | selection=frontier | preferOrthogonalFamily=true',
      'Unauth retire  : BLOCKED (GUARD_BLOCKED)',
      'Human debt-retire token issued for flake-',
      'status=retired',
      'verdict=READY_FOR_100PCT_CLOSEOUT | hostAttested=true',
      'state=IDLE / completed',
      'Summary        : PASS in ',
      'amend+A3+flaky+lastFailSig+retireDebt=verified',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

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
