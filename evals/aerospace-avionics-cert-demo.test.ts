import { execFile } from 'node:child_process';
import { machineBudget as evalMachineBudget, perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-aerospace-avionics-cert-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_T1_ENV_KEY = ['sk', 'proj', 'AvionicsDalAFlightKey94827163'].join('-');
const SYNTH_DIFF_SECRET = ['sk', 'proj', 'Arinc429BusSigningKey61830492'].join('-');

describe('examples/run-aerospace-avionics-cert-demo.mjs Large-Project Demo #35 (2,400-File DO-178C Aerospace Avionics & Flight-Control Monorepo + T0->T1->T2->T3 + W57-AUD-01 Multi-Req /berry amend + 2x 160000 Submodules + maxFileLoc + public_api + Canonical Owners + All 4 Plugins + Compiled Browser Dock)', () => {
  it('runs all 4 live stages end-to-end within 120s CI timeout with zero temp leakage or repo pollution', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-aerospace-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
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
      'Large-Project Demo #35: 2,400-File DO-178C Aerospace Avionics & Flight-Control Monorepo (T0->T1->T2->T3 + /berry amend Multi-Req W57-AUD-01 + 2x 160000 Submodules + maxFileLoc + public_api + Canonical Owners + All 4 Plugins + Compiled Browser Dock)',
      'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/dsh-host/lib/client.js (dsh-berrycode-client) + packages/cli/lib/bin.js',
      '[Stage 1] 2,400-File Avionics Boot + T0/T1 Zero-Tax -> T2 -> T3 Progressive Transitions + 2 Submodules (vendor/arinc-429, vendor/do178-spec)',
      'Scale verified : 8 subsystems x 300 = 2400 avionics files (',
      'tracked) | 2 submodules (160000: vendor/arinc-429, vendor/do178-spec)',
      '(< 1000ms over 2,400 files + 2 submodules) | lockedRollback=PASS | diffGuardSecret=CAUGHT',
      'T0/T1 zero-tax : T0(median=',
      'capsule=0B, Dock=null, dbWrites=0) | T1(1-file edit=OK, R1+R3=BLOCKED, capsule=0B, Dock=null, dbWrites=0)',
      'T2 Deep-Track  : capsule=',
      '| tools=[berry_plan, berry_step] | Dock=Berry T2 -> RED -> GREEN(V8=100%) -> IDLE/completed(Dock=null)',
      'T3 UltraCode   : runId=',
      '| tools=[berry_plan, berry_recall, berry_step] | Dock=SCOPING->EXECUTING | 4 units / 5 oracles (multi-req orc-flight-bus-int=["REQ-FLIGHT-LAW","REQ-LEGACY-BUS"])',
      '[Stage 2] Mid-Run /berry amend Superseding REQ-LEGACY-BUS On Live Multi-Req Integration Oracle ["REQ-FLIGHT-LAW", "REQ-LEGACY-BUS"] (W57-AUD-01 Live Proof)',
      'Pre-amend gate : u-flight-law ran [orc-flight-law] ONLY | orc-flight-bus-int=unverified (deferred by active REQ-LEGACY-BUS)',
      'Mid-run amend  : unauth=BLOCKED(GUARD_BLOCKED) -> /berry amend -> rev=1->2 | retiredReqs=[REQ-LEGACY-BUS] | retiredUnits=[u-legacy-bus] | retiredOracles=[orc-legacy-bus] | liveMultiReq=orc-flight-bus-int | replay=BLOCKED',
      'W57-AUD-01 live: u-flight-law executed [orc-flight-law, orc-flight-bus-int] | orc-flight-bus-int=proven (0 deadlock) | claimRetired(u-legacy-bus)=GUARD_BLOCKED',
      '[Stage 3] All 4 Plugins (dsh-berrycode + parallel + mutator + cockpit) + public_api + Canonical Owner (computeAttitudeQuat) + maxFileLoc Debt Ceiling + Browser Dock Walkthrough',
      'Mutator Rung-5 : weak=CAUGHT(<= -> <, 1 receipt, live tree untouched) -> amend+pin -> PASS | V8=100% | killed 1/1 mutants',
      'Arch-fitness   : CanonicalOwner(computeAttitudeQuat)=BLOCKED(live submit_unit) | public_api(computeControlSurfaceCmd)=CAUGHT(inc+full) | layerDAG(imu->flight-law)=CAUGHT | restored=0 findings',
      'Parallel slot  : worktree isolated -> bad verify rejected -> integrated SHA=',
      '(2x 160000 submodules clean) -> worktree pruned (0 remaining)',
      '(36 > 25 LOC -> upgrade_due, close=GUARD_BLOCKED, retire=BLOCKED) -> refactored 36 -> 8 LOC (V8=100%) -> /berry retire-debt=retired',
      'All 4 plugins  : dsh-berrycode + dsh-berrycode-parallel + dsh-berrycode-mutator + dsh-berrycode-cockpit | cockpit HTTP(GET=200, POST=405) proxy=[getActiveRunSummary]',
      'Browser Dock   : SCOPING -> EXECUTING -> VERIFYING -> PAUSED (XSS/ANSI/BiDi sanitized, live onAction pause/resume) -> ready for IDLE=null',
      '[Stage 4] P1-P4 Closeout + Compiled CLI check / status / debt / export --json --curia + Real check-docs.mjs --strict (0 warnings) + Both Submodules Intact',
      'attested | state=IDLE/completed | Dock=IDLE(null) | cockpit active=false | events=',
      '(chain=VALID)',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
      '-> post-retire=No active debt ledger',
      'CLI export     : exit=0 | eventChainValid=true | oracles=5 | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | vendor/arinc-429(',
      ')=INTACT | vendor/do178-spec(',
      ')=INTACT | leakedAuxDirs=0 | exposedBugs=',
      'Summary        : PASS in ',
      '2400 avionics files (',
      'tracked) + 2x 160000 submodules | O(dirty)=',
      '| T0->T1->T2->T3 + W57-AUD-01 + 4/4 plugins + Dock 5/5 + Curia 0 warnings | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_T1_ENV_KEY);
    expect(out).not.toContain(SYNTH_DIFF_SECRET);
    expect(err).not.toContain(SYNTH_T1_ENV_KEY);
    expect(err).not.toContain(SYNTH_DIFF_SECRET);

    const dirtyMatch = /O\(dirty\) bench\s+:\s+median=([\d.]+)ms \| max=([\d.]+)ms/.exec(out);
    expect(dirtyMatch).toBeTruthy();
    const medianDirtyMs = Number(dirtyMatch![1]);
    expect(Number.isFinite(medianDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

    const t0MedianMs = Number(/T0\(median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(t0MedianMs)).toBe(true);
    expect(t0MedianMs).toBeLessThan(evalMachineBudget(1.0));

    const t2CapBytes = Number(/T2 Deep-Track\s+:\s+capsule=(\d+)B/.exec(out)?.[1]);
    const t3CapBytes = Number(/T3 UltraCode\s+:.*capsule=(\d+)B/.exec(out)?.[1]);
    expect(t2CapBytes).toBeGreaterThan(0);
    expect(t2CapBytes).toBeLessThanOrEqual(260);
    expect(t3CapBytes).toBeGreaterThan(0);
    expect(t3CapBytes).toBeLessThanOrEqual(260);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(115));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(120000)));
});
