import { execFile } from 'node:child_process';
import { machineBudget as evalMachineBudget, perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-global-cdn-60k-scale-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-global-cdn-60k-demo-');

describe('examples/run-global-cdn-60k-scale-demo.mjs Large-Project Demo #54 (60,000-File 120-Service Global CDN & Edge Network Monorepo + 7,200,000 Layer-File Pairs + Real git fast-import + git gc + multi-pack-index + commit-graph + Linked git worktree wt-pop)', () => {
  it('runs all 4 live stages end-to-end at 60,000-file packed dual-worktree scale within 300s CI timeout with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(298000)),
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
      'Large-Project Demo #54: 60,000-File 120-Service Global CDN & Edge Network Monorepo (7,200,000 Layer-File Pairs + Real git fast-import + git gc + multi-pack-index + commit-graph + Linked git worktree wt-pop)',
      '[Stage 1] 60,000-File git gc + midx + commit-graph Packed Repo + Linked Worktree wt-pop Scale Benchmark',
      'Scale verified : 120 services x 500 = 60000 cdn files (60012 tracked) | git fast-import=',
      'midx=VERIFIED (',
      ') commitGraph=VERIFIED (',
      '| 2 worktrees (main, wt-pop) | tsconfigs=120 (no root) | layers=120 (7200000 pairs)',
      'Shared state.db: repoHash=',
      '| dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      'ms base, ',
      'ms budget) | ENOBUFS=0',
      '< 3000ms on 60,000 packed files) | atomicCatFileRollback=PASS (',
      ', leftovers=0)',
      '[Stage 2] 120-Package allMode (120/120 tsconfigs!) + 60,000-File tscRepoDigest Cold vs Cached + 7,200,000-Pair arch-fitness (Packed HEAD Fast-Path)',
      'allMode 120-pkg: detectNativeAnalyzers(mainRepo, []) discovered 120/120 tsconfigs (wt=120/120,',
      '| dirty=3/3 [svc-001, svc-060, svc-120] | caught TS2322 in cdn/svc-120/src/index.ts (',
      '60k tscDigest  : cold=',
      '(3x tsc parallel) -> cached=',
      '(0x tsc, 60,000-file packed digest) | speedup=',
      'Arch-fitness60k: packedHeadFastPath(main&wt)=VERIFIED | incremental(3 files) main=',
      '| full-repo(60,000 files x 120 layers = 7,200,000 pairs) main=',
      '| multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT',
      'Arch mem watch : rssBefore=',
      '(7,200,000 pairs via packed HEAD git grep fast-path, no materialized matrix)',
      '[Stage 3] Dual-Worktree 60k Execution (Main T3 node --test V8 100% + wt-pop T2 Go go test -json + Python unittest) + 60k Non-Destructive Crash Recovery',
      'Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) | multi-line upward import=CAUGHT(ORACLE_FAILED) -> cleaned -> u-s1-svc001=done',
      'wt-pop Go      : built-in runOracleInPlace (cwd=services/pop-router-go) | go test -json ./... | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
      'wt-pop Py      : built-in runOracleInPlace (cwd=services/cache-qos-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0 | customVerifiers=0',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=1) | canonical=cdn/svc-120/src/unit.mjs | customVerifiers=0',
      'Dual 60k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=',
      'IDLE/completed) + wt-pop=T2(2/2 units, 2/2 oracles, IDLE/completed) | falseTamperCount=0 | debtIsolated=true',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=cdn/svc-119/src/unit.mjs | wipPreserved=notes/global-cdn-noc-wip.txt | HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   : main=',
      'VALID) | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested cdn/svc-120/src/ (Both Main & wt-pop!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
      'Deep CLI check : cwd=cdn/svc-120/src (main & wt-pop) | exit=0 | zero node:sqlite |',
      '| PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-pop=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)',
      'Deep CLI export: main=4/4 units & oracles (VALID) | wt-pop=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents',
      'Curia strict   : exit=0 | main-repo=0warn, wt-pop=0warn | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true | midxIntact=true | commitGraphIntact=true | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=',
      'Summary        : PASS in ',
      '120 svcs/60000 files/7200000 layer-pairs/git fast-import+gc+midx+commit-graph packed/2 worktrees',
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
    expect(scanMainMs).toBeLessThan(evalMachineBudget(150));
    expect(scanWtMs).toBeGreaterThan(0);
    expect(scanWtMs).toBeLessThan(evalMachineBudget(150));

    const dirtyMatch = /O\(dirty\) bench\s+:\s+median=([\d.]+)ms \| max=[\d.]+ms \| cold=[\d.]+ms \| wt=([\d.]+)ms/.exec(out);
    expect(dirtyMatch).toBeTruthy();
    const medianDirtyMs = Number(dirtyMatch![1]);
    const wtDirtyMs = Number(dirtyMatch![2]);
    expect(Number.isFinite(medianDirtyMs) && Number.isFinite(wtDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(3000));
    expect(wtDirtyMs).toBeGreaterThan(0);
    expect(wtDirtyMs).toBeLessThan(evalPerfBudget(3000));

    const tscMatch = /60k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const archIncMatch = /incremental\(3 files\) main=([\d.]+)ms wt=([\d.]+)ms/.exec(out);
    expect(archIncMatch).toBeTruthy();
    expect(Number(archIncMatch![1])).toBeGreaterThan(0);
    expect(Number(archIncMatch![2])).toBeGreaterThan(0);

    const archMatch = /full-repo\(60,000 files x 120 layers = 7,200,000 pairs\) main=([\d.]+)ms wt=([\d.]+)ms/.exec(out);
    expect(archMatch).toBeTruthy();
    expect(Number(archMatch![1])).toBeGreaterThan(0);
    expect(Number(archMatch![2])).toBeGreaterThan(0);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(298));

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
  }, Math.round(harnessBudget(300000)));
});