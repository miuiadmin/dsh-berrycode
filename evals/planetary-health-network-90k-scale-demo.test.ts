import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, machineBudget as evalMachineBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-planetary-health-network-90k-scale-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-planetary-health-network-90k-demo-');

describe('examples/run-planetary-health-network-90k-scale-demo.mjs Large-Project Demo #63 (90,000-File 180-Service Planetary Health Network Monorepo + 16,200,000 Layer-File Pairs + Real git fast-import + git gc + multi-pack-index + commit-graph + Linked git worktree wt-health)', () => {
  it('runs all 4 live stages end-to-end at 90,000-file packed dual-worktree scale within 480s CI timeout with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(475000)),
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
      'Large-Project Demo #63: 90,000-File 180-Service Planetary Health Network Monorepo (16,200,000 Layer-File Pairs + Real git fast-import + git gc + multi-pack-index + commit-graph + Linked git worktree wt-health)',
      '[Stage 1] 90,000-File git gc + midx + commit-graph Packed Repo + Linked Worktree wt-health Scale Benchmark',
      'Scale verified : 180 services x 500 = 90000 health files (90012 tracked) | git fast-import=',
      'midx=VERIFIED (',
      ') commitGraph=VERIFIED (',
      '| 2 worktrees (main, wt-health) | tsconfigs=180 (no root) | layers=180 (16200000 pairs)',
      'maxBuffer watch: peakGitStdout=',
      'KB / 65536KB | lsTreeHead=',
      'KB / 16384KB | ENOBUFS=0',
      'Shared state.db: repoHash=',
      '| dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      'ms) | memoization=HOLD(warmTrackedGitSpawns=main:0,wt:0, coldTrackedGitSpawns=main:',
      ') | ENOBUFS=0',
      '< 4500ms on 90,000 packed files) | atomicCatFileRollback=PASS (',
      ', leftovers=0)',
      '[Stage 2] 180-Package allMode (180/180 tsconfigs!) + 90,000-File tscRepoDigest Cold vs Cached + 16,200,000-Pair arch-fitness (Packed HEAD Fast-Path)',
      'allMode 180-pkg: detectNativeAnalyzers(mainRepo, []) discovered 180/180 tsconfigs (wt=180/180,',
      '| dirty=3/3 [svc-001, svc-090, svc-180] | caught TS2322 in health/svc-180/src/index.ts (',
      '90k tscDigest  : cold=',
      '(3x tsc parallel) -> cached=',
      '(0x tsc, 90,000-file packed digest) | speedup=',
      '| tscCacheHits=cold:',
      'Arch-fitness90k: packedHeadGrepProbe(main&wt)=VERIFIED | incremental(3 files) main=',
      '| full-repo(90,000 files x 180 layers = 16,200,000 pairs) main=',
      '| multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT',
      'Arch fast-path : forbidTokens=179 + ownerSyms=1 = 180 grep patterns | cap=1024 | engineFastPath=ELIGIBLE',
      'Arch mem watch : rssBefore=',
      ', no materialized matrix)',
      '[Stage 3] Dual-Worktree 90k Execution (Main T3 node --test V8 100% + wt-health T2 Go go test -json + Python unittest) + 90k Non-Destructive Crash Recovery',
      'Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) | multi-line upward import=CAUGHT(ORACLE_FAILED) -> cleaned -> u-s1-svc001=done',
      'wt-health Go   : built-in runOracleInPlace (cwd=services/telemed-router-go) | go test -json ./... | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
      'wt-health Py   : built-in runOracleInPlace (cwd=services/vitals-qos-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0 | customVerifiers=0',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=1) | canonical=health/svc-180/src/unit.mjs | customVerifiers=0',
      'Dual 90k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=',
      'IDLE/completed) + wt-health=T2(2/2 units, 2/2 oracles, IDLE/completed) | falseTamperCount=0 | debtIsolated=true',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=health/svc-179/src/unit.mjs | wipPreserved=notes/planetary-health-network-noc-wip.txt | HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   : main=',
      'VALID) | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested health/svc-180/src/ (Both Main & wt-health!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
      'Deep CLI check : cwd=health/svc-180/src (main & wt-health) | exit=0 | zero node:sqlite |',
      '| PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-health=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)',
      'Deep CLI export: main=4/4 units & oracles (VALID) | wt-health=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents',
      'Curia strict   : exit=0 | main-repo=0warn, wt-health=0warn | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true | midxIntact=true | commitGraphIntact=true | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=',
      'Summary        : PASS in ',
      '180 svcs/90000 files/16200000 layer-pairs/git fast-import+gc+midx+commit-graph packed/2 worktrees',
      '0 false tamper | 0 custom verifiers | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const scanMatch = /scanIndexClean main=([\d.]+)ms \(first=[\d.]+ms\) wt=([\d.]+)ms/.exec(out);
    expect(scanMatch).toBeTruthy();
    const scanMainMs = Number(scanMatch![1]);
    const scanWtMs = Number(scanMatch![2]);
    expect(Number.isFinite(scanMainMs) && Number.isFinite(scanWtMs)).toBe(true);
    expect(scanMainMs).toBeGreaterThan(0);
    expect(scanMainMs).toBeLessThan(evalMachineBudget(250));
    expect(scanWtMs).toBeGreaterThan(0);
    expect(scanWtMs).toBeLessThan(evalMachineBudget(250));

    // W87-04 memoization is proven structurally: the demo runs a temporary PATH git shim and
    // requires ZERO warm `git config`/`show-index`/`verify-pack`/`multi-pack-index`/`commit-graph`
    // spawns on BOTH checkouts, while the cold call must actually hit the shim (self-check).
    // Latency numbers are reported only, never compared sample-vs-sample.
    const memoMatch =
      /memoization=HOLD\(warmTrackedGitSpawns=main:(\d+),wt:(\d+), coldTrackedGitSpawns=main:(\d+),wt:(\d+), warmMain=([\d.]+)ms\/first=([\d.]+)ms, warmWt=([\d.]+)ms\/first=([\d.]+)ms\)/.exec(
        out,
      );
    expect(memoMatch).toBeTruthy();
    const warmMainSpawns = Number(memoMatch![1]);
    const warmWtSpawns = Number(memoMatch![2]);
    const coldMainSpawns = Number(memoMatch![3]);
    const coldWtSpawns = Number(memoMatch![4]);
    const warmMainMs = Number(memoMatch![5]);
    const firstMainMs = Number(memoMatch![6]);
    const warmWtMs = Number(memoMatch![7]);
    const firstWtMs = Number(memoMatch![8]);
    expect([warmMainMs, firstMainMs, warmWtMs, firstWtMs].every((v) => Number.isFinite(v))).toBe(true);
    expect(warmMainMs).toBeGreaterThan(0);
    expect(warmWtMs).toBeGreaterThan(0);
    expect(coldMainSpawns).toBeGreaterThan(0);
    expect(coldWtSpawns).toBeGreaterThan(0);
    expect(warmMainSpawns).toBe(0);
    expect(warmWtSpawns).toBe(0);

    const dirtyMatch = /O\(dirty\) bench\s+:\s+median=([\d.]+)ms \| max=[\d.]+ms \| cold=[\d.]+ms \| wt=([\d.]+)ms/.exec(out);
    expect(dirtyMatch).toBeTruthy();
    const medianDirtyMs = Number(dirtyMatch![1]);
    const wtDirtyMs = Number(dirtyMatch![2]);
    expect(Number.isFinite(medianDirtyMs) && Number.isFinite(wtDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(4500));
    expect(wtDirtyMs).toBeGreaterThan(0);
    expect(wtDirtyMs).toBeLessThan(evalPerfBudget(4500));

    // maxBuffer watch at 16,200,000-pair scale: demo git captures < 64MB, engines ls-tree feed < 16MB.
    const bufMatch = /maxBuffer watch: peakGitStdout=(\d+)KB \/ 65536KB \| lsTreeHead=(\d+)KB \/ 16384KB/.exec(out);
    expect(bufMatch).toBeTruthy();
    const peakGitStdoutKb = Number(bufMatch![1]);
    const lsTreeHeadKb = Number(bufMatch![2]);
    expect(Number.isFinite(peakGitStdoutKb) && Number.isFinite(lsTreeHeadKb)).toBe(true);
    expect(peakGitStdoutKb).toBeGreaterThan(0);
    expect(peakGitStdoutKb).toBeLessThan(65536);
    expect(lsTreeHeadKb).toBeGreaterThan(0);
    expect(lsTreeHeadKb).toBeLessThan(16384);

    const tscMatch = /90k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeGreaterThan(0);
    expect(cachedMs).toBeLessThan(evalMachineBudget(1000));
    expect(speedup).toBeGreaterThan(0);

    // Structural cache-hit proof: cold must miss the digest cache, cached must hit it.
    const tscCacheMatch = /tscCacheHits=cold:(\d+)\/cached:(\d+)/.exec(out);
    expect(tscCacheMatch).toBeTruthy();
    expect(Number(tscCacheMatch![1])).toBe(0);
    expect(Number(tscCacheMatch![2])).toBeGreaterThan(0);

    const archIncMatch = /incremental\(3 files\) main=([\d.]+)ms wt=([\d.]+)ms/.exec(out);
    expect(archIncMatch).toBeTruthy();
    expect(Number(archIncMatch![1])).toBeGreaterThan(0);
    expect(Number(archIncMatch![2])).toBeGreaterThan(0);

    const archMatch = /full-repo\(90,000 files x 180 layers = 16,200,000 pairs\) main=([\d.]+)ms wt=([\d.]+)ms/.exec(out);
    expect(archMatch).toBeTruthy();
    expect(Number(archMatch![1])).toBeGreaterThan(0);
    expect(Number(archMatch![2])).toBeGreaterThan(0);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(475));

    const tempMain = /Temp Main repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempWt = /Temp Worktree\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempMain).toBeTruthy();
    expect(tempWt).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempMain!)).toBe(false);
    expect(existsSync(tempWt!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(480000)));
});