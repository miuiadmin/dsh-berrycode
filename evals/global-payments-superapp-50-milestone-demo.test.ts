import { execFile, execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { recoverCrashNonDestructively } from '../packages/engines/src/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-global-payments-superapp-50-milestone-demo.mjs');
const PKG_VERSION = (JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages/dsh-host/package.json'), 'utf8')) as { version: string }).version;

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean on this file itself
const SYNTH_PSP_SECRET = ['sk', 'proj', 'SuperAppPspLiveKey5091827364'].join('-');
const SYNTH_SETTLE_TOKEN = ['ghp', 'SuperAppSettlementToken50918273'].join('_');

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'SuperApp Regression Bot',
      GIT_AUTHOR_EMAIL: 'superapp50@berrycode.local',
      GIT_COMMITTER_NAME: 'SuperApp Regression Bot',
      GIT_COMMITTER_EMAIL: 'superapp50@berrycode.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(30000)),
  }).trim();

describe('examples/run-global-payments-superapp-50-milestone-demo.mjs Large-Project Demo #50 (50th-Demo Grand Milestone: 4,500-File Global Payments SuperApp + T0->T1->T2->T3 + Dual Sparse Worktrees + 2x 160000 Submodules + All 4 Plugins + All 5 Circuit Breakers + SIGKILL Crash Recovery + Unpacked .tgz Interop)', () => {
  it('runs all 4 live stages end-to-end within 180s CI timeout with zero secret leaks and zero temp/worktree leakage', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-superapp50-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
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

      expect(status, `Demo stderr:\n${err}\nDemo stdout:\n${out}`).toBe(0);

      for (const marker of [
        `Large-Project Demo #50 (50th-Demo Grand Milestone): 4,500-File Global Payments SuperApp Monorepo (T0->T1->T2->T3 + Dual Sparse Linked git worktrees + 2x 160000 Submodules + All 4 Plugins + All 5 Circuit Breakers + SIGKILL Crash Recovery + Unpacked v${PKG_VERSION} .tgz Interop)`,
        `Loaded bundles : unpacked dsh-berrycode-${PKG_VERSION}.tgz lib/index.js + lib/client.js + berrycode-cli-${PKG_VERSION}.tgz lib/bin.js`,
        '[Stage 1] 4,500-File SuperApp Boot + Dual Sparse Worktrees + 2x 160000 Submodules + Unpacked .tgz Release',
        'Scale verified : 4500 domain files (wallet=900, fx=900, ledger=2700;',
        '+ 2x 160000 submodules (iso20022, pci-spec)',
        'Sparse cones   : wt-wallet=domains/wallet(skip=',
        'onDisk=wallet-only) | wt-fx=domains/fx(skip=',
        'onDisk=fx-only) | perWorktreeInfo=2/2',
        'Control plane  : main=PASS | wt-wallet=PASS | wt-fx=PASS | inConeTamper(both)=CAUGHT | submoduleDirty=0',
        'O(dirty) bench : median=',
        '| lockedRollback=PASS | diffGuardSecret=CAUGHT(2/2)',
        `Release unpack : dsh-berrycode-${PKG_VERSION}.tgz + berrycode-cli-${PKG_VERSION}.tgz (v${PKG_VERSION}) | SHA256=OK | node_modules=0 | symlinks=0 | runtimeDeps=0`,
        `All 4 plugins  : dsh-berrycode(unpacked v${PKG_VERSION} .tgz) + dsh-berrycode-mutator + dsh-berrycode-cockpit(GET=200, POST=405) + dsh-berrycode-parallel + client.js Dock`,
        '[Stage 2] Progressive T0 -> T1 -> T2 -> T3 + 5-Script Surrogate-Safe Byte-Cap + BUDGET/HOURS Breakers',
        'T0/T1 zero-tax : T0(median=',
        'capsule=0B, Dock=null, dbWrites=0) | T1(1-file edit=OK, R1+R3=BLOCKED, capsule=0B, Dock=null, dbWrites=0)',
        'T2 Deep-Track  : capsule=',
        '| tools=[berry_plan, berry_step] | Dock=Berry T2 -> RED -> GREEN(V8=100%) -> IDLE/completed(Dock=null)',
        'Capsule stress : 5-script x 20 pads | default<=260B(max=',
        ') verbose<=420B(max=',
        ') | loneSurrogates=0',
        'Breaker #1     : BUDGET_EXCEEDED (spend=$0.06 >= $0.05, tokens=3000, cockpit alert=PAUSED:BUDGET_EXCEEDED) -> /berry resume (EXECUTING)',
        'Breaker #2     : HOURS_EXCEEDED (elapsed=',
        'h >= 0.00001h, spend=$0.001 < $50) -> /berry resume (EXECUTING)',
        'T3 UltraCode   : Started T3 run run=',
        '| Dock=SCOPING -> preflight+clarify -> lock rev1 (EXECUTING) | shared state.db repoHash=',
        '[Stage 3] C5_DEADLOCK + maxFileLoc + REMEDIATION_LIMIT Breakers + Parallel Slot + Chained Mutator + Polyglot Oracles',
        'Breaker #3     : C5_DEADLOCK (6 consecutive R2_NON_GOAL blocks on domains/wallet/manifests/global-rails.json, file intact) -> /berry resume (EXECUTING)',
        'Breaker #4     : maxFileLoc upgrade_due (',
        ': 40 > 25 LOC, close=GUARD_BLOCKED) -> refactored 40 -> 16 LOC -> /berry retire-debt (retired)',
        'Breaker #5     : REMEDIATION_LIMIT_REACHED (round=2/3 duplicateGap=true) -> /berry amend + /berry resume replan -> rev=2 SCOPING (advisory A3, rounds=0)',
        'Parallel slot  : u-wallet-fee integrated commit=',
        '| worktree pruned | orc-wallet-fee=PASS',
        'Chained Mutator: weak test caught (surviving >= mutant) -> /berry amend -> GREEN(V8=100%, killed 1/1 mutants)',
        'wt-fx Go       : built-in go test -json (cwd=domains/fx/settlement-go) | RED(fail=',
        ') -> GREEN(passed=3)',
        'wt-fx Python   : built-in python3 -m unittest (cwd=domains/fx/scoring-py) | RED(fail=',
        ') -> GREEN(passed=3) | __pycache__=0',
        'Browser Dock   : SCOPING -> EXECUTING -> VERIFYING -> PAUSED (XSS/ANSI sanitized, live onAction pause/resume) -> ready for IDLE=null | cockpit proxy=[getActiveRunSummary]',
        '[Stage 4] SIGKILL Crash + Cold Unpacked Restart + P1-P4 Closeout + Unpacked CLI + Curia Strict (0 warnings)',
        'SIGKILL crash  : EXECUTING -> PAUSED -> EXECUTING | crashRef=refs/berrycode/crash/',
        '| index.lock=CLEARED | managedRestored=1 | humanWIP=PRESERVED | HEAD=UNCHANGED | briefing=',
        'B (redacted)',
        'P1-P4 Closeout : state=IDLE/completed | taskUnitsDone=5 | eventChain=',
        '/VALID | Dock=IDLE(null) | PRAGMA=ok',
        'CLI rollback   : wt-fx crashRef=refs/berrycode/crash/run-fx-probe/ isolated | HEAD=UNCHANGED | probeRestored=PASS',
        'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS (wt-wallet + wt-fx + main)',
        'CLI status     : exit=0 | IDLE | sentinel=PINNED@open (3 checkouts)',
        'CLI debt       : active=[upgrade_due]',
        '-> post-retire=No active debt ledger (3 checkouts)',
        'CLI export     : exit=0 | eventChainValid=true | wallet units=5/5 oracles=6 | fx units=2/2 | main units=1/1 | curia=.agents',
        'Curia strict   : exit=0 | wt-wallet=0warn, wt-fx=0warn, main-repo=0warn | 告警 0 条',
        'Purity audit   : worktreePruned=true (remaining=1, .git/worktrees=0) | 2x160000=INTACT | sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | PRAGMA=ok | leakedAuxDirs=0 | exposedBugs=0',
        'Summary        : PASS in ',
      ]) {
        expect(out).toContain(marker);
      }

      expect(out).not.toContain(SYNTH_PSP_SECRET);
      expect(out).not.toContain(SYNTH_SETTLE_TOKEN);
      expect(err).not.toContain(SYNTH_PSP_SECRET);
      expect(err).not.toContain(SYNTH_SETTLE_TOKEN);

      const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempBase).toBeTruthy();
      expect(existsSync(tempBase!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(180000)));

  it('regression(demo #50 exposed bug): crash snapshot + managed restore survive out-of-cone human WIP on a sparse linked worktree (git add --sparse)', async () => {
    // Before the fix, recoverCrashNonDestructively staged ALL dirty paths (incl. untracked WIP outside
    // the sparse cone) with `git add -A -- ...`, which exits 1 on sparse checkouts -> crashRef=null and
    // NO managed-file restore (silent loss of crash-snapshot protection). The `--sparse` flag fixes it.
    const root = mkdtempSync(join(tmpdir(), 'berry50-sparse-crash-regression-'));
    try {
      const repo = join(root, 'repo');
      const wt = join(root, 'wt');
      mkdirSync(join(repo, 'domains/wallet'), { recursive: true });
      mkdirSync(join(repo, 'domains/ledger'), { recursive: true });
      git(repo, ['init', '-q', '-b', 'main']);
      writeFileSync(join(repo, 'domains/wallet/a.mjs'), 'export const A = 1;\n', 'utf8');
      writeFileSync(join(repo, 'domains/ledger/b.mjs'), 'export const B = 1;\n', 'utf8');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'seed']);
      const headSha = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['worktree', 'add', '-q', '-b', 'feat/wt', wt]);
      git(wt, ['sparse-checkout', 'set', '--cone', 'domains/wallet']);
      expect(existsSync(join(wt, 'domains/ledger'))).toBe(false);

      // Managed in-cone corruption + untracked human WIP OUTSIDE the cone + stale index.lock
      writeFileSync(join(wt, 'domains/wallet/a.mjs'), 'export const CORRUPT = true;\n', 'utf8');
      mkdirSync(join(wt, 'docs'), { recursive: true });
      const wipBody = 'human ops memo outside the sparse cone\n';
      writeFileSync(join(wt, 'docs/wip.txt'), wipBody, 'utf8');
      const gitDir = resolve(wt, git(wt, ['rev-parse', '--git-dir']));
      const lockPath = join(gitDir, 'index.lock');
      writeFileSync(lockPath, 'pid=999999\n', 'utf8');
      const stale = new Date(Date.now() - 5 * 60_000);
      utimesSync(lockPath, stale, stale);

      const plan = await recoverCrashNonDestructively({
        repoRoot: wt,
        runId: 'run-regression-50',
        state: 'EXECUTING',
        activeUnitId: 'u-a',
        managedPaths: ['domains/wallet/a.mjs'],
      });

      expect(plan.crashRef, `crash snapshot must survive out-of-cone WIP: ${JSON.stringify(plan.briefing)}`).toMatch(
        /^refs\/berrycode\/crash\/run-regression-50\//,
      );
      expect(git(wt, ['rev-parse', '--verify', plan.crashRef!])).toMatch(/^[0-9a-f]{40}$/);
      expect(plan.restoredPaths).toContain('domains/wallet/a.mjs');
      expect(readFileSync(join(wt, 'domains/wallet/a.mjs'), 'utf8')).toBe('export const A = 1;\n');
      expect(readFileSync(join(wt, 'docs/wip.txt'), 'utf8')).toBe(wipBody);
      expect(plan.preservedWipPaths).toContain('docs/wip.txt');
      expect(existsSync(lockPath)).toBe(false);
      expect(git(wt, ['rev-parse', 'HEAD'])).toBe(headSha);
      expect(plan.clearedLocks.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(30000)));
});