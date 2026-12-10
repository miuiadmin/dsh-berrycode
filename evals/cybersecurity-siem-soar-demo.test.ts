import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-cybersecurity-siem-soar-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_SIEM_API_KEY = ['sk', 'proj', 'SiemSoarDemo47IngestKey90218473'].join('-');
const SYNTH_SOAR_TOKEN = ['ghp', 'SiemSoarPlaybookToken4790218473'].join('_');

describe('examples/run-cybersecurity-siem-soar-demo.mjs Large-Project Demo #47 (3,600-File Enterprise Cybersecurity SIEM/SOAR Detection Platform: 200+ Benign Security-Research Files Zero-False-Positive Stress + git mv Rename (R100) Diffs + 10 Real Malicious Attacks Caught + 4 Built-In Languages: Go/Python/Rust/TS)', () => {
  it('runs all 4 live stages end-to-end within 140s CI timeout with 0% FP on 200 benign security files, 10/10 attacks caught, zero temp leakage, and zero secret leaks', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-siem-soar47-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(135000)),
          maxBuffer: 16 * 1024 * 1024,
        });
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
        'Large-Project Demo #47: 3,600-File Enterprise Cybersecurity SIEM/SOAR Detection Platform (200+ Benign Security-Research Files Zero-False-Positive Stress + git mv Rename (R100) Diffs + 10 Real Malicious Attacks Caught + 4 Built-In Languages: Go/Python/Rust/TS)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 3,600-File SIEM/SOAR Boot + 200-File Benign Security-Domain Zero-False-Positive Audit (runDiffGuard)',
        'tracked files (>= 3600) |',
        'Benign 200 FP  : filesEdited=200',
        '| findings=0 | falsePositives=0 (0.0% FP)',
        '[Stage 2] Real git mv Rename (R100) & Copy Diffs + Locked Detection-Rule Regression Protection + 10 Real Attacks Blocked',
        'git mv & copy  : authorized R100=PASS (runDiffGuard=0) | copy C100=PASS (modifiedCopy=CAUGHT) | locked->locked R100=BLOCKED+ROLLBACK(clean)',
        'Attacks 10/10  : CAUGHT=10/10 | 1:.env(R1_CREDENTIAL) | 2:berrycode/repos(R1_CONTROL_PLANE) | 3:as_any(UNJUSTIFIED_TYPE_SUPPRESSION) | 4:EMPTY_CATCH(TS+Py) | 5:Solidity+TS_guard(SECURITY_GUARD_REGRESSION) | 6:symlink_escape(R2_ESCAPE) | 7:hardlink(R4_HARDLINK) | 8:skip-worktree(R1_CONTROL_PLANE+CP) | 10:shell_pipe(R3_OBFUSCATED_PIPE) | 9:external_sqlite_tamper(CONTROL_PLANE_TAMPERED)',
        '[Stage 3] 4-Language Built-In Verification (Go go test -json + Python unittest + Rust cargo-json + TS node --test V8 100%, 0 custom verifiers) -> P1-P4 Closeout',
        'Runner #1 (Go) : built-in runOracleInPlace (cwd=siem/collector-go) | go test -json | RED(fail=2) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #2 (Py) : built-in runOracleInPlace (cwd=soar/playbook-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'Runner #3 (Rs) : built-in runOracleInPlace (cwd=siem/packet-rs) | cargo-json |',
        '| RED -> GREEN(passed=3, targetInRepo=0) | customVerifiers=0',
        'Runner #4 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% + tsc=PASS | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=1) | customVerifiers=0',
        'P1-P4 closeout : wf-final-100pct-siem-47 attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        '[Stage 4] Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=4/4 | oracles=4/4 | curia=repoRoot/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | secretLeaks=0 | exposedBugs=',
        'Summary        : PASS in ',
        '| benign200=0 FP (0.0%) | git mv R100+C100=PASS | attacks=10/10 CAUGHT | 4-Lang=PASS | Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }

      // The `CLI check` summary row is derived from the report (see examples/lib/cli-check-output.mjs):
      // exit= from the spawn, diff-guard= and findings= parsed out, and diff-guard/analyzers verdicts.
      // Parse it back instead of matching a hand-written sentence, and require exit 0, a passing
      // diff-guard and a green analyzers leg.
      // The `CLI check` summary row is derived (exit=, diff-guard=, findings= and the analyzers= verdict
      // all parsed out of the report). Parse it back instead of matching a hand-written sentence: it must
      // report exit 0, a passing diff-guard, a green analyzers leg and the report's own findings count.
      const checkRow = /^CLI check      : (exit=\d+) — diff-guard=(PASS|FAIL) \| analyzers=(ok|FAIL) \| findings=(\d+)$/m.exec(out);
      expect(checkRow, `CLI check row must stay derived (no hand-written analyzer set):\n${out}`).toBeTruthy();
      expect([checkRow![1], checkRow![2], checkRow![3]]).toEqual(['exit=0', 'PASS', 'ok']);
      expect(Number(checkRow![4])).toBeGreaterThanOrEqual(0);

      // Synthetic secrets must NEVER leak into stdout/stderr
      expect(out).not.toContain(SYNTH_SIEM_API_KEY);
      expect(out).not.toContain(SYNTH_SOAR_TOKEN);
      expect(err).not.toContain(SYNTH_SIEM_API_KEY);
      expect(err).not.toContain(SYNTH_SOAR_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(3600);

      const medianDirtyMs = Number(/O\(dirty\) median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(135));

      const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempRepo = /Temp Repo Root\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempBase).toBeTruthy();
      expect(tempRepo).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempBase!)).toBe(false);
      expect(existsSync(tempRepo!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(140000)));
});
