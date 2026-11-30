import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-enterprise-mono-sparse-worktree-demo.mjs');
const PKG_VERSION = (JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages/dsh-host/package.json'), 'utf8')) as { version: string }).version;

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-sparse-wt-demo-');

describe('examples/run-enterprise-mono-sparse-worktree-demo.mjs Large-Project Demo #41 (4,000-File Enterprise Mega-Repo + Dual Sparse Linked git worktrees + 2x 160000 Submodules + All 4 Plugins + Unpacked v0.1.6 .tgz Interop)', () => {
  it('runs all 4 live stages end-to-end across dual per-worktree sparse-checkout cones within 140s CI timeout with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(135000)),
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
      `Large-Project Demo #41: 4,000-File Enterprise Mega-Repo (Dual Linked git worktrees + Per-Worktree git sparse-checkout --cone + 2x 160000 Submodules + All 4 Plugins + Unpacked v${PKG_VERSION} .tgz Interop)`,
      '[Stage 1] 4,000-File Repo + Dual Linked Worktrees With Independent Per-Worktree git sparse-checkout --cone',
      'Scale verified : 4000 domain files (payments=600, risk=600, legacy=2800;',
      '+ 2x 160000 submodules (iso20022-spec, basel-rules)',
      'Sparse cones   : wt-payments=domains/payments(skip=',
      'onDisk=payments-only) | wt-risk=domains/risk(skip=',
      'onDisk=risk-only) | perWorktreeInfo=2/2',
      'Control plane  : main=PASS(',
      'wt-payments=PASS(',
      '0 false skip-worktree) | wt-risk=PASS(',
      '| inConeTamper(both)=CAUGHT',
      'O(dirty) bench : median=',
      '| lockedRollback=PASS | diffGuardSecret=CAUGHT',
      `[Stage 2] Unpacked Standalone dsh-berrycode-${PKG_VERSION}.tgz + berrycode-cli-${PKG_VERSION}.tgz + All 4 Plugins Concurrently Across Both Sparse Worktrees`,
      `Release unpack : dsh-berrycode-${PKG_VERSION}.tgz + berrycode-cli-${PKG_VERSION}.tgz (v${PKG_VERSION}) | SHA256=OK | node_modules=0 | symlinks=0 | runtimeDeps=0`,
      'Shared state.db: repoHash=',
      '| dualSparseIdentical=true | falseTamperCount=0 | debtIsolated=true (debt-pay-iso-cutover vs debt-risk-basel-floor)',
      `All 4 plugins  : dsh-berrycode(v${PKG_VERSION} .tgz) + cockpit(GET=200/POST=405/400, proxy=[getActiveRunSummary]) + parallel(dual sparse slots integrated:`,
      '+ mutator',
      'Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% |',
      'Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)',
      '[Stage 3] Real Go (go test -json) in wt-payments + Real Python (unittest) in wt-risk + Real TS (node --test) -> Dual P1-P4 Closeouts',
      'wt-payments Go : built-in runOracleInPlace (cwd=domains/payments/settlement-go) | go test -json ./... | RED(fail=3) -> GREEN(passed=3)',
      'wt-risk Python : built-in runOracleInPlace (cwd=domains/risk/scoring-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0',
      'Dual TS V8     : wt-payments(orc-pay-fee PASS, orc-pay-clearing V8=100%+Rung5) | wt-risk(orc-risk-exposure V8=100%+Rung5)',
      'Dual closeouts : wt-payments=T3(3/3 units, 3/3 oracles, IDLE/completed, chain=',
      'VALID) + wt-risk=T2(2/2 units, 2/2 oracles, IDLE/completed, chain=',
      '| PRAGMA integrity_check=ok',
      '[Stage 4] Unpacked CLI check / status / debt / export --json --curia Across Both Sparse Worktrees + Clean Pruning + check-docs.mjs --strict (0 warnings)',
      'Unpacked CLI   : check(exit=0, zero node:sqlite, PASS) | status(IDLE/completed) | debt(0 cross-leaks) | export(--json --curia VALID) across both sparse worktrees',
      'Curia strict   : exit=0 | main-repo=0warn, wt-payments=0warn, wt-risk=0warn | 告警 0 条',
      'Purity audit   : worktreePruned=true (remaining=1, .git/worktrees=0) | mainHEAD=UNTOUCHED | originHEAD=UNTOUCHED | 2x160000=INTACT | sqliteInRepo=0 | exposedBugs=',
      'Summary        : PASS in ',
      '4000 files (600 pay + 600 risk + 2800 legacy) + 2x 160000 submodules + 2 sparse linked worktrees',
      `unpacked v${PKG_VERSION} .tgz + 4/4 plugins | Go+Python+TS(100% V8 Rung-5) | Curia 0 warnings | zero repo pollution`,
    ]) {
      expect(out).toContain(marker);
    }

    const cpMatch = /Control plane\s+:\s+main=PASS\(([\d.]+)ms\) \| wt-payments=PASS\(([\d.]+)ms, 0 false skip-worktree\) \| wt-risk=PASS\(([\d.]+)ms, 0 false skip-worktree\)/.exec(out);
    expect(cpMatch).toBeTruthy();
    for (const rawMs of [cpMatch![1], cpMatch![2], cpMatch![3]]) {
      const ms = Number(rawMs);
      expect(Number.isFinite(ms) && ms > 0 && ms < 500).toBe(true);
    }

    const dirtyMatch = /O\(dirty\) bench\s+:\s+median=([\d.]+)ms \| max=([\d.]+)ms/.exec(out);
    expect(dirtyMatch).toBeTruthy();
    const medianDirtyMs = Number(dirtyMatch![1]);
    expect(Number.isFinite(medianDirtyMs) && medianDirtyMs > 0 && medianDirtyMs < 1500).toBe(true);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(135));

    for (const re of [
      /Temp Origin\s+:\s+(.+)/,
      /Temp Main repo\s+:\s+(.+)/,
      /Temp wt-pay\s+:\s+(.+)/,
      /Temp wt-risk\s+:\s+(.+)/,
      /External DSH\s+:\s+(.+)/,
    ]) {
      const p = re.exec(out)?.[1]?.trim();
      expect(p).toBeTruthy();
      expect(existsSync(p!)).toBe(false);
    }

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(140000)));
});
