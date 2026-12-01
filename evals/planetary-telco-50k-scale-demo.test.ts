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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-planetary-telco-50k-scale-demo.mjs');
const TMP_PREFIX = 'dsh-berrycode-scale-ladder-telco-';

const isDemoTempDir = (name: string): boolean => name.startsWith(TMP_PREFIX);

describe('examples/run-planetary-telco-50k-scale-demo.mjs Scale-Ladder MID tier (50,000-file 100-service telco + 5M layer-file pairs + dual-worktree polyglot)', () => {
  it('runs the shared harness end-to-end at 50k files and cleans every temp dir', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(240000)),
        maxBuffer: 32 * 1024 * 1024,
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
      'Scale-Ladder Demo #51: Planetary Telco & Edge Cloud Monorepo',
      '(50000 files / 100 services / 5000000 layer-file pairs)',
      '[Stage 1] 50000-File Packed Repo + Linked Worktree wt-edge Scale Benchmark',
      '100 services x 500 = 50000 telco files',
      '| 2 worktrees (main, wt-edge) | tsconfigs=100 (no root) | layers=100 (5000000 pairs)',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      '| memoization=HOLD(warmTrackedGitSpawns=main:0,wt:0',
      'O(dirty) bench : median=',
      '| atomicCatFileRollback=PASS (',
      '[Stage 2] 100-service allMode + 50000-File tscRepoDigest + 5000000-Pair arch-fitness',
      'allMode 100-pkg: detectNativeAnalyzers(mainRepo, []) discovered 100/100 tsconfigs',
      '| caught TS2322 in telco/svc-100/src/index.ts (',
      '50k tscDigest  : cold=',
      '| tscCacheHits=cold:0/cached:1',
      'Arch-fitness50k: packedHeadGrepProbe(main&wt)=VERIFIED',
      '| full-repo(50000 files x 100 layers = 5000000 pairs)',
      '| multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT',
      'Arch fast-path : forbidTokens=99 + ownerSyms=1 = 100 grep patterns | cap=1024 | engineFastPath=ELIGIBLE',
      '[Stage 3] Dual-Worktree Execution (Main T3 node --test V8 100% + wt-edge T2 go/py) + Crash Recovery',
      'Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review)',
      'multi-line upward import=CAUGHT(ORACLE_FAILED)',
      'wt-edge GO   : built-in runOracleInPlace',
      'wt-edge PY   : built-in runOracleInPlace',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100%',
      'Prewarmer      :',
      'Dual runs      : main=T3(2 slices, 4/4 units, 4/4 oracles, IDLE/completed) + wt-edge=T2(2/2 units, 2/2 oracles, IDLE/completed)',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=telco/svc-099/src/unit.mjs',
      '| HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   :',
      'PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested telco/svc-100/src/ (Both Main & wt-edge) + Curia Strict + Worktree Cleanup Audit',
      'Deep CLI check : cwd=telco/svc-100/src',
      'exit=0 | zero node:sqlite',
      'BerryCode check (git): PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-edge=IDLE/sentinel=PINNED@open',
      'Deep CLI export: main=4/4 units & oracles (VALID) | wt-edge=2/2 units & oracles (VALID)',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true',
      'worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT',
      'Summary        : PASS in ',
      '100 services/50000 files/5000000 layer-pairs',
      '0 false tamper | 0 custom verifiers | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(4000));

    const tscMatch = /50k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const prewarmBytes = Number(/Prewarmer\s+:.*bytes=(\d+)\/2200/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const wtEvents = Number(/wt-edge=\S+\(events=(\d+), VALID\)/.exec(out)?.[1]);
    expect(Number.isFinite(wtEvents)).toBe(true);
    expect(wtEvents).toBeGreaterThanOrEqual(10);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(300));

    const tempRepo = /Temp Main repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(360000)));
});
