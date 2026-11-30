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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-automotive-adas-safety-monorepo-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-adas-sparse-demo-');

describe('examples/run-automotive-adas-safety-monorepo-demo.mjs Large-Project Demo #38 (3,200-File ISO-26262 Automotive ADAS Monorepo + REAL git sparse-checkout --cone + 4-Process Concurrent CLI + Stop-Gate Loop-Termination + 5-Language Built-In Runners)', () => {
  it('runs all 4 live stages end-to-end within 130s CI timeout with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(125000)),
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
      'Large-Project Demo #38: 3,200-File ISO-26262 Automotive ADAS Safety Monorepo (REAL git sparse-checkout --cone + 4-Process Concurrent CLI + Stop-Gate Loop-Termination + 5-Language Built-In Runners)',
      '[Stage 1] REAL git sparse-checkout --cone 3,200-File Monorepo Boot & verifyGitControlPlane Check',
      'Sparse cone    : origin=3215 tracked | cone=adas (715 on disk) | excluded=2500 CE_SKIP_WORKTREE (infotainment+manufacturing)',
      'Control plane  : sparseVerify=',
      '[Stage 2] 4 Concurrent Compiled CLI berrycode check + Active Host reconcilePostDispatch Contention Stress (Wave 80 Optional-Lock Removal)',
      'Contention 4x  : total=',
      '| hostReconcile=6/6 |',
      '| indexLockFailures=0 | falseTamper=0',
      '[Stage 3] Stop-Gate Premature Stop Blocking, Progress Reset & Bounded Cap (turnStopInterventions) + 5-Language Built-In Verification',
      'Stop-Gate      : subagentIgnored=true | prematureGoalComplete=DENIED(ULTRACODE_ASSESSMENT_REQUIRED) | stop1=1/2 -> claim_unit RESET -> stop1=1/2 -> stop2=PAUSED(UNCLOSED_RUN_STALL) -> stop3=SILENT(cap=2) -> /berry resume=EXECUTING',
      'Runner #1 (C++): MISRA-C++2023 lidar_fusion.hpp | dynamicSecret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=1',
      'Runner #2 (Rs) : built-in runOracleInPlace (cwd=adas/brake-rs) | cargo-json |',
      'RED -> GREEN(passed=2) | customVerifiers=0',
      'Runner #3 (Go) : built-in runOracleInPlace (cwd=adas/telemetry-go) | go test -json ./... | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
      'Runner #4 (Py) : built-in runOracleInPlace (cwd=adas/sim-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0 | customVerifiers=0',
      'Runner #5 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=1) | customVerifiers=0',
      '[Stage 4] P1-P4 Closeout + Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
      '| state=IDLE/completed | postCloseGoalComplete=ALLOWED | postCloseStopSilent=true |',
      'PRAGMA integrity_check=ok',
      'Compiled CLI   : check=PASS (',
      'zero node:sqlite) | status=IDLE/sentinel=OK | export=5/5 units & 5/5 oracles (VALID, curia=.agents)',
      'Curia strict   : exit=0 | 告警 0 条',
      'Purity audit   : dshInRepo=0 | sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | exposedBugs=',
      'Summary        : PASS in ',
      '| 3215 files (2500 sparse-excluded) | 4x CLI contention=0 lock/tamper | Stop-Gate cap=2 verified | 5-lang built-in (0 custom verifiers) | exposedBugs=',
    ]) {
      expect(out).toContain(marker);
    }

    const cliConcMatch = /concurrentCliPassed=(\d+)\/(\d+)/.exec(out);
    expect(cliConcMatch).toBeTruthy();
    expect(Number(cliConcMatch![1])).toBe(Number(cliConcMatch![2]));
    expect(Number(cliConcMatch![2])).toBeGreaterThanOrEqual(8);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(125));

    const tempOrigin = /Temp Origin\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempSparse = /Temp Sparse\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempOrigin).toBeTruthy();
    expect(tempSparse).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempOrigin!)).toBe(false);
    expect(existsSync(tempSparse!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(130000)));
});
