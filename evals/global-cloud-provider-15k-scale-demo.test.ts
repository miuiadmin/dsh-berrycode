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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-global-cloud-provider-15k-scale-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-cloud-15k-demo-');

describe('examples/run-global-cloud-provider-15k-scale-demo.mjs Large-Project Demo #33 (15,000-File 30-Service Global Cloud Provider Control Plane + 450,000 Layer-File Pairs + 2 Real 160000 Submodules + Real Linked git worktree + 5 Languages)', () => {
  it('runs all 4 live stages end-to-end at 15,000-file dual-worktree scale within 150s CI timeout with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], { cwd: REPO_ROOT, encoding: 'utf8', timeout: Math.round(harnessBudget(145000)), maxBuffer: 16 * 1024 * 1024 });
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
      'Large-Project Demo #33: 15,000-File 30-Service Global Cloud Provider Control Plane (450,000 Layer-File Pairs + 2 Real 160000 Submodules + Real Linked git worktree + 5 Languages)',
      '[Stage 1] 15,000-File + 2-Submodule (160000) + Linked Worktree Scale Benchmark & W77-3 Verification',
      'Scale verified : 30 services x 500 = 15000 cloud files (15022 tracked) | git fast-import=',
      '| 2 submodules (160000: iam-spec, kms-spec) | 2 worktrees (main, wt-canary) | 5 languages | tsconfigs=30 (no root) | layers=30 (450000 pairs)',
      'Shared state.db: repoHash=',
      '| dualWorktreeIdentical=true | .dshInCheckouts=0',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      '(< 500ms) | ENOBUFS=0',
      'W77-3 Submodule: main(initialized)=CLEAN | wt-canary(uninitialized)=CLEAN (0 false .M) | forgedGitdirRollback=PASS (mainSubmodule=UNTOUCHED)',
      '(< 1200ms on 15,000 files) | firewallRollback=PASS',
      '[Stage 2] 30-Package allMode (30/30 tsconfigs!) + 15,000-File tscRepoDigest Cold vs Cached + 450,000-Pair arch-fitness',
      'allMode 30-pkg : detectNativeAnalyzers(mainRepo, []) discovered 30/30 tsconfigs (wt=30/30, 0 submodule leaks,',
      '| dirty=3/3 [svc-01, svc-15, svc-30] | caught TS2322 in cloud/svc-30/src/index.ts (',
      '15k tscDigest  : cold=',
      '(3x tsc parallel) -> cached=',
      '(0x tsc, 15,000-file + 2-submodule digest) | speedup=',
      'Arch-fitness15k: incremental(3 files)=',
      '| full-repo(15,000 files x 30 layers = 450,000 pairs) main=',
      '| multi-line import=CAUGHT(inc+full) | dynamic-multiline=CAUGHT',
      '[Stage 3] Concurrent Main-Repo T3 + Linked Worktree wt-canary T2 (Go + Python + Rust cargo-json + TS V8 100% + C++) + 15k Crash Recovery',
      'C++ diff-guard : packet_router.hpp /* */ comments=PASS (0 false positives) | dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) -> cleaned -> u-s1-cpp=done',
      'wt-canary Go   : built-in runOracleInPlace (cwd=services/scheduler-go) | go test -json ./... | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
      'wt-canary Py   : built-in runOracleInPlace (cwd=services/iam-policy-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0 | customVerifiers=0',
      'main-repo Rust : built-in runOracleInPlace (cwd=services/kms-crypto-rs) | cargo-json |',
      '| passed=2 | customVerifiers=0',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=1) | canonical=cloud/svc-30/src/unit.mjs | customVerifiers=0',
      'Dual 15k runs  : main=T3(2 slices, 6/6 units, 6/6 oracles, catalog=',
      'IDLE/completed) + wt-canary=T2(2/2 units, 2/2 oracles, IDLE/completed) | falseTamperCount=0 | debtIsolated=true',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=cloud/svc-15/src/unit.mjs | wipPreserved=notes/cloud-ops-wip.txt | HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   : main=',
      'VALID) | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested cloud/svc-30/src/ (Both Main & wt-canary!) + Curia Strict (0 warnings) + Submodule & Worktree Purity Audit',
      'Deep CLI check : cwd=cloud/svc-30/src (main & wt-canary) | exit=0 | zero node:sqlite |',
      '| PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-canary=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)',
      'Deep CLI export: main=6/6 units & oracles (VALID) | wt-canary=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents',
      'Curia strict   : exit=0 | main-repo=0warn, wt-canary=0warn | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | rustTargetInRepo=0 | submodules(main=pinned+clean, wt=uninit+clean) | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=',
      'Summary        : PASS in ',
      '30 svcs/15000 files/450000 layer-pairs/2 submodules/2 worktrees/5 langs',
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
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1200));
    expect(wtDirtyMs).toBeGreaterThan(0);
    expect(wtDirtyMs).toBeLessThan(evalPerfBudget(1200));

    const tscMatch = /15k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const archMatch = /full-repo\(15,000 files x 30 layers = 450,000 pairs\) main=([\d.]+)ms wt=([\d.]+)ms/.exec(out);
    expect(archMatch).toBeTruthy();
    expect(Number(archMatch![1])).toBeGreaterThan(0);
    expect(Number(archMatch![2])).toBeGreaterThan(0);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(145));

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
  }, Math.round(harnessBudget(150000)));
});
