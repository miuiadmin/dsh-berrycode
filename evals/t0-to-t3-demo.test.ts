import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-full-lifecycle-t0-to-t3-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-t0-t3-demo-');

describe('examples/run-full-lifecycle-t0-to-t3-demo.mjs progressive T0->T3 lifecycle demo', () => {
  it('runs end-to-end with exit code 0, verifies all 4 tiers and Curia strict export, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '=== dsh-berrycode Full Progressive Lifecycle Demo (T0 -> T1 -> T2 -> T3) ===',
      'Tier T0',
      '[Tier T0 — Ghost Chat]',
      'capsule=0 B | latchedTools=0 | dbFiles=0 | Dock=hidden',
      '(< 1ms across 25 calls)',
      'Tier T1',
      '[Tier T1 — Silent Fast-Path]',
      'R1_CREDENTIAL',
      'R3_OBFUSCATED_PIPE',
      'Tier T2',
      '[Tier T2 — Deep-Track]',
      'Latched tools  : [berry_plan, berry_step] (count=2)',
      'Dock=T2 | [Berry T2]',
      'Tier T3',
      '[Tier T3 — UltraCode]',
      'Latched tools  : [berry_plan, berry_step, berry_recall] (count=3, +berry_recall)',
      'Dock=T3 | [Berry T3]',
      'ask_user_question captured -> CLAR-LEDGER-1 (ultracodeClarified=true)',
      'V8 coverage=',
      'checkpoint=slice_closeout | verdict=CONTINUE | S-1=done',
      'verdict=READY_FOR_100PCT_CLOSEOUT',
      'attested=true',
      'CLI export     : exit=0 | chain=VALID',
      'Curia strict   : exit=0',
      'Summary        : PASS in ',
      'tiers=T0->T1->T2->T3(4/4) | curiaStrict=PASS | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter(
      (name) => isDemoTempDir(name) && !beforeTmp.has(name),
    );
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(30000)));
});
