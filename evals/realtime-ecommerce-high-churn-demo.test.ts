import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-realtime-ecommerce-high-churn-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-ecommerce-high-churn-demo-');

describe('examples/run-realtime-ecommerce-high-churn-demo.mjs Large-Project Demo #21 (3,000-File 12-Package High-Churn E-Commerce + Double SIGKILL + 25-Task 5-Slice + Unpacked .tgz Host<->CLI)', () => {
  it('runs all 4 live stages end-to-end on 3,000 tracked files using standalone unpacked release tarballs within 90s CI headroom with zero temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(85000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 3,000-File Scale Benchmark & Standalone Unpacked Release Tarballs',
      'Scale verified : 12 domains x 250 = 3000 tracked files | 100 ignored cache | 50 commits | 48 CJK/brackets/binary assets',
      '(< 450ms across 5 cycles on 3,000 files)',
      'SHA256=OK | node_modules=0 | symlinks=0 | booted outside monorepo',
      '[Stage 2] 25-Task / 5-Slice UltraCode Marathon (5 Slices x 5 Units + L1 Reuse Catalog <= 1,200 B)',
      'Slice 1 -> S-2 : 5/5 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-2) | L1 Catalog=',
      'Slice 2 -> S-3 : 10/25 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-3) | L1 Catalog=',
      '[Stage 3] Double Consecutive Mid-Run SIGKILL Crash Recovery (Wave 73 Bug 6 Proof)',
      'Crash #1 rec   : EXECUTING -> PAUSED -> EXECUTING | crashRef=refs/berrycode/crash/',
      '| A4=workflow | remediationRounds=0 | briefing=',
      'Crash #2 rec   : EXECUTING -> PAUSED -> EXECUTING | crashRef=refs/berrycode/crash/',
      '| A4=workflow | state=EXECUTING | remediationRounds=0 | NO REMEDIATION_LIMIT_REACHED',
      'Wave 73 Bug 6  : PROVEN (2 consecutive SIGKILL crashes on identical u-s3-03 gap -> state=EXECUTING, remediationRounds=0, WIP=INTACT, HEAD=UNCHANGED)',
      'Slice 3 -> S-4 : 15/25 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-4) | L1 Catalog=',
      'Slice 4 -> S-5 : 20/25 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-5) | L1 Catalog=',
      '25-task 5-slice: 5 slices (S-1..S-5) | 25/25 task units done | 25/25 real node --test oracles proven | primitives=25',
      '(all <= 1200B)',
      '[Stage 4] Full P1–P4 Closeout (>= 120 Hash-Chain Events) + Unpacked CLI Interop on 3,000 Files',
      '-> state=IDLE / completed | Dock=hidden | PRAGMA integrity_check=ok',
      '(>= 120) | verifyEventHashChain=VALID',
      'Unpacked CLI   : check=PASS (zero node:sqlite) | status=IDLE/sentinel=OK | debt=1 active | export=eventChainValid:true (25 units/25 oracles)',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | HEAD=UNCHANGED | WIP=INTACT',
      'Summary        : PASS in ',
      '12 domains/3000 files+100 cache+50 commits',
      '25 units/5 slices | double SIGKILL recovery=PASS',
      'unpacked .tgz host<->CLI=PASS',
    ]) {
      expect(out).toContain(marker);
    }

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(450));

    const eventCount = Number(/Event chain\s+:\s+(\d+)\s+events\s+\(>= 120\)/.exec(out)?.[1]);
    expect(Number.isFinite(eventCount)).toBe(true);
    expect(eventCount).toBeGreaterThanOrEqual(120);

    const catalogLine = /L1 Catalog cap\s+:\s+(.+)/.exec(out)?.[1] ?? '';
    const catalogBytes = [...catalogLine.matchAll(/=(\d+)B/g)].map((m) => Number(m[1]));
    expect(catalogBytes.length).toBeGreaterThanOrEqual(5);
    for (const b of catalogBytes) {
      expect(b).toBeGreaterThan(0);
      expect(b).toBeLessThanOrEqual(1200);
    }

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(85));

    const tempSandbox = /Temp Sandbox\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempSandbox).toBeTruthy();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempSandbox!)).toBe(false);
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(90000)));
});
