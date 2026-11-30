import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-media-streaming-cdn-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-media-cdn-demo-');
const isAuxTempDir = (name: string): boolean => name.startsWith('berry-mutator-') || name.startsWith('berry-slot-');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_DRM_SECRET = ['sk', 'proj', 'MediaCdnDrmKey9048172635'].join('-');

describe('examples/run-media-streaming-cdn-demo.mjs Large-Project Demo #26 (900-File Global Media Streaming CDN Platform + All 5 Breakers + Legacy v1 SQLite Live Upgrade + All 4 Plugins + Browser Dock)', () => {
  it('runs all 4 live stages end-to-end within 80s CI headroom with zero temp leakage or repo pollution', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));
    const beforeAux = new Set(readdirSync(tmpdir()).filter(isAuxTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(115000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 900-File Media CDN Boot + Legacy v1 SQLite Live Online Upgrade (oracles.cwd + .bak) + All 4 Plugins',
      'tracked files (>= 900) | control-plane-ts + edge-proxy-go + quality-metrics-py + transcoder-shaders + cdn/manifests',
      'Legacy SQLite  : v1(no oracles.cwd) -> LIVE atomic online upgrade PASS (0 data loss, FTS5+chain=VALID) | v1->v2 .bak(0600)=PRESERVED | v2->v1=SCHEMA_VERSION_TOO_NEW',
      'All 4 plugins  : dsh-berrycode + dsh-berrycode-mutator + dsh-berrycode-cockpit(GET=200, POST=405) + dsh-berrycode-parallel + client.js Dock',
      'O(dirty) bench : median=',
      '(< 1200ms across 5 cycles on ',
      '| DRM secret DiffGuard=CAUGHT',
      '[Stage 2] ALL 5 Circuit Breakers Fired & Recovered Inside ONE Real Project',
      'Breaker #1     : BUDGET_EXCEEDED (spend=$0.06 >= $0.05, tokens=3000, cockpit alert=PAUSED:BUDGET_EXCEEDED) -> /berry resume (EXECUTING)',
      'Breaker #2     : HOURS_EXCEEDED (elapsed=',
      '-> /berry resume (EXECUTING)',
      'Breaker #3     : C5_DEADLOCK (6 consecutive R2_NON_GOAL blocks on cdn/manifests/global-live.m3u8, file intact) -> PAUSED (C5_DEADLOCK) -> /berry resume (EXECUTING)',
      'Breaker #4     : maxFileLoc upgrade_due (',
      '40 > 25 LOC, close=GUARD_BLOCKED) -> refactored 40 -> 16 LOC -> /berry retire-debt (retired)',
      'Breaker #5     : REMEDIATION_LIMIT_REACHED (round=2/3 duplicateGap=true) -> /berry amend + /berry resume replan -> rev=2 SCOPING (advisory A3, rounds=0)',
      '[Stage 3] dsh-berrycode-parallel Slot + Chained Mutator (100% V8) + Built-In Go & Python Oracles + Browser Dock All-State',
      'Parallel slot  : worktree isolated -> bad verify rejected -> integrated SHA=',
      '-> worktree pruned (0 remaining) -> orc-origin PASS',
      'Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% | Oracle passed (1 passed) | Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)',
      'Go oracle      : built-in runOracleInPlace (cwd=edge-proxy-go) | go test -json ./... | passed=4 | persisted cwd=edge-proxy-go',
      'Python oracle  : built-in runOracleInPlace (cwd=quality-metrics-py) | python3 -m unittest | passed=3 | __pycache__=0',
      'Browser Dock   : SCOPING -> EXECUTING -> VERIFYING -> PAUSED (XSS/ANSI sanitized, live onAction pause/resume) -> ready for IDLE=null | cockpit proxy=[getActiveRunSummary]',
      '[Stage 4] P1-P4 Closeout + Compiled CLI check/status/debt/export --json --curia + Curia check-docs.mjs --strict',
      'P1-P4 closeout : wf-final-100pct-cdn-26 attested | state=IDLE / completed | Dock=IDLE(null) | eventChain=VALID',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI debt       : active=[upgrade_due]',
      '-> post-retire=No active debt ledger',
      'CLI export     : exit=0 | eventChainValid=true | oracles=',
      '| curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | HEAD=',
      '(parallel-slot-commit) | leakedAuxDirs=0 | exposedBugs=',
      'Summary        : PASS in ',
      '5/5 breakers=RECOVERED',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_DRM_SECRET);
    expect(res.stderr).not.toContain(SYNTH_DRM_SECRET);

    const fileCount = Number(/CDN scale\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(900);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(1200));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(75));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const slotsDir = /Slots base dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(slotsDir).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);
    expect(existsSync(slotsDir!)).toBe(false);

    const leakedDemoTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    const leakedAuxTmp = readdirSync(tmpdir()).filter((name) => isAuxTempDir(name) && !beforeAux.has(name));
    expect(leakedDemoTmp).toEqual([]);
    expect(leakedAuxTmp).toEqual([]);
  }, Math.round(harnessBudget(120000)));
});
