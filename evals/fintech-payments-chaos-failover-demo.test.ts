import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-fintech-payments-chaos-failover-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-fintech-chaos-demo-');
const isAuxTempDir = (name: string): boolean => name.startsWith('berry-mutator-') || name.startsWith('berry-slot-');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_SWIFT_API_SECRET = ['sk', 'proj', 'FintechSwiftClearingKey290184'].join('-');

describe('examples/run-fintech-payments-chaos-failover-demo.mjs Large-Project Demo #29 (1,500-File Cross-Border Fintech Payments & Ledger Platform Under Full Chaos Engineering + Unborn->1500 Evolution + Multi-Branch + Dead-PID Atomic Takeover + All 4 Plugins + Standalone Unpacked .tgz Interop)', () => {
  it('runs all 4 live chaos stages end-to-end within 95s CI timeout with zero temp leakage or repo pollution', () => {
    const isoTmp = mkdtempSync(join(tmpdir(), 'berry-eval-fintech-iso-'));
    try {
      const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(95000)),
        env: { ...process.env, TMPDIR: isoTmp, TEMP: isoTmp, TMP: isoTmp },
      });

    expect(res.error, `Demo spawn error: ${String(res.error)}`).toBeUndefined();
    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      'Release unpack : dsh-berrycode-',
      '| SHA256=OK | node_modules=0 | symlinks=0',
      '[Stage 1] Unborn 0-Commit Bootstrap -> 1,500-File Multi-Branch Payments Monorepo',
      'Unborn 0-commit: untracked EMPTY_CATCH=CAUGHT(exit=1) -> fixed -> unpacked berrycode check=PASS(exit=0, zero node:sqlite, 0 commits)',
      'tracked files (>= 1,500) across 6 modules | branches=[main, feature/sepa, hotfix/fx]',
      'O(dirty) bench : median=',
      '(< 1500ms across 5 cycles on ',
      '| SWIFT secret DiffGuard=CAUGHT',
      '[Stage 2] Live-PID Lock Rejection -> Dead-PID Atomic Lease Takeover + Multi-Branch Hidden refs/berrycode/crash/* Isolation',
      'Session B createRun+resume+takeover=BLOCKED(RUN_LOCKED_BY_OTHER_SESSION)',
      'Dead-PID grab  : isPidAlive=false -> Session B (sess-fintech-b) atomically took over ',
      '(EXECUTING -> PAUSED -> EXECUTING) before lease expiry',
      'Crash snapshot : cleared=[.git/index.lock] | crashRef=refs/berrycode/crash/',
      '| git branch --list=[feature/sepa, hotfix/fx, main] (hidden ref INVISIBLE) | humanWIP=PRESERVED',
      '[Stage 3] All 4 Plugins (dsh-berrycode + parallel + mutator + cockpit) + Binary ISO-20022 Cert + apply_patch Rollback + Flaky 2-Probe Isolation',
      'ISO cert+patch : apply_patch(locked=R4_LOCKED_TEST, cert=R2_NON_GOAL, leafRan=false) | throw rollback=byte-exact(',
      '| humanWIP=PRESERVED',
      'Parallel slot  : worktree isolated -> bad verify rejected -> integrated SHA=',
      '-> pruned(0 remaining) -> orc-sepa-router PASS',
      'Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% | Oracle passed (1 passed) | Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)',
      'Flaky 2-probe  : unrelated=SUSPECTED_FLAKE(ISOLATE_DEBT, rung=0, debt=flake-',
      '| changed=FLAKY_REGRESSION(FIX_RACE, rung=1) -> fixed+retired',
      'All 4 plugins  : dsh-berrycode(.tgz) + parallel + mutator(100% V8) + cockpit(GET=200/POST=405/400, proxy=[getActiveRunSummary]) + Dock=VERIFYING',
      '[Stage 4] P1-P4 Closeout + Multi-Branch Clean Switch + Unpacked CLI check/status/debt/export --json --curia + Curia strict + Purity Audit',
      'P1-P4 closeout : wf-final-100pct-fintech-29 attested | state=IDLE / completed | Dock=IDLE(null) | eventChain=VALID',
      'Branch switch  : feature/sepa -> hotfix/fx (check=PASS + isolated crashRef) -> main -> feature/sepa | clean=100%',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI debt       : active=[flake-',
      '-> post-retire=No active debt ledger',
      'CLI export     : exit=0 | eventChainValid=true | oracles=4 | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Purity audit   : branches=[feature/sepa, hotfix/fx, main] | hiddenCrashRefs=',
      '(invisible to git branch --list) | sqliteInRepo=0 | leakedAuxDirs=0 | exposedBugs=0',
      'Summary        : PASS in ',
      'unpacked .tgz host<->CLI=PASS | Curia 0 warnings | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_SWIFT_API_SECRET);
    expect(res.stderr).not.toContain(SYNTH_SWIFT_API_SECRET);

    const fileCount = Number(/Fintech scale\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(1500);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(1500));

    const hiddenCrashRefs = Number(/hiddenCrashRefs=(\d+)/.exec(out)?.[1]);
    expect(Number.isFinite(hiddenCrashRefs)).toBe(true);
    expect(hiddenCrashRefs).toBeGreaterThanOrEqual(2);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(95));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const slotsDir = /Slots base dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(slotsDir).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);
    expect(existsSync(slotsDir!)).toBe(false);

      const leakedDemoTmp = readdirSync(isoTmp).filter(isDemoTempDir);
      const leakedAuxTmp = readdirSync(isoTmp).filter(isAuxTempDir);
      expect(leakedDemoTmp).toEqual([]);
      expect(leakedAuxTmp).toEqual([]);
    } finally {
      rmSync(isoTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(105000)));
});
