import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-iot-embedded-edge-fleet-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-iot-fleet-demo-');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_FW_SECRET = ['sk', 'proj', 'IotEdgeFirmwareKey250099'].join('-');

describe('examples/run-iot-embedded-edge-fleet-demo.mjs Large-Project Demo #25 (700-File 5-Language IoT & Embedded Edge-Device Fleet Monorepo)', () => {
  it('runs all 4 live stages end-to-end within 75s CI headroom with zero temp leakage or repo pollution', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 700-File 5-Language Boot & Weird POSIX/CJK/Binary Filename Resilience',
      'tracked files (>= 700) | C/C++ + Rust + Go + Python + TS | weird POSIX/CJK/binary',
      'O(dirty) bench : median=',
      '(< 450ms)',
      'Weird filenames: -cfg.json & dashboard/fleet-ts/-cfg.json & sensor [v2] (beta).py & firmware 固件/v1.bin+.elf -> legal edit=PASS | pre-exec=R2_OUT_OF_LEASE | sneaky bash rollback=BYTE-EXACT',
      '[Stage 2] Persistent PTY (allowPersistentPtyAsWriter) & Background Build Job (run_in_background) -> BACKGROUND_JOB_ACTIVE -> job/settled',
      'Persistent PTY : default terminal_open/send=DENIED(FIREWALL_BLOCKED) | allowPersistentPtyAsWriter=true -> pty:pty-jtag-0 -> BACKGROUND_JOB_ACTIVE -> job/settled=CLEARED | full-bridge(pty:pty-swd-7)=PASS',
      'Background job : bash(run_in_background: true) -> bg:fw-build-25 -> submit_unit=BLOCKED(BACKGROUND_JOB_ACTIVE) -> job/settled(payload.token) -> UNBLOCKED (node --test passed=3, v8=100%)',
      '[Stage 3] Built-In 4-Runner Polyglot Verification (Go + Python + Node V8 100% + Rust cargo-json) + C/C++ Header Diff-Guard',
      'C/C++ diffguard: sensor_bus.h /* */ block comments=PASS (0 false positives) | dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) -> cleaned -> u-fw-c=done',
      'Runner #1 (Go) : built-in runOracleInPlace (cwd=broker/mqtt-go) | go test -json ./... | RED(fail=3) -> GREEN(passed=3) | customVerifiers=0',
      'Runner #2 (Py) : built-in runOracleInPlace (cwd=calibration/py) | python3 -m unittest | passed=3 | __pycache__=0 | customVerifiers=0',
      'Runner #3 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=3) | tsc(dashboard/fleet-ts)=PASS | customVerifiers=0',
      'Runner #4 (Rs) : built-in runOracleInPlace (cwd=edge/telemetry-rs) | cargo-json |',
      '| passed=2 | customVerifiers=0',
      '[Stage 4] P1-P4 Closeout + Compiled CLI check (zero node:sqlite) + export --json --curia + check-docs.mjs --strict',
      'P1-P4 closeout : wf-final-100pct-iot-25 attested | state=IDLE / completed | Dock=null | chain=',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
      'CLI export     : exit=0 | eventChainValid=true | oracles=5 | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | HEAD=',
      '(UNMOVED) | __pycache__=0 | exposedBugs=',
      'Summary        : PASS in ',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_FW_SECRET);
    expect(res.stderr).not.toContain(SYNTH_FW_SECRET);

    const fileCount = Number(/Monorepo scale : (\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(700);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(450));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedDemoTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedDemoTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
