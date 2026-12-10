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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-planetary-space-ground-100k-scale-demo.mjs');
const TMP_PREFIX = 'dsh-berrycode-scale-ladder-space-';

const isDemoTempDir = (name: string): boolean => name.startsWith(TMP_PREFIX);

describe('examples/run-planetary-space-ground-100k-scale-demo.mjs Scale-Ladder EXTREME tier (100,000-file 200-service space-ground + 20M layer-file pairs + packed midx/commit-graph + mega-diff linearity)', () => {
  it('runs the shared harness end-to-end at 100k files and cleans every temp dir', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(360000)),
        maxBuffer: 32 * 1024 * 1024,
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
      'Scale-Ladder Demo #66: Planetary Space-Ground Network Monorepo',
      '(100000 files / 200 services / 20000000 layer-file pairs)',
      '[Stage 1] 100000-File Packed Repo + Linked Worktree wt-ground Scale Benchmark',
      '200 services x 500 = 100000 space files',
      ', midx=',
      ', commitGraph=',
      '| 2 worktrees (main, wt-ground) | tsconfigs=200 (no root) | layers=200 (20000000 pairs)',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      '| memoization=HOLD(warmTrackedGitSpawns=main:0,wt:0',
      '| digestSensitivity=PROVEN key=core.hooksPath',
      'O(dirty) bench : median=',
      '| atomicCatFileRollback=PASS (',
      '[Stage 2] 200-service allMode + 100000-File tscRepoDigest + 20000000-Pair arch-fitness',
      'allMode 200-pkg: detectNativeAnalyzers(mainRepo, []) discovered 200/200 tsconfigs',
      '| caught TS2322 in space/svc-200/src/index.ts (',
      '100k tscDigest  : cold=',
      '| tscCacheHits=cold:0/cached:1',
      'Arch-fitness100k: packedHeadGrepProbe(main&wt)=VERIFIED',
      '| full-repo(100000 files x 200 layers = 20000000 pairs)',
      '| multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT',
      'Arch fast-path : forbidTokens=199 + ownerSyms=1 = 200 grep patterns | cap=1024 | engineFastPath=ELIGIBLE',
      'Mega-diff      : ',
      '| slop=asAny@99990+EMPTY_CATCH@99992 (LAST hunk) | CAUGHT(2) in ',
      'Linearity O(N) : 10k=',
      '| ratio50k/10k=',
      '[Stage 3] Dual-Worktree Execution (Main T3 node --test V8 100% + wt-ground T2 go/py) + Crash Recovery',
      'Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review)',
      'multi-line upward import=CAUGHT(ORACLE_FAILED)',
      'wt-ground GO   : built-in runOracleInPlace',
      'wt-ground PY   : built-in runOracleInPlace',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100%',
      'Prewarmer      :',
      'Dual runs      : main=T3(2 slices, 4/4 units, 4/4 oracles, IDLE/completed) + wt-ground=T2(2/2 units, 2/2 oracles, IDLE/completed)',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=space/svc-199/src/unit.mjs',
      '| HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   :',
      'PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested space/svc-200/src/ (Both Main & wt-ground) + Curia Strict + Worktree Cleanup Audit',
      'Deep CLI check : cwd=space/svc-200/src',
      'exit=0 — ',
      '| verdicts=BerryCode check (git): PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-ground=IDLE/sentinel=PINNED@open',
      'Deep CLI export: main=4/4 units & oracles (VALID) | wt-ground=2/2 units & oracles (VALID)',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true',
      'midxIntact=true | commitGraphIntact=true',
      'worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT',
      'Summary        : PASS in ',
      '200 services/100000 files/20000000 layer-pairs',
      '0 false tamper | 0 custom verifiers | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    // The Deep CLI check row is derived: timing probes from the spawns and each report's own first
    // line as its verdict (both worktrees, main + linked). Pin what it must say: both reports
    // claimed PASS and the row lists them verbatim.
    const deepRow = /^Deep CLI check : cwd=(\S+) \(main & (\S+)\) \| exit=0 — (.*) \| verdicts=(.*)$/m.exec(out);
    expect(deepRow, `Deep CLI check row must stay derived:\n${out}`).toBeTruthy();
    expect(deepRow![3]!.split(', ').filter((entry) => entry.endsWith('ms'))).toHaveLength(2);
    expect(deepRow![4]!.split(' + ')).toEqual(['BerryCode check (git): PASS', 'BerryCode check (git): PASS']);

    // Control-plane digest SENSITIVITY (Wave 109 audit residual). The stability
    // and format-only assertions above would ALSO pass for a digest hard-wired
    // to a constant, so the harness mutates a covered security key
    // (core.hooksPath) in a copy of the packed fixture and proves the digest
    // moves, then returns when the key is restored.
    const sens = /digestSensitivity=PROVEN key=core\.hooksPath base=([0-9a-f]{12}) mutated=([0-9a-f]{12}) restored=([0-9a-f]{12}) copyMs=([\d.]+) probeMs=([\d.]+)/.exec(out);
    expect(sens, `Missing/malformed control-plane digest sensitivity line in:\n${out}`).toBeTruthy();
    const sensBase = sens![1];
    const sensMutated = sens![2];
    const sensRestored = sens![3];
    expect(sensMutated).not.toBe(sensBase);
    expect(sensRestored).toBe(sensBase);
    expect(Number(sens![4])).toBeGreaterThanOrEqual(0);
    // Copy-on-write of `.git` + three verifies is milliseconds; a regression that
    // copies the 100k worktree (or re-verifies in a loop) must trip this bound.
    expect(Number(sens![5])).toBeGreaterThan(0);
    expect(Number(sens![5])).toBeLessThan(evalPerfBudget(2000));

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    // Mirrors the demo's dirtyMedianMaxMs: the 50k tier's 4000ms bound, carried
    // into the extreme tier where it must hold at 2x the file count.
    expect(medianMs).toBeLessThan(evalPerfBudget(4000));

    const tscMatch = /100k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    // Mega-diff: the 50k-line diff must catch exactly the 2 slop findings at the LAST hunk.
    const megaFindings = Number(/Mega-diff\s+:.*CAUGHT\((\d+)\) in /.exec(out)?.[1]);
    expect(Number.isFinite(megaFindings)).toBe(true);
    expect(megaFindings).toBe(2);
    const megaLines = Number(/Mega-diff\s+:\s+(\d+) lines/.exec(out)?.[1]);
    expect(Number.isFinite(megaLines)).toBe(true);
    expect(megaLines).toBeGreaterThanOrEqual(50000);

    // Mega-diff O(N) linearity: 50k/10k wall-time ratio must stay bounded (no O(N^2) blowup).
    const ratio = Number(/ratio50k\/10k=([\d.]+)/.exec(out)?.[1]);
    expect(Number.isFinite(ratio)).toBe(true);
    expect(ratio).toBeLessThan(20);

    const prewarmBytes = Number(/Prewarmer\s+:.*bytes=(\d+)\/2200/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const wtEvents = Number(/wt-ground=\S+\(events=(\d+), VALID\)/.exec(out)?.[1]);
    expect(Number.isFinite(wtEvents)).toBe(true);
    expect(wtEvents).toBeGreaterThanOrEqual(10);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(420));

    const tempRepo = /Temp Main repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(480000)));
});
