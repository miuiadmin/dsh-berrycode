import { execFile } from 'node:child_process';
import { parseAnalyzersSummary } from '../examples/lib/cli-check-output.mjs';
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
    // World detection (W115): the same upstream git can enumerate phantom paths, abort, or lose index
    // entries. Which world ran decides which exact rows the demo must print below.
    const world = /world=(CORRUPTED\(upstream loses paths\)|HEALTHY\(upstream enumerates all\))/.exec(out);
    expect(world, 'the demo must log which upstream world it measured').toBeTruthy();
    const phantomMatch = /status=PHANTOM\(phantomDirty=(\d+)\)/.exec(out);
    // 受治理失败关闭（方案 B）：唯一被接受的损坏世界收场。index-unreadable 由 split 判据给出，其余 status 失败仍须带码。
    const governedMatch = /status=GOVERNED_FAIL_CLOSED\(violationCode=FIREWALL_BLOCKED, (index-unreadable|git status unavailable)\)/.exec(out);
    const indexUnreadableMatch = /status=GOVERNED_FAIL_CLOSED\(violationCode=FIREWALL_BLOCKED, index-unreadable\)/.exec(out);
    const corrupted = world![1]!.startsWith('CORRUPTED');
    for (const marker of [
      'Large-Project Demo #64: 5,000-File Logistics TMS — git worktree move/repair/lock + Index v4 / untrackedCache / manyFiles / splitIndex',
      'files / 25 commits via fast-import',
      '[Stage 1] Index v4 + core.untrackedCache + feature.manyFiles + splitIndex (scanIndexClean safe fallback, O(dirty) byte-exact rollback, hostile mid-dispatch downgrade)',
      'Index baseline : v2 fastPath=true',
      // W115：上游该 bug 的存在与否由运行环境决定（同一个 git 2.56.1 在不同 CI 运行里
      // 既有损坏枚举也有健康枚举），因此这里只钉「两个世界都必须成立的契约」，
      // 世界专属的细节由下面的分支断言覆盖。
      '[Stage 1] Index v4 + core.untrackedCache + feature.manyFiles + splitIndex',
      'v4+untrackedCache: ver=4 UNTR=present link=present (skipHash=false recovery) | fastPath=false(version-gate, safe ls-files fallback) | controlPlane=PASS | dirty=0',
      corrupted && indexUnreadableMatch
        ? 'skipHash trailer: v2 zero-trailer fastPath=false(checksum gate, safe fallback) | controlPlane=PASS | restored skipHash=false (probes on rebuilt enumerable index)'
        : 'skipHash trailer: v2 zero-trailer fastPath=false(checksum gate, safe fallback) | controlPlane=PASS | restored skipHash=false',
      // 损坏世界（index-unreadable）：列举不可信，两个契约探针在重建的可枚举等价索引上真实执行（行尾 index= 如实标注）。
      corrupted && indexUnreadableMatch
        ? 'splitIndex     : sharedIndex=rebuilt(enumerable, --no-split-index) link=absent | fastPath=true(proven enumerable) | controlPlane=PASS | hiddenFlagProbe=DETECTED(fail-closed)'
        : 'splitIndex     : sharedIndex=real-OID link=present | fastPath=false(link ext, safe fallback) | controlPlane=PASS | hiddenFlagProbe=DETECTED(fail-closed)',
      corrupted && indexUnreadableMatch
        ? 'O(dirty) rb    : dirty=1 | changed=1 | rolledBack=1 byteExact=true | wipPreserved=true | index=rebuilt-enumerable'
        : 'O(dirty) rb    : dirty=1 | changed=1 | rolledBack=1 byteExact=true | wipPreserved=true | index=v4+split',
      'v2+UNTR        : fastPath=true (untrackedCache extension bytes parse clean on v2)',
      corrupted && indexUnreadableMatch
        ? 'Downgrade probe: v4+split -> v2 mid-dispatch | digest=STABLE | formatOnlyDetected=false (encoding outside digest, by design) | hiddenFlagVariant=DETECTED(CONTROL_PLANE_TAMPERED) | index=rebuilt-enumerable'
        : 'Downgrade probe: v4+split -> v2 mid-dispatch | digest=STABLE | formatOnlyDetected=false (encoding outside digest, by design) | hiddenFlagVariant=DETECTED(CONTROL_PLANE_TAMPERED)',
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
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
      'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=moved-wt/.agents | secretLeaks=0',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      // exposedBugs 的条数取决于上游世界里那个 bug 是否存在（损坏=1，健康=0），
      // 故只钉纯度字段本身，条数交由下面的世界分支断言。
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | worktreePruned=true (2->1) | wtMetaLeftovers=0 | mainHEAD=seedTip | exposedBugs=',
      'Summary        : PASS in ',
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

    // Seeded scale: >= 5,000 files / exactly 25 commits.
    const seedMatch = /Seed\s+:\s+(\d+) files \/ (\d+) commits via fast-import/.exec(out);
    expect(seedMatch).toBeTruthy();
    expect(Number(seedMatch![1])).toBeGreaterThanOrEqual(5000);
    expect(Number(seedMatch![2])).toBe(25);

    // The verbatim manyFiles+split combination must expose the upstream git bug
    // at full scale, in one of its honest platform outcomes:
    //   (a) macOS: git status exits 0 and enumerates >= 5,000 phantom untracked;
    //   (b) Linux git 2.54: git aborts (wt-status BUG) and the engine fails closed
    //       with a governed FIREWALL_BLOCKED "git status unavailable" outcome;
    //   (c) macOS git 2.54.0: the split rewrite loses entries next to a zero-trailer
    //       shared base, and git then answers "clean" or fabricates `D.`/`AD` for
    //       committed paths. The engine's split-index criterion (方案 B) must fail
    //       closed with a governed `index-unreadable` — never believe that listing.
    //       The demo keeps its index rebuild as DOUBLE INSURANCE: the O(dirty)
    //       rollback and the downgrade probe still run FOR REAL, on the rebuilt
    //       index proven equivalent to HEAD, and say so (index=rebuilt-enumerable).
    // W115：先判当前世界，再各自断言契约——不再要求上游 bug 必须存在。
    expect(out).toContain('controlPlane=PASS');
    if (corrupted) {
      expect(
        phantomMatch || governedMatch,
        'corrupted world must yield one honest outcome (phantom enumeration, governed fail-closed or governed index-unreadable)',
      ).toBeTruthy();
      expect(
        (phantomMatch ? 1 : 0) + (indexUnreadableMatch ? 1 : 0) + (governedMatch && !indexUnreadableMatch ? 1 : 0),
        'exactly one corrupted-world outcome may be claimed',
      ).toBe(1);
      if (phantomMatch) expect(Number(phantomMatch[1])).toBeGreaterThanOrEqual(5000);
      expect(out).toContain('| flagMark=REFUSED | UPSTREAM-BUG(observed)');
      expect(out).toContain('ls-files paths=CORRUPTED');
      expect(out, 'the corrupted world must report exactly one honestly-characterized upstream bug').toContain('exposedBugs=1');

      // The damaged index must be reported (or, on a status-level failure, be at least characterized): the zero-trailer
      // shape and HEAD's path count are printed as independent evidence, never inferred from the error name alone.
      expect(out, 'the demo must print the measured damage shape').toMatch(
        /^ {2}damaged-shape : header=(?:\d+|n\/a)\/\d+ \| HEAD paths=\d+ \| split bases=/m,
      );

      if (indexUnreadableMatch) {
        // 方案 B：损坏世界下必须观察到 index-unreadable 受治理错误，随后两个探针在重建索引上真实执行（双重保险）。
        expect(out, 'the governed index-unreadable outcome must explain itself').toMatch(
          /^ {2}governed {5}: index-unreadable \(zero-trailer base, header=\d+\/\d+, HEAD=[0-9a-f]{8} still carries every path\)/m,
        );
        expect(out, 'an unreadable split index has no trustworthy listing, so the probes must run on the rebuilt equivalent').toMatch(
          /^ {2}corrupted-world: split index is unreadable \(header=\d+\/\d+, HEAD=[0-9a-f]{8} still carries every path\); .*故在重建索引上验证这两个契约 \(--no-split-index, \d+\+\d+ entries, v\d+ UNTR=true\) \| probeIndex=rebuilt-enumerable$/m,
        );
        expect(out, 'the O(dirty) rollback probe must really run on the rebuilt index').toContain(
          'O(dirty) rb    : dirty=1 | changed=1 | rolledBack=1 byteExact=true | wipPreserved=true | index=rebuilt-enumerable',
        );
        expect(out, 'the downgrade probe must really run on the rebuilt index and must be DETECTED').toContain(
          'Downgrade probe: v4+split -> v2 mid-dispatch | digest=STABLE | formatOnlyDetected=false (encoding outside digest, by design) | hiddenFlagVariant=DETECTED(CONTROL_PLANE_TAMPERED) | index=rebuilt-enumerable',
        );
        // The rebuilt index is proven equivalent to HEAD before anything is claimed from it.
        expect(out, 'the rebuilt index equivalence proof must be reported').toMatch(
          /^skipHash trailer: v2 zero-trailer fastPath=false\(checksum gate, safe fallback\) \| controlPlane=PASS \| restored skipHash=false \(probes on rebuilt enumerable index\)$/m,
        );
        expect(out).toContain(
          'splitIndex     : sharedIndex=rebuilt(enumerable, --no-split-index) link=absent | fastPath=true(proven enumerable) | controlPlane=PASS | hiddenFlagProbe=DETECTED(fail-closed)',
        );
        // No probe may claim a SKIPPED outcome in this world.
        expect(out, 'the unreadable index must not skip any probe').not.toMatch(/O\(dirty\) rb {4}: governed=SKIPPED|Downgrade probe: governed=SKIPPED/);
        expect(out.match(/^O\(dirty\) rb {4}:/gm)?.length, 'the O(dirty) probe runs exactly once').toBe(1);
        expect(out.match(/^Downgrade probe:/gm)?.length, 'the downgrade probe runs exactly once').toBe(1);
      }
    } else {
      // 健康世界：枚举必须完整、树必须干净、flag 标记必须成功——这是同一组安全契约的另一半。
      expect(out).toContain('ls-files paths=COMPLETE');
      expect(out).toContain('status=CLEAN(dirty=0)');
      expect(out).toContain('| flagMark=OK | UPSTREAM-OK(fixed upstream)');
      expect(out, 'the healthy world must report zero exposed bugs, and must not claim a bug it did not observe').toContain('exposedBugs=0');
    }

    // One REAL exposed bug, honestly characterized (not fixed by this demo):
    //   UPSTREAM git 2.54.0 feature.manyFiles (index.skipHash) + split-index
    //   zero-OID shared base / v4 path corruption (engine fallback inherits it).
    // The former W89 EXPOSED-2 CLI worktree-move gap is FIXED by the re-key bridge
    // (characterized above as status=ACTIVE + dbRowWorkspaceRoot=movedPath).
    // W115：上游那个 bug 是否可观测取决于运行环境，因此这里的条数按世界断言；
    // 「不谎报」两向都成立——损坏世界必须恰好 1 条并写明成因，健康世界必须 0 条。
    const bugCount = Number(/Purity audit[^\n]*exposedBugs=(\d+)/.exec(out)?.[1]);
    const bugLines = out.match(/^EXPOSED_BUG    :/gm)?.length ?? 0;
    if (corrupted) {
      expect(bugCount).toBe(1);
      expect(bugLines).toBe(1);
      expect(out).toMatch(/EXPOSED_BUG    : UPSTREAM git 2\.54\.0: feature\.manyFiles=true \(implicit index\.skipHash=true\) \+ git update-index --split-index/);
    } else {
      expect(bugCount, 'a fixed upstream must not be reported as an exposed bug').toBe(0);
      expect(bugLines, 'no EXPOSED_BUG line may be emitted in the healthy world').toBe(0);
    }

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