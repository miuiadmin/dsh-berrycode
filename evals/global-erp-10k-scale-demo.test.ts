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

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-global-erp-10k-demo-');

describe('examples/run-global-erp-10k-scale-demo.mjs Large-Project Demo #27 (10,000-File 25-Package Global Enterprise ERP Monorepo + 250,000 Layer-File Pairs + Multi-Line Import + Crash Recovery)', () => {
  it('runs all 4 live stages end-to-end on 10,000 tracked ERP files within 120s CI headroom with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], { cwd: REPO_ROOT, encoding: 'utf8', timeout: Math.round(harnessBudget(115000)), maxBuffer: 16 * 1024 * 1024 });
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
      'Large-Project Demo #27: 10,000-File 25-Package Global Enterprise ERP Monorepo',
      '[Stage 1] 10,000-File O(dirty) & Control-Plane Benchmark (Zero ENOBUFS)',
      'Scale verified : 25 packages x 400 = 10000 ERP files (10006 tracked) | git fast-import=',
      '| tsconfigs=25 (no root) | layers=25 (250000 pairs)',
      'Control plane  : verifyGitControlPlane=PASS (',
      '| ENOBUFS=0',
      '(< 900ms across 5 cycles on 10,000 files) | firewallRollback=PASS',
      '[Stage 2] 10,000-File tscRepoDigest + 25-Package allMode + arch-fitness (250,000 Pairs + Multi-Line Import)',
      'allMode 25-pkg : detectNativeAnalyzers(repoRoot, []) discovered 25/25 tsconfigs (',
      '| dirty=3/3 [mod-01, mod-12, mod-25] | caught TS2322 in erp/mod-25/src/index.ts (',
      '10k tscDigest  : cold=',
      '(3x tsc parallel) -> cached=',
      '(0x tsc, 10,000-file digest) | speedup=',
      'Arch-fitness10k: incremental(3 files)=',
      '| full-repo(10,000 files x 25 layers = 250,000 pairs)=',
      '| multi-line import=CAUGHT(inc+full) | dynamic-multiline=CAUGHT',
      '[Stage 3] Multi-Slice T3 UltraCode + Real node --test + ContextPrewarmerEngine + Crash Recovery at 10,000 Files',
      'T3 Multi-slice : 3 slices (S-1..S-3) | 9/9 task units done | 9/9 real node --test oracles proven | multi-line T3 guard=CAUGHT -> fixed | state=IDLE/completed',
      'Prewarmer 10k  :',
      '/2200 | coChange=',
      'Crash recovery :',
      '| ref=refs/berrycode/crash/',
      '| lockCleared=1 | restored=erp/mod-12/src/unit.mjs | wipPreserved=notes/erp-human-wip.txt | HEAD=UNTOUCHED | briefing=',
      '/1536B',
      'Event chain    : run=',
      '(>= 45) | hashChain=VALID | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI From Deep Nested erp/mod-25/src/ Subdir + Curia Strict + Zero Pollution Audit',
      'CLI check      : cwd=erp/mod-25/src | exit=0 | zero node:sqlite |',
      '| BerryCode check (git): PASS',
      'CLI status     : cwd=erp/mod-25/src | exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : cwd=erp/mod-25/src | exit=0 | eventChainValid=true | events=',
      '(>= 45) | 9/9 units & oracles | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=',
      'Summary        : PASS in ',
      '25 pkgs/10000 files/250000 layer-pairs',
      '9 units/3 slices | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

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

    const prewarmBytes = Number(/Prewarmer 10k\s+:.*bytes=(\d+)\/2200/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const briefingBytes = Number(/Crash recovery\s+:.*briefing=(\d+)\/1536B/.exec(out)?.[1]);
    expect(Number.isFinite(briefingBytes)).toBe(true);
    expect(briefingBytes).toBeGreaterThan(0);
    expect(briefingBytes).toBeLessThanOrEqual(1536);

    const eventCount = Number(/Event chain\s+:.*events=(\d+)\s+\(>= 45\)/.exec(out)?.[1]);
    expect(Number.isFinite(eventCount)).toBe(true);
    expect(eventCount).toBeGreaterThanOrEqual(45);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(115));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(120000)));
});
