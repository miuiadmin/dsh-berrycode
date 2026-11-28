import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-extensions-demo.mjs');

describe('examples/run-extensions-demo.mjs optional extensions demo', () => {
  it('runs end-to-end with exit code 0, emits all 3 extension stage markers, and leaves zero temp dirs', () => {
    const beforeTmp = new Set(
      readdirSync(tmpdir()).filter(
        (name) =>
          name.startsWith('dsh-berrycode-ext-demo-') ||
          name.startsWith('berry-mutator-') ||
          name.startsWith('berry-slot-'),
      ),
    );

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Sandbox, Core Bundle Boot & Extension Mount (inject = ["berrycode"])',
      '[Stage 2] dsh-berrycode-mutator: Surviving Mutant Catch & Strengthened Test Pass',
      '[Stage 3] dsh-berrycode-cockpit: Read-Only /api/berrycode.v1/status & Sidebar Drawer',
      '[Stage 4] dsh-berrycode-parallel: Isolated Git Worktree Slot, Verify, Integrate & Cleanup',
      'inject=["berrycode"]',
      'src/guard.mjs:3(>= -> >)',
      '0 survived',
      'apiVersion=berrycode.v1',
      'readOnly=true',
      'accessed=[getActiveRunSummary] only',
      'berrycode(slot): integrate u-2',
      'Slot cleaned   : worktree removed & pruned',
      'Summary        : PASS',
    ]) {
      expect(out).toContain(marker);
    }

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const slotsBase = /Slots base dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const worktreeSlot = /Worktree slot\s+:\s+(.+)/.exec(out)?.[1]?.trim();

    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(slotsBase).toBeTruthy();
    expect(worktreeSlot).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);
    expect(existsSync(slotsBase!)).toBe(false);
    expect(existsSync(worktreeSlot!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter(
      (name) =>
        (name.startsWith('dsh-berrycode-ext-demo-') ||
          name.startsWith('berry-mutator-') ||
          name.startsWith('berry-slot-')) &&
        !beforeTmp.has(name),
    );
    expect(leakedTmp).toEqual([]);
  }, 30_000);
});
