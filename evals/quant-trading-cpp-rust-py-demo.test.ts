import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-quant-trading-cpp-rust-py-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_FIX_API_KEY = ['sk', 'proj', 'QuantFixOrderRouterKey49081726'].join('-');
const SYNTH_VENUE_TOKEN = ['ghp', 'QuantVenueDropCopyToken49081726'].join('_');

describe('examples/run-quant-trading-cpp-rust-py-demo.mjs Large-Project Demo #49 (2,200-File Low-Latency Quantitative Trading Monorepo: C++20 Orderbook + Real Rust cargo-json Matching Engine + Real Python Backtester unittest + TS Project-References Risk Dashboard With In-Memory VFS createSolutionBuilder ZERO-DISK-EMIT Proof + git rm --cached & git mv Cross-Lease Rollback Proof)', () => {
  it('runs all 4 live stages end-to-end within 130s CI timeout with zero TS disk emit, Wave 84 rollback/rename proofs, 4-language built-in verification, zero temp leakage, and zero secret leaks', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-quant49-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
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
        'Large-Project Demo #49: 2,200-File Low-Latency Quantitative Trading Monorepo (C++20 Orderbook + Real Rust cargo-json Matching Engine + Real Python Backtester unittest + TS Project-References Risk Dashboard With In-Memory VFS createSolutionBuilder ZERO-DISK-EMIT Proof + git rm --cached & git mv Cross-Lease Rollback Proof)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 2,200-File Quant Boot + Wave 84 In-Memory VFS TS Solution Builder ZERO-DISK-EMIT Proof (W83-01)',
        'tracked files (>= 2200) |',
        'W83-01 VFS TSC : noOutDir(packages/pricing -> packages/risk-ui) | runner=node-VFS-createSolutionBuilder | emittedOnDisk=0 | gitStatus=CLEAN | crossRefTS2322=CAUGHT(api+cli) | fixed=PASS(api+cli)',
        '[Stage 2] Wave 84 git rm --cached (W83-02) + git mv <locked> <allowed> (GIT_MV_CROSS_LEASE_ORPHAN_DEST) + git mv Security-Guard Rename (DIFF_GUARD_RENAME_FROM_SECURITY_BYPASS)',
        'W83-02 rmCache : git rm --cached (locked+clean) -> BLOCKED+ROLLBACK(engine+host) | filesIntact=2/2 | gitStatus=CLEAN',
        'Cross-lease mv : git mv <locked> <allowed> -> BLOCKED(R2_RENAME_DEST)+ROLLBACK(engine+host) | lockedRestored=true | orphanDestDeleted=true | gitStatus=CLEAN',
        'SecRenameGuard : git mv risk-auth -> execution (stripped guard) -> CAUGHT(SECURITY_GUARD_REGRESSION via api+cli+customGlob) | cleanR100=PASS(0 FP)',
        '[Stage 3] 4-Language Built-In Verification (C++20 Orderbook + Real Rust cargo-json Matching Engine + Real Python unittest Backtester + TS node --test V8 100%, 0 custom verifiers) -> P1-P4 Closeout',
        'Runner #1 (C++): l2_orderbook.hpp | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3,',
        'Runner #2 (Rs) : built-in runOracleInPlace (cwd=engines/matching-rs) | cargo-json |',
        '| RED -> GREEN(passed=3, targetInRepo=0) | customVerifiers=0',
        'Runner #3 (Py) : built-in runOracleInPlace (cwd=research/backtester-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'Runner #4 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% + VFS-tsc(emitted=0) | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=1) | customVerifiers=0',
        'P1-P4 closeout : wf-final-100pct-quant-49 attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        '[Stage 4] Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
        'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest+VFS-tsc(emitted=0): PASS',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
        'CLI export     : exit=0 | eventChainValid=true | units=4/4 | oracles=4/4 | curia=repoRoot/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | mainHEAD=UNMOVED | exposedBugs=',
        'Summary        : PASS in ',
        '| W83-01 VFS-tsc(0 emit)=PASS | W83-02+CrossLeaseMv+SecRename=PASS | 4-Lang(C++20/Rust/Py/TS V8 100%)=PASS | Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }

      // Synthetic secrets must NEVER leak into stdout/stderr
      expect(out).not.toContain(SYNTH_FIX_API_KEY);
      expect(out).not.toContain(SYNTH_VENUE_TOKEN);
      expect(err).not.toContain(SYNTH_FIX_API_KEY);
      expect(err).not.toContain(SYNTH_VENUE_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(2200);

      const medianDirtyMs = Number(/O\(dirty\) median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(125));

      const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempRepo = /Temp Repo Root\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempBase).toBeTruthy();
      expect(tempRepo).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempBase!)).toBe(false);
      expect(existsSync(tempRepo!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(130000)));
});
