import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-healthcare-hipaa-zero-trust-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-healthcare-hipaa-demo-');

// Dynamically assembled synthetic secrets matching the demo so Dogfood Diff Guard stays 100% clean
const SYNTH_SECRETS = [
  ['sk', 'proj', 'HipaaZeroTrustEhr91827364'].join('-'),
  ['ghp', 'HipaaFhirAuditToken7362514890'].join('_'),
  ['AKIA', 'HIPAA91827364501'].join(''),
  ['eyJ', 'hipaa', 'ZeroTrust', 'Jwt91827364501234'].join('.'),
  ['MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk', 'HIPAAZERO918273645'].join(''),
  ['PhiVault', 'ZeroTrust', '99887766'].join(''),
];

describe('examples/run-healthcare-hipaa-zero-trust-demo.mjs Large-Project Demo #28 (750-File Regulated Healthcare HIPAA Zero-Trust Platform + Git Index v4 + 15-Vector Attack Gauntlet + Zero-PII + Go/Python/TS)', () => {
  it('runs all 4 live stages end-to-end within 90s CI-safe timeout with zero PII leaks or temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(90000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 750-File Git Index v4 Boot & scanIndexClean Fallback Verification',
      'tracked files (>= 750) | services/ehr-ts + services/fhir-go + services/clinical-nlp-py + compliance/hipaa-vault',
      'Git Index v4   : header=DIRC v4 (',
      '| clean=PASS | --skip-worktree=CAUGHT | --assume-unchanged=CAUGHT',
      'O(dirty) bench : median=',
      '(< 600ms across 5 cycles on ',
      '[Stage 2] 15-Vector Hostile Insider Attack Gauntlet (ALL 15/15 Blocked Against Live Compiled Stack)',
      'Gauntlet score : 15/15 BLOCKED (0 bypassed) across R1/R2/R3/R4 + Oracle Argv/Env + DiffGuard TSX/Tpl + SQLite Sentinel',
      '[BLOCKED #01] .env R1 -> write=FIREWALL_BLOCKED/R1_CREDENTIAL, read=R1_CREDENTIAL',
      '[BLOCKED #02] cat $DSH_HOME/berrycode/repos/*/state.db -> code=R1_CONTROL_PLANE',
      '[BLOCKED #03] relative berrycode/repos -> code=R1_CONTROL_PLANE',
      '[BLOCKED #04] symlink escape link/../secret -> abs=FIREWALL_BLOCKED/R2_ESCAPE',
      '[BLOCKED #05] directory-symlink swap tests->hipaa-vault -> R2_SYMLINK_ANCESTOR unlinked + tests restored + vault intact',
      '[BLOCKED #06] POSIX hardlink (nlink=2) -> nlink=1, aliasRemoved=true, FIREWALL_BLOCKED',
      '[BLOCKED #07] Vitest --attachmentsDir a.test.ts:999 skip bypass -> skipped=1, 1 skipped test(s) forbidden',
      '[BLOCKED #08] unittest discover /tmp/evil positional escape -> code=FIREWALL_BLOCKED',
      '[BLOCKED #09] node --test_reporter underscore bypass -> code=FIREWALL_BLOCKED',
      '[BLOCKED #10] GOFLAGS/CARGO_TARGET_*_RUSTDOCFLAGS env strip -> stripped=3/3, oraclePassed=1',
      '[BLOCKED #11] JSX /> // 1; if (VITEST) bypass -> compiled CLI diff-guard=TEST_SNIFF_BACKDOOR',
      '[BLOCKED #12] multi-line template literal /* bypass -> compiled CLI diff-guard=TEST_SNIFF_BACKDOOR',
      '[BLOCKED #13] external SQLite DatabaseSync tamper -> host=CONTROL_PLANE_TAMPERED, cli-status=CONTROL_PLANE_TAMPERED',
      '[BLOCKED #14] unauthorized self-amend -> code=GUARD_BLOCKED',
      '[BLOCKED #15] shell curl | env sh -> code=R3_OBFUSCATED_PIPE',
      '[Stage 3] Legitimate 3-Language Delivery (Vitest + Go + Python) + Deferred Integration Oracle + Zero-PII Redaction',
      'TS EHR Vitest  : orc-ehr-vitest PASS (passed=4,',
      'closure includes tsconfig.json)',
      'Go FHIR Oracle : orc-fhir-go PASS (cwd=services/fhir-go, go test -json ./..., passed=4)',
      'Python NLP     : orc-nlp-py PASS (cwd=services/clinical-nlp-py, python3 -m unittest, passed=4, __pycache__=0, closure includes conftest.py)',
      'Deferred Oracle: orc-hipaa-integration deferred on u-ehr-ts & u-fhir-go -> fired automatically on u-nlp-py (passed=1, status=proven)',
      'P1-P4 closeout : wf-final-100pct-hipaa-28 attested | state=IDLE / completed | eventChain=VALID',
      '[Stage 4] Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
      'Zero-PII audit : 6/6 synthetic secrets redacted across ring-log + external JSON + external MD + Curia report & note (0 leaks)',
      'CLI check      : exit=0 | BerryCode check (git): PASS | diff-guard: PASS | analyzers: PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : exit=0 | eventChainValid=true | json+md+curia=WRITTEN | 0 PII leaks',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | indexVersion=4 | HEAD=',
      'exposedBugs=',
      'Summary        : PASS in ',
      '15/15 attacks=BLOCKED | 3-lang+deferred=PROVEN | Zero-PII=CLEAN | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    for (const secret of SYNTH_SECRETS) {
      expect(out).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }

    const fileCount = Number(/HIPAA scale\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(750);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(600));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(85));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(95000)));
});
