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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-energy-grid-scada-chaos-demo.mjs');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_SCADA_KEY = ['sk', 'proj', 'ScadaIec61850GridSignKey99441802'].join('-');

describe('examples/run-energy-grid-scada-chaos-demo.mjs Large-Project Demo #44 (2,800-File Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo: Real chmod 0555 EACCES Partial-Rollback Resilience + Non-Cone vs Cone git sparse-checkout + SIGTERM-Trapping -pgid Orphan Kill + SQLite user_version=99 & Corrupt-Header Fail-Closed + 5 Languages)', () => {
  it('runs all 4 live stages end-to-end within 130s CI timeout with zero temp leakage, zero secret leaks, zero surviving PIDs, and zero repo pollution', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-scada-chaos-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(125000)),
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
        'Large-Project Demo #44: 2,800-File Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo (Real chmod 0555 EACCES Partial-Rollback Resilience + Non-Cone vs Cone git sparse-checkout + SIGTERM-Trapping -pgid Orphan Kill + SQLite user_version=99 & Corrupt-Header Fail-Closed + 5 Languages)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 2,800-File SCADA Boot + Real chmod 0555 EACCES Multi-File Rollback Proof (W81-03)',
        'tracked files (>= 2800) |',
        'W81-03 EACCES  : chmod 0555 on a-substation/ -> no crash | failed=a-substation/breaker-lock.hpp | z-substation/grid-policy.ts=RESTORED | 100755=PRESERVED | rogueUntracked=REMOVED | chmod 0755=RESTORED',
        '[Stage 2] Non-Cone vs Ordered Cone git sparse-checkout (W81-01/W81-02) + SIGTERM-Trapping -pgid Orphan Kill',
        'Sparse W81-01/2: --no-cone(core.sparseCheckoutCone=false)=FAIL_CLOSED | badOrderCone=FAIL_CLOSED | ordered --cone=PASS | inConeTamper=FAIL_CLOSED | linkedWtIsolation=FAIL_CLOSED',
        'Orphan -pgid   : SIGTERM=TRAPPED (survived SIGTERM!) -> runOracleInPlace timeout(',
        ')=ENV_INFRA | -pgid SIGKILL=PASS | survivingPids=0',
        '[Stage 3] 5-Language Built-In SCADA Verification (0 custom verifiers) + SQLite user_version=99 & Truncated DB Fail-Closed',
        'Runner #1 (C++): IEC-61850 goose_frame.hpp | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=1,',
        'Runner #2 (Rs) : built-in runOracleInPlace (cwd=scada/relay-rs) | cargo-json |',
        '| RED -> GREEN(passed=3, targetInRepo=0) | customVerifiers=0',
        'Runner #3 (Go) : built-in runOracleInPlace (cwd=scada/concentrator-go) | go test -json | RED(fail=3) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #4 (Py) : built-in runOracleInPlace (cwd=scada/loadflow-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'Runner #5 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% | RED -> GREEN(passed=1) | customVerifiers=0',
        'SQLite v99     : SCHEMA_VERSION_TOO_NEW (disk=99 > code=2) | rw=REFUSED | ro=REFUSED | byteIdentical=true | sidecars=0 | CLI status=1',
        'SQLite corrupt : truncated16B(open=REFUSED, CLI status=1) | corruptHeader(open=REFUSED, CLI status=1/debt=1/export=1, all CONTROL_PLANE_TAMPERED)',
        '[Stage 4] P1-P4 Closeout + Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
        'attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=5/5 | oracles=5/5 | curia=repoRoot/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | survivingOrphanPids=0 | aSubDirMode=0755 | secretLeaks=0 | exposedBugs=0',
        'Summary        : PASS in ',
        'W81-03 EACCES=PASS | W81-01/02 sparse=PASS | -pgid SIGTERM-trap=0 survivors | SQLite v99+corrupt=FAIL_CLOSED | 5-Lang=PASS | Curia 0 warnings | zero repo pollution',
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

      expect(out).not.toContain(SYNTH_SCADA_KEY);
      expect(err).not.toContain(SYNTH_SCADA_KEY);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(2800);

      const medianDirtyMs = Number(/O\(dirty\) median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(125));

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
  }, Math.round(harnessBudget(130000)));
});
