import { execFile } from 'node:child_process';
import { parseAnalyzersSummary } from '../examples/lib/cli-check-output.mjs';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-rebase-rerere-recovery-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_ORDER_API_KEY = ['sk', 'proj', 'TradingOrderRoutingKey55081726'].join('-');
const SYNTH_RISK_TOKEN = ['ghp', 'TradingRiskMarginToken55081726'].join('_');

describe('examples/run-rebase-rerere-recovery-demo.mjs Large-Project Demo #55 (3,000-File Trading Platform Mid-Rebase + rerere + Cherry-Pick Conflict Recovery: real git rebase stops on unmerged UU, control-plane/snapshot/CLI mid-rebase characterization, UU rollback WATCH fail-closed preserves resolution, rerere resolve + replay, cherry-pick conflict + CHERRY_PICK_HEAD cleanup, then post-recovery T2 run with 3 real built-in oracles + locked-test rollback + non-destructive crash recovery + CLI export --curia + check-docs --strict 0 warnings)', () => {
  it('runs all 4 live stages end-to-end within 130s CI timeout with 3,000+ files / 20 commits, zero temp leakage, zero secret leaks, and the mid-rebase UU-rollback fail-closed fix verified', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-rebase55-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(128000)),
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
        'Large-Project Demo #55: 3,000-File Trading Platform Mid-Rebase + rerere + Cherry-Pick Conflict Recovery',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] Real git rebase main STOPS on conflict (rebase-merge + unmerged UU) + control-plane/snapshot/CLI characterization + UU rollback WATCH',
        'tracked files (>= 3000) | commits=20 |',
        'Mid-rebase     : rebase-merge=PRESENT | UU=services/orders-ts/src/policy.ts | conflictMarkers=PRESENT | gitRebaseExit=1',
        'Control plane  : verifyGitControlPlane mid-rebase ok=true | digestMovedVsBranch=true (detached HEAD) | noCrash=true',
        'PreDispatch    : capturePreDispatchSnapshot mid-rebase ok=true | dirtyPaths=1',
        'CLI mid-rebase : check exit=1 (noCrash=true) | status exit=0 IDLE=true',
        'UU watch SAFE  : out-of-lease rollback=1 path(s) | unmergedUU=PRESERVED | conflictMarkers=PRESERVED | rebase-merge=INTACT',
        'UU watch DANGER: humanResolutionOutOfLease -> reconcile ok=false code=FIREWALL_BLOCKED | rolledBackPolicy=false | resolution=PRESERVED | stagedBefore=true',
        'UU watch EVID  : stagesCollapsed=false | conflictMarkersRestored=false |',
        'Rebase abort   : rebase-merge=REMOVED | HEAD=featureOrig | worktree=CLEAN',
        '[Stage 2] git rerere enabled: resolve conflict + git rebase --continue + reset/re-rebase to verify rerere REPLAY',
        'rerere resolve : conflict -> RESOLVED(MAIN_FIFO_PRO_RATA) | rebase--continue=OK |',
        'rr-cache=1 entry(s)',
        'rerere REPLAY  : reset->featureOrig + re-rebase | autoResolved=true | neededContinue=true |',
        'resolution=IDENTICAL',
        '[Stage 3] git cherry-pick hotfix -> conflict -> resolve -> git cherry-pick --continue + CHERRY_PICK_HEAD cleanup',
        '-> CONFLICT | CHERRY_PICK_HEAD=PRESENT | UU=services/orders-ts/src/policy.ts',
        'cherry resolve : RESOLVED(HOTFIX_FIFO_PRO_RATA) | cherry-pick--continue=OK | CHERRY_PICK_HEAD=CLEANED |',
        '[Stage 4] Post-recovery T2 run: 3 real built-in oracles (TS vitest / Go go test -json / Py unittest) + locked-test rollback + crash recovery + CLI check/export --curia + check-docs --strict',
        'Locked-test RB : tamper lockedTest+outOfLease -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2 | gitStatus=CLEAN',
        'Crash recovery : crashRef=refs/berrycode/crash/',
        '| staleLock=CLEARED | managedRestored=1 | wipPreserved=1 | HEAD=UNMOVED | run=EXECUTING',
        'Runner #1 (TS) : orders matching | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #2 (Go) : built-in runOracleInPlace (cwd=services/risk-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=4) | customVerifiers=0',
        'Runner #3 (Py) : built-in runOracleInPlace (cwd=services/pricing-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'T2 closeout    : state=IDLE/completed | units=3/3 | oracles=3/3 |',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=work/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | CHERRY_PICK_HEAD=absent | rebase=absent | UU=0 | exposedBugs=',
        'Summary        : PASS in ',
        'rerere(resolve+replay)=PASS | cherryPick(conflict+cleanup)=PASS | T2(3-Lang+lockedRB+crashRecovery)=PASS | Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }

    // The `CLI check` summary row is derived (exit=, diff-guard=, findings= and the analyzers= verdict
    // all parsed out of the report). Parse it back instead of matching a hand-written sentence: it must
    // report exit 0, a passing diff-guard, a green analyzers leg and the report's own findings count.
    const checkRow = /^CLI check      : (exit=\d+) — diff-guard=(PASS|FAIL) \| analyzers=(ok|FAIL) \| findings=(\d+)$/m.exec(out);
    expect(checkRow, `CLI check row must stay derived (no hand-written analyzer set):\n${out}`).toBeTruthy();
    expect([checkRow![1], checkRow![2], checkRow![3]]).toEqual(['exit=0', 'PASS', 'ok']);
    expect(Number(checkRow![4])).toBeGreaterThanOrEqual(0);
    // The post-export re-check row is derived from its own report; cross-check what it claims:
    // a `curia-docs ran` claim must correspond to the report, never to a hand-written sentence.
    const reCheckRow = /^CLI re-check   : (exit=\d+) \| (.*) \(exported \.agents notes strict-clean\)$/m.exec(out);
    expect(reCheckRow, `CLI re-check row must stay derived:\n${out}`).toBeTruthy();
    expect(reCheckRow![1]).toBe('exit=0');
    expect(reCheckRow![2], `row must be one coherent claim:\n${out}`).toMatch(/^(curia-docs ran|curia-docs (SKIPPED|not selected))/);
    // Cross-check the claim against the analyzers summary the demo printed for that report.
    const analyzersSummary = /^analyzers=\[[^\]]*\] \| findings=\d+ \| ([^\n]+)$/m.exec(out)?.[1] ?? '';
    const summaryPairs = parseAnalyzersSummary(analyzersSummary);
    if (summaryPairs.length > 0) {
      const claimed = { ran: 'ran', SKIPPED: 'SKIPPED(did not run)' }[summaryPairs[0]?.[1] as string] ?? 'not selected on this host';
      expect(reCheckRow![2]).toBe(`curia-docs ${claimed}`);
    }

      // Synthetic secrets must NEVER leak into stdout/stderr
      expect(out).not.toContain(SYNTH_ORDER_API_KEY);
      expect(out).not.toContain(SYNTH_RISK_TOKEN);
      expect(err).not.toContain(SYNTH_ORDER_API_KEY);
      expect(err).not.toContain(SYNTH_RISK_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(3000);

      const commitCount = Number(/commits=(\d+)/.exec(out)?.[1]);
      expect(commitCount).toBe(20);

      // The mid-rebase UU-rollback bug is FIXED: the resolution must be preserved
      // fail-closed, so zero exposed bugs and no EXPOSED_BUG line may remain.
      const exposedCount = Number(/Summary\s+:[^\n]*exposedBugs=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(exposedCount)).toBe(true);
      expect(exposedCount).toBe(0);
      expect(out.split('\n').filter((l) => l.startsWith('EXPOSED_BUG    : '))).toHaveLength(0);
      expect(out).toContain('UUwatch=PRESERVED');

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(128));

      const tempRoot = /Temp Root Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempWorkRepo = /Temp Work Repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempRoot).toBeTruthy();
      expect(tempWorkRepo).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempRoot!)).toBe(false);
      expect(existsSync(tempWorkRepo!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(130000)));
});