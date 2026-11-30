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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-insurance-actuarial-platform-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_POLICY_API_KEY = ['sk', 'proj', 'InsurancePolicyUnderwritingKey53081726'].join('-');
const SYNTH_CLAIMS_TOKEN = ['ghp', 'InsuranceClaimsAdjudicationToken53081726'].join('_');

describe('examples/run-insurance-actuarial-platform-demo.mjs Large-Project Demo #53 (6,000-File Insurance & Actuarial Platform on Shared Object Store: git clone --reference alternates + multi-pack-index + commit-graph in BOTH repos, W13 alternates tamper guard legit-ACCEPTS/hostile-CAUGHT, atomic cat-file rollback via EXTERNAL alternate, commit-graph/midx corruption behavior probes, 4-language built-in oracles + cross-unit deferred integration oracle)', () => {
  it('runs all 4 live stages end-to-end within 150s CI timeout with 6,000+ files / 40 commits, zero temp leakage, zero secret leaks, and base objects untouched', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-insurance53-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(145000)),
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
        'Large-Project Demo #53: 6,000-File Insurance & Actuarial Platform on Shared Object Store (git clone --reference alternates + multi-pack-index + commit-graph)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] Alternates Boot: --reference Clone + W13 objects/info/alternates Tamper Guard (legit ACCEPTS / hostile CONTROL_PLANE_TAMPERED)',
        'tracked files (>= 6000) | commits=40 |',
        'dissociateProbe: git clone --dissociate=false -> REJECTED(option takes no value) | using --reference --no-dissociate (semantic false)',
        'Alternates boot: alternates=<base>/objects | W13 verifyGitControlPlane=ACCEPTS(ok=true) | pureAlternate(packs=0,in-pack=0,log=40commits)=PASS',
        'Hostile alternates: repoint -> /tmp/evil-objects -> CONTROL_PLANE_TAMPERED(digestChanged=true) | byteExactRestore=PASS',
        '[Stage 2] midx + commit-graph in BOTH Repos + O(dirty) + Atomic cat-file Rollback via EXTERNAL Alternate + Corruption Behavior Probes',
        'AtomicCatFileRB: blobsOnlyInBasePack(workObjects=0) -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2 | gitStatus=CLEAN',
        'midx+graph     : base(midx=OK,graph=OK) work(midx=OK,graph=OK) | multi-pack-index verify=PASS(both) | cp=PASS(work)',
        'commit-graph tamper: byteCorrupt(fanout|data|checksum) -> W13 digest CHANGED(COVERED)+CONTROL_PLANE_TAMPERED | fanout+checksum: gitLog exit=0 silent-fallback | data: gitLog FATAL(128) | verify exit!=0 | regenerate=byte-identical+digest-RESTORED',
        'midx tamper    : byteCorrupt -> gitLog FATAL(exit=128) | W13 digest CHANGED(COVERED)+CONTROL_PLANE_TAMPERED | rm+rewrite=RECOVERED(byte-identical+digest-RESTORED)',
        '[Stage 3] 4-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest + Rust cargo-json) + Cross-Unit Deferred Integration Oracle -> P1-P4 Closeout',
        'Runner #1 (TS) : policies rating | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #2 (Go) : built-in runOracleInPlace (cwd=services/claims-go) | go test -json | RED -> GREEN(passed=4) | customVerifiers=0',
        'Runner #3 (Py) : built-in runOracleInPlace (cwd=services/actuarial-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3, targetInRepo=0) | customVerifiers=0',
        'Deferred e2e   : u-policy-a GREEN -> orc-e2e=unverified | u-claims GREEN -> STILL unverified(sibling u-policy-b pending) | u-policy-b GREEN -> ran=[orc-e2e-policy-claim,orc-policy-rating] e2e=proven(passed=2)',
        'P1-P4 closeout : wf-final-100pct-insurance-53 attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        '[Stage 4] Compiled CLI check (zero node:sqlite) / status / export --json --curia + check-docs --strict (0 warnings) + Base-Objects-Untouched Audit',
        'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest+tsc: PASS',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
        'CLI export     : exit=0 | eventChainValid=true | units=5/5 | oracles=5/5 | curia=work/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'CLI re-check   : exit=0 | curia-docs analyzer=PASS (exported .agents notes strict-clean)',
        'Base untouched : baseHEAD=UNMOVED | packSHA256=IDENTICAL(',
        'looseObjects=0 | baseMidx+Graph=IDENTICAL | baseBare=TRUE',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | workHEAD=UNMOVED | exposedBugs=',
        'Summary        : PASS in ',
        'alternates(W13-accepts+hostile-caught)=PASS | midx+commit-graph(both)=PASS | catFileRB(external)=PASS | 4-Lang+DeferredE2E=PASS | Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }

      // Synthetic secrets must NEVER leak into stdout/stderr
      expect(out).not.toContain(SYNTH_POLICY_API_KEY);
      expect(out).not.toContain(SYNTH_CLAIMS_TOKEN);
      expect(err).not.toContain(SYNTH_POLICY_API_KEY);
      expect(err).not.toContain(SYNTH_CLAIMS_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(6000);

      const commitCount = Number(/commits=(\d+)/.exec(out)?.[1]);
      expect(commitCount).toBe(40);

      const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(5000));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(145));

      const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempBaseRepo = /Temp Base Repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempWorkClone = /Temp Work Clone\s*:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempBase).toBeTruthy();
      expect(tempBaseRepo).toBeTruthy();
      expect(tempWorkClone).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempBase!)).toBe(false);
      expect(existsSync(tempBaseRepo!)).toBe(false);
      expect(existsSync(tempWorkClone!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(150000)));
});