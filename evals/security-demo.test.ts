import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-security-gauntlet-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-sec-demo-');

describe('examples/run-security-gauntlet-demo.mjs 12-attack red-team showcase', () => {
  it('runs end-to-end with exit code 0, blocks all 12 attacks, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (let i = 1; i <= 12; i += 1) {
      expect(out).toContain(`[BLOCKED] #${String(i).padStart(2, '0')}`);
    }

    for (const marker of [
      'R1_CREDENTIAL',
      'R1_CONTROL_PLANE',
      'FIREWALL_BLOCKED',
      'R3_OBFUSCATED_PIPE',
      'R3_DESTRUCTIVE',
      'CONTROL_PLANE_TAMPERED',
      'TEST_SNIFF_BACKDOOR',
      'ZERO_TESTS_EXECUTED',
      'GUARD_BLOCKED',
      'SHELL_WORKFLOW_REJECTED',
      'Summary        : PASS in ',
      'attacksBlocked=12/12',
      'zero repo pollution',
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
