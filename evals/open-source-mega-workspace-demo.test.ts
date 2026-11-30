import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-open-source-mega-workspace-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-mega-workspace-demo-');

describe('examples/run-open-source-mega-workspace-demo.mjs Large-Project Demo #24 (5,000-File 20-Package Mega Open-Source Monorepo + 2x160000 Submodules + 8x Parallel tsc + 20-Unit 4-Slice UltraCode)', () => {
  it('runs all 4 live stages end-to-end on 5,000 tracked package files within 95s CI headroom with zero temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(90000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 5,000-File + 2-Submodule Scale Benchmark & Wave 75 W74-3/W74-4 Submodule Rollback',
      'Scale verified : 20 packages x 250 = 5000 package files',
      '| tsconfigs=20 (no root) | commits=60 |',
      'Submodules x2  : vendor/spec-a (',
      ') & vendor/spec-b (',
      '| verifyGitControlPlane=PASS',
      '(< 600ms across 5 cycles on 5,000 files)',
      'W74-3/W74-4 RB : rm -rf vendor/spec-b -> ROLLED_BACK in-place',
      '| .git+spec.mjs=RESTORED | vendor/spec-a tamper=ROLLED_BACK',
      '[Stage 2] Uncapped Per-Package tsc Across 8 Dirty Packages (incl. pkg-15 & pkg-20) + tscRepoDigest 5,000-File Benchmark',
      'Uncapped tsc   : detected=8/8 dirty pkgs [pkg-01, pkg-04, pkg-08, pkg-11, pkg-15, pkg-17, pkg-19, pkg-20] | caught TS2322 in packages/pkg-20/src/index.ts',
      '5k tscRepoDigest: cold=',
      '(8x tsc 4-way parallel) -> cached=',
      '(0x tsc, 5,000-file digest) | speedup=',
      'Arch-fitness 5k: incremental(8 files)=',
      '| full-repo(5,000 files x 20 layers)=',
      '| findings=0',
      '[Stage 3] 20-Unit / 4-Slice UltraCode Marathon + 20-Package arch-manifest.yaml Guard + L1 Catalog & 4-Way Prewarm',
      'Arch guard     : CAUGHT illegal upward import pkg-01 -> pkg-20 (Layer layer-pkg-01 forbids import) -> fixed -> PASS',
      '20-unit 4-slice: 4 slices (S-1..S-4) | 20/20 task units done | 20/20 real node --test oracles proven | state=IDLE/completed',
      '(all <= 1200B)',
      'Prewarmer 4-way:',
      '/2200 | coChange=',
      'Event chain    : run=',
      '(>= 90) | hashChain=VALID | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested packages/pkg-20/src/ Subdir + Curia Strict + Submodule Audit',
      'CLI check      : cwd=packages/pkg-20/src | exit=0 | zero node:sqlite |',
      '| BerryCode check (git): PASS',
      'CLI status     : cwd=packages/pkg-20/src | exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : cwd=packages/pkg-20/src | exit=0 | eventChainValid=true | events=',
      '(>= 90) | 20/20 units & oracles | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | vendor/spec-a=CLEAN | vendor/spec-b=CLEAN | exposedBugs=',
      'Summary        : PASS in ',
      '20 pkgs/5000 files+2x160000 submodules+60 commits',
      '20 units/4 slices',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(600));

    const tscMatch = /5k tscRepoDigest:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const catalogLine = /L1 Reuse cap\s+:\s+(.+)/.exec(out)?.[1] ?? '';
    const catalogBytes = [...catalogLine.matchAll(/=(\d+)B/g)].map((m) => Number(m[1]));
    expect(catalogBytes.length).toBeGreaterThanOrEqual(4);
    for (const b of catalogBytes) {
      expect(b).toBeGreaterThan(0);
      expect(b).toBeLessThanOrEqual(1200);
    }

    const prewarmBytes = Number(/Prewarmer 4-way:.*bytes=(\d+)\/2200/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const eventCount = Number(/Event chain\s+:.*events=(\d+)\s+\(>= 90\)/.exec(out)?.[1]);
    expect(Number.isFinite(eventCount)).toBe(true);
    expect(eventCount).toBeGreaterThanOrEqual(90);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(90));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const subA = /Submodule A\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const subB = /Submodule B\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(subA).toBeTruthy();
    expect(subB).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(subA!)).toBe(false);
    expect(existsSync(subB!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(95000)));
});
