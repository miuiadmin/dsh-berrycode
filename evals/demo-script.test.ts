import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-demo.mjs');

describe('examples/run-demo.mjs developer demo', () => {
  it('runs end-to-end with exit code 0, emits all expected stage markers, and cleans up temp directories', () => {
    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Isolated Sandbox & Bundle Boot',
      '[Stage 2] T3 UltraCode Launch, Preflight, Clarification & Plan Lock',
      '[Stage 3] Live Firewall Drift-Correction',
      '[Stage 4] Legal Edit, Real node --test, V8 Coverage & Reuse Catalog',
      '[Stage 5] Host-Direct P1-P4 Assessment, Close & Flight Report',
      'R1_CREDENTIAL',
      'rolledBack: tests/pricing.test.mjs',
      'allowedWriteGlobs=[src/pricing.mjs]',
      'V8 coverage=',
      'dep_index rows :',
      'Reuse catalog  :',
      'verdict=READY_FOR_100PCT_CLOSEOUT',
      'attested=true',
      'chainValid=true',
      'Dock states    : T0=hidden | T3=active (Berry T3) | IDLE=hidden',
      'Summary        : PASS',
    ]) {
      expect(out).toContain(marker);
    }

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);
  }, Math.round(harnessBudget(20000)));
});
