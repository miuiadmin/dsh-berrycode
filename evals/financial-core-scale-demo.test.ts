import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-financial-core-scale-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-financial-core-demo-');

describe('examples/run-financial-core-scale-demo.mjs Large-Project Demo #18 (2,000-File Financial Core + Submodule + HMR + 6x WAL CLI)', () => {
  it('runs all 5 live stages end-to-end against compiled dsh-host/client/cli bundles within 75s CI headroom with zero temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 2,000-File + Real 160000 Submodule Scale Benchmark',
      'Scale verified : 10 modules x 200 = 2000 module files (',
      'Submodule 160000: vendor/crypto-spec (',
      'verifyGitControlPlane=PASS | nestedSubmodule=true | crashRollback=INTACT',
      'Submodule guard: reconcilePostDispatch=BLOCKED (R2_NESTED_SUBMODULE)',
      '[Stage 2] 3 Concurrent Sessions Contending on ONE 2,000-File Repo + Live Mid-Run Cordis HMR Replacement',
      'Session B BLOCKED (RUN_LOCKED_BY_OTHER_SESSION) | Session C read-only status=OK',
      'Firewall submod: Session A write -> vendor/crypto-spec/spec.mjs BLOCKED (FIREWALL_BLOCKED) | submodule untouched',
      'Live Cordis HMR: replacement reload OK | sameStore=true | activeUnit=u-s1-02 | epoch=1 | events=9/9 (0 lost)',
      '| dock=live',
      '[Stage 3] 16-Unit / 4-Slice UltraCode Execution + 6 Concurrent Compiled CLI WAL Readers',
      'Slice 1 -> S-2 : 4/4 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-2, 4 tasks) -> EXECUTING',
      'Layer guard    : CAUGHT illegal upward import 05-clearing -> 06-settlement (Layer layer-05-clearing forbids import) -> fixed -> PASS',
      'Canonical owner: CAUGHT duplicate export computeSettlementHash in modules/07-risk/src/exposure.mjs -> fixed via canonical import -> PASS',
      'Budget breaker : spend=$0.11 >= $0.10 (tokens=5000, 4-bucket) -> PAUSED (BUDGET_EXCEEDED) -> /berry resume (EXECUTING)',
      'Slice 2 -> S-3 : 8/16 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-3, 4 tasks) -> EXECUTING',
      '6x WAL readers : status(x2)+debt(x2)+check(x2) ALL 6 exit=0 in ',
      '| CONTROL_PLANE_TAMPERED=0 | SQLITE_BUSY=0',
      'Slice 3 -> S-4 : 12/16 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-4, 4 tasks) -> EXECUTING',
      '16-unit 4-slice: 4 slices (S-1..S-4) | 16/16 task units done | 16/16 real node --test oracles proven',
      '[Stage 4] Lawful Handoff to Session B After Session A P1–P4 Closeout (IDLE)',
      'P1-P4 closeout -> state=IDLE / completed | Dock=hidden',
      'lawful handoff acquired ',
      '(T2) -> u-b-audit proven -> state=IDLE / completed',
      ')=VALID | total=',
      '(>= 60) | PRAGMA integrity_check=ok',
      '[Stage 5] Compiled CLI check + export --json --curia + Real check-docs.mjs --strict + Zero Pollution & Submodule Audit',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : exit=0 | eventChainValid=true | runA(16 units/16 oracles)+runB exported | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | submodule(160000 ',
      ')=CLEAN | upstream=UNTOUCHED',
      'Summary        : PASS in ',
      '10 modules/2000 files+160000 submodule',
      'HMR=retained | 16 units/4 slices | 6x WAL CLI=0 errors',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(400));

    const totalEvents = Number(/Hash chains\s+:.*total=(\d+)\s+\(>= 60\)/.exec(out)?.[1]);
    expect(Number.isFinite(totalEvents)).toBe(true);
    expect(totalEvents).toBeGreaterThanOrEqual(60);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempSub = /Submodule repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempSub).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempSub!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
