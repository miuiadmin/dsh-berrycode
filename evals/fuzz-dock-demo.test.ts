import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-fuzz-and-dock-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-fuzz-dock-demo-');

describe('examples/run-fuzz-and-dock-demo.mjs adversarial fuzz & compiled browser dock showcase', () => {
  it('runs end-to-end with exit code 0, verifies all fuzz and dock markers, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '=== dsh-berrycode Adversarial Fuzz & Live Browser Dock Showcase ===',
      'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/dsh-host/lib/client.js (dsh-berrycode-client)',
      '[Stage 1] Adversarial Fuzz & Byte-Cap Stress (200 Seeded Cases)',
      'Fuzz compileCapsule',
      'Fuzz sha256Hex',
      'Fuzz runDiffGuard',
      'Fuzz redactSensitiveText',
      'Fuzz evaluateWrite',
      'Fuzz evaluateShell',
      '0 crashes',
      '100% byte-cap compliance',
      'sha256Matches=200/200',
      'secretsRedacted=200/200',
      '[Stage 2] Live Compiled Browser Dock Walkthrough (packages/dsh-host/lib/client.js)',
      '[Dock 1/7] T0              : hidden (null) | liveHostProjection=null',
      '[Dock 2/7] T1              : hidden (null) | silentFastPath=true',
      '[Dock 3/7] T2 SCOPING      : [Berry T2] T2 · SCOPING',
      'dispatch=/berry status (hostVerified=true)',
      '[Dock 4/7] T3 EXECUTING    : [Berry T3] T3 · EXECUTING',
      'dispatch=/berry pause (hostVerified=true)',
      '[Dock 5/7] VERIFYING       : [Berry T3] T3 · VERIFYING · r2/e7 · req 3/4 · unit u-widget · stale 1 · assess due | tone=verifying | dispatch=/berry assess',
      '[Dock 6/7] PAUSED          : [Berry T3] T3 · PAUSED',
      'sanitized=true (XSS/ANSI stripped)',
      'dispatch=/berry resume (hostVerified=true)',
      '[Dock 7/7] IDLE            : hidden (null) | liveHostAfterClose=null',
      'Slash dispatch : verified=["/berry status","/berry pause","/berry assess","/berry resume"] | slotFallback=ui.registerSlot(OK)',
      'Summary        : PASS in ',
      'fuzzCases=200(0 crashes) | dockStates=7/7 | zero repo pollution',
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
