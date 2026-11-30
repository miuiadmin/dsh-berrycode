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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-stash-orphan-amend-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-stash-orphan-amend-demo-');

describe('examples/run-stash-orphan-amend-demo.mjs Large-Project Demo #61 (4,000-File Fintech Ledger — Deep git stash Stack + Orphan-Branch Worktree + Amend-Chain History Rewrite)', () => {
  it('runs all 4 live stages end-to-end (5-layer stash stack + pop-conflict characterization + crash-recovery stash preservation, orphan worktree, amend-chain + gc crash-ref pinning, 3-language T2 closeout, Curia strict) within 150s with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(145000)),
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
      'Large-Project Demo #61: 4,000-File Fintech Ledger — Deep git stash Stack + Orphan-Branch Worktree + Amend-Chain History Rewrite',
      'files / 20 commits via fast-import',
      '[Stage 1] Deep git stash Stack (5 nested -u layers, untracked+ignored) + refs/stash Concealment + Pop-Conflict Mid-State + Crash-Recovery Stash Preservation',
      'Stash stack    : 5 nested layers (1-4=-u leave ignored, 5=-u -a sweeps ignored) | refs/stash hiddenFromBranchList=true | hiddenFromCrashRefs=true | dirty=0 | controlPlane=PASS',
      'Pop conflict   : UU(3 stages)+AUTO_MERGE present | MERGE_HEAD=absent | stashKept=5 | engineMidConflict=FIREWALL_BLOCKED+PRESERVED (UU intact, W88 AUTO_MERGE gate) | stashUntouched=true',
      'Crash recovery : engineCrashRef=refs/berrycode/crash/',
      '| cliCrashRef=present | staleLock=CLEARED | managedRestored=1 | wipPreserved>=1 | briefing=REDACTED | stashUntouched=true (5 layers) | HEAD=UNMOVED',
      '[Stage 2] git checkout --orphan release-notes (unborn-like HEAD + existing objects) + CLI check/status + Engine Snapshot Characterization + Linked Worktree ON Orphan',
      'Orphan unborn  : headOid=null | controlPlane=PASS',
      '| snapshot+reconcile=PASS(0 changes) | mainObjectsExist=true | CLIcheck=PASS(W88 no empty-tree re-guard) | CLIstatus=IDLE',
      'Orphan worktree: orphanRoot=',
      '(no parent) | wt-release ON release-notes | commonDirIdentical=true | sharedStateDb repoHash=',
      '| clean=true | bornCLIcheck=PASS (unborn also PASS after W88)',
      '[Stage 3] 5x git commit --amend on main While T2 Active on wt-release (shared state.db) + baseCommitSha Resolvable + Cross-Worktree Control-Plane Stability + git gc --prune=now Crash-Ref Pinning',
      'Amend chain    : 5x --amend main',
      '| run=ACTIVE on wt-release | baseCommitSha=',
      'resolvable(tree=',
      '| crossWorktreeDigest=STABLE | reconcile=PASS(0 changes)',
      'gc pinning     : git gc --prune=now | crashRefs=3/3 alive (engine+CLI+host) | crashWipBytes=INTACT | baseCommitSha+preAmendHEAD=alive | danglingControl=PRUNED | stashUntouched=true (5 layers)',
      '[Stage 4] T2 Closeout (ledger-ts vitest / settle-go go test -json / audit-py unittest, dynamic-secret SECRET_EXPOSURE caught, 0 custom verifiers) + CLI check/status/export --curia + check-docs --strict (0 warnings) + Purity/Cleanup Audit',
      'Runner #1 (TS) : ledger-ts double-entry | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
      'Runner #2 (Go) : settle-go net settlement | built-in runOracleInPlace (cwd=services/settle-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=4) | customVerifiers=0',
      'Runner #3 (Py) : audit-py transaction screener | built-in runOracleInPlace (cwd=services/audit-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
      'T2 closeout    : state=IDLE/completed | units=3/3 | oracles=3/3 | events=',
      '(chain=VALID) | PRAGMA integrity_check=ok | customVerifiers=0',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=wt-release/.agents | secretLeaks=0',
      'Curia strict   : exit=0 | wt-release=0warn | 告警 0 条',
      'CLI re-check   : exit=0 | curia-docs analyzer=PASS (exported .agents notes strict-clean)',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | worktreePruned=true (2->1) | wtMetaLeftovers=0 | mainHEAD=amendedTip | stashLayers=5 | exposedBugs=0',
      'Summary        : PASS in ',
      '| stashStack=5 (refs/stash concealed, pop-conflict characterized, crash-recovery preserved) | orphanReleaseNotes+worktree=PASS | amendChain=5 (baseCommitSha resolvable, gc crash-ref pinning) | T2(3-Lang, 0 custom verifiers) | Curia 0 warnings | exposedBugs=0',
    ]) {
      expect(out).toContain(marker);
    }

    // Seeded scale: >= 4,000 files / exactly 20 commits.
    const seedMatch = /Seed\s+:\s+(\d+) files \/ (\d+) commits via fast-import/.exec(out);
    expect(seedMatch).toBeTruthy();
    expect(Number(seedMatch![1])).toBeGreaterThanOrEqual(4000);
    expect(Number(seedMatch![2])).toBe(20);

    // baseCommitSha tree stays fully resolvable after the amend storm.
    const baseTreeMatch = /baseCommitSha=[0-9a-f]+ resolvable\(tree=(\d+)\)/.exec(out);
    expect(baseTreeMatch).toBeTruthy();
    expect(Number(baseTreeMatch![1])).toBeGreaterThanOrEqual(4000);

    // W88: both formerly-exposed bugs (stash-pop gate + unborn CLI re-guard) are FIXED -> 0 exposed bugs.
    const bugCount = Number(/Purity audit[^\n]*exposedBugs=(\d+)/.exec(out)?.[1]);
    expect(bugCount).toBe(0);
    expect(out.match(/^EXPOSED_BUG    :/gm)?.length ?? 0).toBe(0);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(150));

    const tempMain = /Temp Main repo\s*:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempRelease = /Temp Release wt\s*:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s*:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempMain).toBeTruthy();
    expect(tempRelease).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempMain!)).toBe(false);
    expect(existsSync(tempRelease!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(150000)));
});