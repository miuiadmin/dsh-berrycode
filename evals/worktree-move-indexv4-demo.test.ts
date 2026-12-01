import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { perfBudget as evalPerfBudget } from '../examples/perf-budget.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-worktree-move-indexv4-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-worktree-move-indexv4-demo-');

describe('examples/run-worktree-move-indexv4-demo.mjs Large-Project Demo #64 (5,000-File Logistics TMS — git worktree move/repair/lock + Index v4 / untrackedCache / manyFiles / splitIndex)', () => {
  it('runs all 4 live stages end-to-end (index v4+split safe fallback + upstream skipHash corruption characterization + O(dirty) byte-exact rollback + hostile downgrade probes, locked worktree move/repair with CLI re-key bridge, .git corruption caught pre-repair, 3-language T2 closeout, Curia strict) within 150s with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 145_000,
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
      'Large-Project Demo #64: 5,000-File Logistics TMS — git worktree move/repair/lock + Index v4 / untrackedCache / manyFiles / splitIndex',
      'files / 25 commits via fast-import',
      '[Stage 1] Index v4 + core.untrackedCache + feature.manyFiles + splitIndex (scanIndexClean safe fallback, O(dirty) byte-exact rollback, hostile mid-dispatch downgrade)',
      'Index baseline : v2 fastPath=true',
      'manyFiles as-is: sharedindex.0000...0000 (skipHash zero trailer) | ls-files paths=CORRUPTED | controlPlane=PASS(fallback trusts git) | status=',
      '| flagMark=REFUSED | UPSTREAM-BUG(git 2.54.0)',
      'v4+untrackedCache: ver=4 UNTR=present link=present (skipHash=false recovery) | fastPath=false(version-gate, safe ls-files fallback) | controlPlane=PASS | dirty=0',
      'skipHash trailer: v2 zero-trailer fastPath=false(checksum gate, safe fallback) | controlPlane=PASS | restored skipHash=false',
      'splitIndex     : sharedIndex=real-OID link=present | fastPath=false(link ext, safe fallback) | controlPlane=PASS | hiddenFlagProbe=DETECTED(fail-closed)',
      'O(dirty) rb    : dirty=1 | changed=1 | rolledBack=1 byteExact=true | wipPreserved=true | index=v4+split',
      'v2+UNTR        : fastPath=true (untrackedCache extension bytes parse clean on v2)',
      'Downgrade probe: v4+split -> v2 mid-dispatch | digest=STABLE | formatOnlyDetected=false (encoding outside digest, by design) | hiddenFlagVariant=DETECTED(CONTROL_PLANE_TAMPERED)',
      '[Stage 2] git worktree lock + move + repair (store keyed by OLD path, shared state.db, gitdir backpointer, locked remove refused)',
      'Worktree lock  : locked=true | removeLocked=REFUSED | moveLocked=REFUSED | unlock+move=OK',
      'Move mechanics : adminDir=wt-tms-old (kept) | dotGitFile=UNCHANGED | gitdirBackpointer=REPAIRED->moved | repairNoop=OK | worktreeList=movedPath',
      'State identity : sameStateDb=true repoHash=',
      '| stores[oldPath]=present stores[newPath]=absent(pre-rebind) | dbRowWorkspaceRoot=oldPath(CLI-refused; writable-host re-keyed)',
      'CLI from moved : check=PASS(zero node:sqlite) | status=REFUSED(read-only CLI cannot re-key; writable host re-keyed the runs row) | hostBoundStatus=ACTIVE | crossMoveReconcile=PASS(0 changes, digest STABLE)',
      'Rebind recovery: clearSessionRun+latch(newPath)+stores.set | hostStatus=ACTIVE | runWorkspaceRootRow=movedPath (writable-host re-key)',
      '[Stage 3] Manual .git file corruption + git worktree repair (control-plane pre-repair detection)',
      'Corruption     : inspectGitHead=INVALID(Invalid .git gitdir pointer) | controlPlane=FAIL(pre-repair) | snapshot=THROWS | berryStep=CONTROL_PLANE_TAMPERED(breaker->PAUSED) | CLIcheck=non-git-degraded | CLIstatus=IDLE(no active run)',
      'Repair         : git worktree repair (from main) | dotGitFile=RESTORED byteExact | controlPlane=PASS | digest=preCorruptionBaseline | backpointer=INTACT',
      'Resume         : breaker PAUSED -> /berry resume -> EXECUTING (control plane repaired, moved path)',
      '[Stage 4] T2 Closeout (tms-ts vitest / route-go go test -json / fleet-py unittest, dynamic-secret SECRET_EXPOSURE caught, 0 custom verifiers) + CLI check/status/export --curia + check-docs --strict (0 warnings) + Purity/Cleanup Audit',
      'Runner #1 (TS) : tms-ts intermodal dispatch | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
      'Runner #2 (Go) : route-go fuel/reserve planner | built-in runOracleInPlace (cwd=services/route-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=4) | customVerifiers=0',
      'Runner #3 (Py) : fleet-py maintenance screener | built-in runOracleInPlace (cwd=services/fleet-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
      'T2 closeout    : state=IDLE/completed | units=3/3 | oracles=3/3 | events=',
      '(chain=VALID) | PRAGMA integrity_check=ok | customVerifiers=0 | wtIndex=v4+split survived',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
      'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=moved-wt/.agents | secretLeaks=0',
      'Curia strict   : exit=0 | moved-wt=0warn | 告警 0 条',
      'CLI re-check   : exit=0 | curia-docs analyzer=PASS (exported .agents notes strict-clean)',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | worktreePruned=true (2->1) | wtMetaLeftovers=0 | mainHEAD=seedTip | exposedBugs=1',
      'Summary        : PASS in ',
    ]) {
      expect(out).toContain(marker);
    }

    // Seeded scale: >= 5,000 files / exactly 25 commits.
    const seedMatch = /Seed\s+:\s+(\d+) files \/ (\d+) commits via fast-import/.exec(out);
    expect(seedMatch).toBeTruthy();
    expect(Number(seedMatch![1])).toBeGreaterThanOrEqual(5000);
    expect(Number(seedMatch![2])).toBe(25);

    // The verbatim manyFiles+split combination must expose the upstream git bug
    // at full scale, in one of its two honest platform outcomes:
    //   (a) macOS: git status exits 0 and enumerates >= 5,000 phantom untracked;
    //   (b) Linux git 2.54: git aborts (wt-status BUG) and the engine fails closed
    //       with a governed FIREWALL_BLOCKED "git status unavailable" outcome.
    const phantomMatch = /status=PHANTOM\(phantomDirty=(\d+)\)/.exec(out);
    const governedMatch = /status=GOVERNED_FAIL_CLOSED\(violationCode=FIREWALL_BLOCKED, git status unavailable\)/.exec(out);
    expect(phantomMatch || governedMatch, 'expected one honest upstream-bug outcome (phantom enumeration OR governed fail-closed)').toBeTruthy();
    if (phantomMatch) expect(Number(phantomMatch[1])).toBeGreaterThanOrEqual(5000);
    expect(out).toContain('| flagMark=REFUSED | UPSTREAM-BUG(git 2.54.0)');

    // One REAL exposed bug, honestly characterized (not fixed by this demo):
    //   UPSTREAM git 2.54.0 feature.manyFiles (index.skipHash) + split-index
    //   zero-OID shared base / v4 path corruption (engine fallback inherits it).
    // The former W89 EXPOSED-2 CLI worktree-move gap is FIXED by the re-key bridge
    // (characterized above as status=ACTIVE + dbRowWorkspaceRoot=movedPath).
    const bugCount = Number(/Purity audit[^\n]*exposedBugs=(\d+)/.exec(out)?.[1]);
    expect(bugCount).toBe(1);
    const bugLines = out.match(/^EXPOSED_BUG    :/gm)?.length ?? 0;
    expect(bugLines).toBe(1);
    expect(out).toMatch(/EXPOSED_BUG    : UPSTREAM git 2\.54\.0: feature\.manyFiles=true \(implicit index\.skipHash=true\) \+ git update-index --split-index/);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(150));

    const tempMain = /Temp Main repo\s*:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempMoved = /Temp Moved wt\s*:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s*:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempMain).toBeTruthy();
    expect(tempMoved).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempMain!)).toBe(false);
    expect(existsSync(tempMoved!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, 150_000);
});