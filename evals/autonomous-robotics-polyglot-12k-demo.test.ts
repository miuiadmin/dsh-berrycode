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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-autonomous-robotics-polyglot-12k-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-robotics-12k-demo-');

describe('examples/run-autonomous-robotics-polyglot-12k-demo.mjs Large-Project Demo #30 (Grand Finale #30: 12,000-File 30-Module 5-Language Autonomous Robotics Monorepo + 360,000 Layer-File Pairs + Built-In Polyglot Runners + 12k Crash Recovery)', () => {
  it('runs all 4 live stages end-to-end on 12,000 tracked ROS files & 5 languages within 130s CI headroom with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], { cwd: REPO_ROOT, encoding: 'utf8', timeout: Math.round(harnessBudget(125000)), maxBuffer: 16 * 1024 * 1024 });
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
      'Large-Project Demo #30 (Grand Finale #30!): 12,000-File 30-Module 5-Language Autonomous Robotics Monorepo',
      '[Stage 1] 12,000-File Control-Plane (verifyGitControlPlane / scanIndexClean < 500ms) & O(dirty) Benchmark',
      'Scale verified : 30 modules x 400 = 12000 ROS files (12019 tracked) | 5 languages (C++/Rust/Go/Python/TS) | tsconfigs=30 (no root) | layers=30 (360000 pairs)',
      'Control plane  : verifyGitControlPlane=PASS | scanIndexClean median=',
      '| ENOBUFS=0',
      '(< 1000ms across 5 cycles on 12,000 files) | firewallRollback=PASS',
      '[Stage 2] 30-Package allMode (30/30 tsconfigs) + 12k tscRepoDigest Cold vs Cached + 360,000-Pair arch-fitness',
      'allMode 30-pkg : detectNativeAnalyzers(repoRoot, []) discovered 30/30 tsconfigs (',
      '| dirty=3/3 [mod-01, mod-15, mod-30] | caught TS2322 in ros/mod-30/src/index.ts (',
      '12k tscDigest  : cold=',
      '(3x tsc parallel) -> cached=',
      '(0x tsc, 12,000-file digest) | speedup=',
      'Arch-fitness12k: incremental(3 files)=',
      '| full-repo(12,000 files x 30 layers = 360,000 pairs)=',
      '| multi-line import=CAUGHT(inc+full) | dynamic-multiline=CAUGHT',
      '[Stage 3] 5-Language Built-In Verification (Go + Python + Node V8 100% + Rust cargo-json + C++ Diff-Guard) + 3-Slice T3 UltraCode + 12k Crash Recovery',
      'C++ diff-guard : lidar_fusion.hpp /* */ comments=PASS (0 false positives) | dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) -> cleaned -> u-s1-cpp=done',
      'Runner #1 (Py) : built-in runOracleInPlace (cwd=services/kinematics-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3) | __pycache__=0 | customVerifiers=0',
      'Runner #2 (Go) : built-in runOracleInPlace (cwd=services/planner-go) | go test -json ./... | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
      'Runner #3 (Rs) : built-in runOracleInPlace (cwd=services/control-rs) | cargo-json |',
      '| passed=2 | customVerifiers=0',
      'Runner #4 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=1) | canonical=ros/mod-30/src/unit.mjs | customVerifiers=0',
      'T3 Multi-slice : 3 slices (S-1..S-3) | 8/8 task units done | 8/8 oracles proven | multi-line T3 guard=CAUGHT -> fixed | catalog=',
      '| state=IDLE/completed',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=ros/mod-15/src/unit.mjs | wipPreserved=notes/robotics-human-wip.txt | HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chain    : run=',
      '(>= 40) | hashChain=VALID | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested ros/mod-30/src/ Subdir + Curia Strict (0 warnings) + Zero Pollution Audit',
      'CLI check      : cwd=ros/mod-30/src | exit=0 | zero node:sqlite |',
      '| BerryCode check (git): PASS',
      'CLI status     : cwd=ros/mod-30/src | exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
      'CLI export     : cwd=ros/mod-30/src | exit=0 | eventChainValid=true | events=',
      '(>= 40) | 8/8 units & oracles | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | pycacheInRepo=0 | rustTargetInRepo=0 | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=',
      'Summary        : PASS in ',
      '30 mods/12000 files/360000 layer-pairs/5 langs',
      '8 units/3 slices | 0 custom verifiers | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const scanIndexMs = Number(/scanIndexClean median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(scanIndexMs)).toBe(true);
    expect(scanIndexMs).toBeGreaterThan(0);
    expect(scanIndexMs).toBeLessThan(evalMachineBudget(500));

    const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

    const tscMatch = /12k tscDigest\s+:\s+cold=([\d.]+)ms.*cached=([\d.]+)ms.*speedup=([\d.]+)x/.exec(out);
    expect(tscMatch).toBeTruthy();
    const coldMs = Number(tscMatch![1]);
    const cachedMs = Number(tscMatch![2]);
    const speedup = Number(tscMatch![3]);
    expect(Number.isFinite(coldMs) && Number.isFinite(cachedMs) && Number.isFinite(speedup)).toBe(true);
    expect(cachedMs).toBeLessThan(coldMs);
    expect(speedup).toBeGreaterThan(1);

    const archFullMs = Number(/full-repo\(12,000 files x 30 layers = 360,000 pairs\)=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(archFullMs)).toBe(true);
    expect(archFullMs).toBeGreaterThan(0);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const eventCount = Number(/Event chain\s+:.*events=(\d+)\s+\(>= 40\)/.exec(out)?.[1]);
    expect(Number.isFinite(eventCount)).toBe(true);
    expect(eventCount).toBeGreaterThanOrEqual(40);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(125));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(130000)));
});
