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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-global-erp-10k-scale-demo.mjs');
const TMP_PREFIX = 'dsh-berrycode-scale-ladder-erp-';

const isDemoTempDir = (name: string): boolean => name.startsWith(TMP_PREFIX);

describe('examples/run-global-erp-10k-scale-demo.mjs Scale-Ladder ENTRY tier (10,000-file 25-package ERP + 5-language polyglot + index-format characterization)', () => {
  it('runs the shared harness end-to-end at 10k files and cleans every temp dir', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(150000)),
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
      'Scale-Ladder Demo #27: Global Enterprise ERP Monorepo',
      '(10000 files / 25 packages / 250000 layer-file pairs)',
      '[Stage 1] 10000-File Packed Repo + Linked Worktree wt-erp Scale Benchmark',
      '25 packages x 400 = 10000 erp files',
      '| 2 worktrees (main, wt-erp) | tsconfigs=25 (no root) | layers=25 (250000 pairs)',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=',
      '| memoization=HOLD(warmTrackedGitSpawns=main:0,wt:0',
      '| ENOBUFS=0',
      'O(dirty) bench : median=',
      '| atomicCatFileRollback=PASS (',
      '[Stage 2] 25-package allMode + 10000-File tscRepoDigest + 250000-Pair arch-fitness',
      'allMode 25-pkg: detectNativeAnalyzers(mainRepo, []) discovered 25/25 tsconfigs',
      '| caught TS2322 in erp/svc-25/src/index.ts (',
      '10k tscDigest  : cold=',
      '| tscCacheHits=cold:0/cached:1',
      'Arch-fitness10k: packedHeadGrepProbe(main&wt)=VERIFIED',
      '| full-repo(10000 files x 25 layers = 250000 pairs)',
      '| multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT',
      'Index formats  : git version',
      'manyFiles+splitIndex=UPSTREAM-',
      'safeFallback=PASS',
      'hiddenFlagProbe=DETECTED(fail-closed)',
      'downgrade=digest-STABLE',
      '[Stage 3] Dual-Worktree Execution (Main T3 node --test V8 100% + wt-erp T2 cpp/py/go/rust) + Crash Recovery',
      'Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review)',
      'multi-line upward import=CAUGHT(ORACLE_FAILED)',
      'wt-erp CPP   : built-in runOracleInPlace',
      'wt-erp PY   : built-in runOracleInPlace',
      'wt-erp GO   : built-in runOracleInPlace',
      'wt-erp RUST   : built-in runOracleInPlace',
      'main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100%',
      'Prewarmer      :',
      '/2200',
      'Dual runs      : main=T3(2 slices, 4/4 units, 4/4 oracles, IDLE/completed)',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=erp/svc-24/src/unit.mjs',
      '| HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chains   :',
      '(events=',
      'VALID)',
      'PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested erp/svc-25/src/ (Both Main & wt-erp) + Curia Strict + Worktree Cleanup Audit',
      'Deep CLI check : cwd=erp/svc-25/src',
      'exit=0 — ',
      '| verdicts=BerryCode check (git): PASS',
      'Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-erp=IDLE/sentinel=PINNED@open',
      'Deep CLI export: main=4/4 units & oracles (VALID)',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true',
      'worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT',
      'Summary        : PASS in ',
      '25 packages/10000 files/250000 layer-pairs',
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

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(900));

    const tscMatch = /10k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const prewarmBytes = Number(/Prewarmer\s+:.*bytes=(\d+)\/2200/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const eventCounts = [...out.matchAll(/main=\S+\(events=(\d+), VALID\)/g)].map((m) => Number(m[1]));
    expect(eventCounts.length).toBeGreaterThan(0);
    expect(Math.max(...eventCounts)).toBeGreaterThanOrEqual(25);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(180));

    const tempRepo = /Temp Main repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(180000)));
});
