import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-crash-recovery-demo.mjs');

describe('examples/run-crash-recovery-demo.mjs crash-recovery demo', () => {
  it('runs end-to-end with exit code 0, emits all stage markers, redacts secrets, and leaves zero temp dirs', () => {
    const beforeTmp = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith('dsh-berrycode-crash-demo-')),
    );

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Isolated Sandbox & Built Bundle Boot',
      '[Stage 2] T3 UltraCode Run, Claim u-1, Human WIP & Simulated Mid-EXECUTING SIGKILL',
      '[Stage 3] Cold Restart & Live /berry resume (Forensics, Preservation & Redacted Briefing)',
      '[Stage 4] Live /berry review Anti-Slop Catch, Clean Fix & u-1 Verification',
      '[Stage 5] Host-Direct P1-P4 Closeout & Post-IDLE /berry export --json',
      'EXECUTING -> PAUSED -> EXECUTING',
      'refs/berrycode/crash/',
      'HEAD unchanged=true',
      '.git/index.lock cleared (exists=false)',
      'Restored file  : src/ledger.mjs',
      'Preserved WIP  : notes/wip.txt',
      '<= 1536 B | redacted=true',
      '[REDACTED]',
      'UNJUSTIFIED_TYPE_SUPPRESSION',
      'Review clean   : ok=true',
      'verdict=READY_FOR_100PCT_CLOSEOUT',
      'attested=true',
      'chainValid=true',
      'Summary        : PASS',
    ]) {
      expect(out).toContain(marker);
    }

    // Secret redaction: raw credentials must never appear in stdout or stderr
    expect(out).not.toContain('sk-demo9999999999999999');
    expect(out).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(res.stderr).not.toContain('sk-demo9999999999999999');
    expect(res.stderr).not.toContain('BEGIN RSA PRIVATE KEY');

    // RecoveryBriefing JSON printed to stdout must be strictly <= 1,536 B
    const briefingJson = /RecoveryBriefing:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(briefingJson).toBeTruthy();
    expect(Buffer.byteLength(briefingJson!, 'utf8')).toBeLessThanOrEqual(1536);
    const parsedBriefing = JSON.parse(briefingJson!) as {
      crashRef: string | null;
      restoredPaths: string[];
      preservedWipPaths: string[];
    };
    expect(parsedBriefing.crashRef).toMatch(/^refs\/berrycode\/crash\//);
    expect(parsedBriefing.restoredPaths).toContain('src/ledger.mjs');
    expect(parsedBriefing.preservedWipPaths).toContain('notes/wip.txt');

    // Zero leftover temp directories
    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter(
      (name) => name.startsWith('dsh-berrycode-crash-demo-') && !beforeTmp.has(name),
    );
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(20000)));
});
