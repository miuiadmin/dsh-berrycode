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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-global-social-graph-20k-scale-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-social-20k-demo-');

describe('examples/run-global-social-graph-20k-scale-demo.mjs Large-Project Demo #36 (20,000-File 40-Service Global Social Graph & Feed Monorepo + 800,000 Layer-File Pairs + Real git gc Packed Objects + Linked git worktree wt-feed)', () => {
  it('runs all 4 live stages end-to-end at 20,000-file packed dual-worktree scale within 180s CI timeout with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(175000)),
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

    // 定位：把真实子进程 stderr 尾部带进断言消息（否则超时/崩溃时分不清是 kill 还是断言）
    expect(status, `Demo exit=${status} stderr-tail:\n${(err || '').slice(-3000)}\nDemo stdout-tail:\n${(out || '').slice(-3000)}`).toBe(0);
    for (const marker of [
      'Large-Project Demo #36: 20,000-File 40-Service Global Social Graph & Feed Monorepo (800,000 Layer-File Pairs + Real git gc Packed Objects + Linked git worktree wt-feed)',
      '[Stage 1] 20,000-File git gc Packed Repo + Linked Worktree Scale Benchmark',
      'Scale verified : 40 services x 500 = 20000 graph files (20012 tracked) | git fast-import=',
      '| 2 worktrees (main, wt-feed) | tsconfigs=40 (no root) | layers=40 (800000 pairs)',
      'Shared state.db: repoHash=',
      '| dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      '(< 500ms) | ENOBUFS=0',
      '(< 1500ms on 20,000 packed files) | firewallRollback=PASS',
      '[Stage 2] 40-Package allMode (40/40 tsconfigs!) + 20,000-File tscRepoDigest Cold vs Cached + 800,000-Pair arch-fitness (Packed HEAD Fast-Path)',
      'allMode 40-pkg : detectNativeAnalyzers(mainRepo, []) discovered 40/40 tsconfigs (wt=40/40,',
      '| dirty=3/3 [svc-01, svc-20, svc-40] | caught TS2322 in graph/svc-40/src/index.ts (',
      '20k tscDigest  : cold=',
      '(3x tsc parallel) -> cached=',
      '(0x tsc, 20,000-file packed digest) | speedup=',
      'Arch-fitness20k: packedHeadFastPath(main&wt)=VERIFIED | incremental(3 files)=',
      '| full-repo(20,000 files x 40 layers = 800,000 pairs) main=',
      '| multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT',
      '[Stage 3] Dual-Worktree 20k Execution (Main T3 node --test V8 100% + wt-feed T2 Go go test -json + Python unittest) + 20k Non-Destructive Crash Recovery',
      'Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) | multi-line upward import=CAUGHT(ORACLE_FAILED) -> cleaned -> u-s1-svc01=done',
      'wt-feed Go     : built-in runOracleInPlace (cwd=services/feed-ranker-go) | go test -json ./... | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
      'wt-feed Py     : built-in runOracleInPlace (cwd=services/social-policy-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0 | customVerifiers=0',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=1) | canonical=graph/svc-40/src/unit.mjs | customVerifiers=0',
      'Dual 20k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=',
      'IDLE/completed) + wt-feed=T2(2/2 units, 2/2 oracles, IDLE/completed) | falseTamperCount=0 | debtIsolated=true',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=graph/svc-39/src/unit.mjs | wipPreserved=notes/feed-sre-wip.txt | HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   : main=',
      'VALID) | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested graph/svc-40/src/ (Both Main & wt-feed!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
      'Deep CLI check : cwd=graph/svc-40/src (main & wt-feed) | exit=0 | zero node:sqlite |',
      '| PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-feed=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)',
      'Deep CLI export: main=4/4 units & oracles (VALID) | wt-feed=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents',
      'Curia strict   : exit=0 | main-repo=0warn, wt-feed=0warn | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=',
      'Summary        : PASS in ',
      '40 svcs/20000 files/800000 layer-pairs/git gc packed/2 worktrees',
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
    expect(scanMainMs).toBeLessThan(evalMachineBudget(500));
    expect(scanWtMs).toBeGreaterThan(0);
    expect(scanWtMs).toBeLessThan(evalMachineBudget(500));

    const dirtyMatch = /O\(dirty\) bench\s+:\s+median=([\d.]+)ms \| max=[\d.]+ms \| cold=[\d.]+ms \| wt=([\d.]+)ms/.exec(out);
    expect(dirtyMatch).toBeTruthy();
    const medianDirtyMs = Number(dirtyMatch![1]);
    const wtDirtyMs = Number(dirtyMatch![2]);
    expect(Number.isFinite(medianDirtyMs) && Number.isFinite(wtDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1500));
    expect(wtDirtyMs).toBeGreaterThan(0);
    expect(wtDirtyMs).toBeLessThan(evalPerfBudget(1500));

    const tscMatch = /20k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const archMatch = /full-repo\(20,000 files x 40 layers = 800,000 pairs\) main=([\d.]+)ms wt=([\d.]+)ms/.exec(out);
    expect(archMatch).toBeTruthy();
    expect(Number(archMatch![1])).toBeGreaterThan(0);
    expect(Number(archMatch![2])).toBeGreaterThan(0);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(175));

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
  }, Math.round(harnessBudget(180000)));
});
