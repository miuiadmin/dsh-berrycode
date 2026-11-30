import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-telecom-5g-core-ha-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-telecom-5g-demo-');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_TELECOM_SECRET = ['sk', 'proj', 'Telecom5gCoreHaKey32901847'].join('-');

describe('examples/run-telecom-5g-core-ha-demo.mjs Large-Project Demo #32 (1,800-File 5G Telecom Core HA Monorepo Accessed Through a Symlinked Workspace Root + Multi-Module Go go.work + Nested .gitignore Negation + Deep 10-Level Tree + Full BerrycodeConfig Matrix)', () => {
  it('runs all 4 live stages end-to-end through symRepoRoot within 110s CI timeout with zero temp leakage or repo pollution', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(105000)),
    });

    expect(res.error, `Demo spawn error: ${String(res.error)}`).toBeUndefined();
    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      'Large-Project Demo #32: 1,800-File 5G Telecom Core HA Monorepo Accessed Through a Symlinked Workspace Root + Multi-Module Go go.work + Nested .gitignore Negation + Deep 10-Level Tree + Full BerrycodeConfig Matrix',
      'tracked files (>= 1,800) | maxDepth=10 (>= 10) | go.work=[ran/amf-go, ran/smf-go] | .gitignore negation=VERIFIED',
      '[Stage 1] Symlinked Workspace Root (symRepoRoot -> realRepoRoot) + 1,800-File 10-Level O(dirty) & Negated .gitignore Verification',
      'sym==real=TRUE | CLI status(sym+real)=ACTIVE(',
      'O(dirty) bench : median=',
      '(< 1200ms across 5 cycles on ',
      'cpDigest(sym==real)=MATCH',
      'Negated ignore : !critical.gen.ts legalEdit=PASS | unauthEdit=ROLLED_BACK(byte-exact) | ignored rogue.gen.ts=ROLLED_BACK(deleted) | DPDK secret=CAUGHT(SECRET_EXPOSURE)',
      '[Stage 2] Full BerrycodeConfig Matrix (verboseCapsule <= 420 B, periodicAssessInterval: 2, modelRouting eco/frontier/inherit, ablated: true -> restore)',
      '(<=260B, no hint) | verbose=',
      '(<=420B, hint=OK) | overflow=',
      '(<=420B) | T0/sub=0B',
      'Assess interval: periodicAssessInterval=2 -> due@1=false, due@2=true (vs interval=6 due@2=false) | capsule+Dock=SYNCED',
      'Model routing  : eco=fast/implementer_eco | std=standard/implementer_std | highRisk=frontier/implementer_high | R2=frontier(ortho=true) | 1-family=inherit',
      'Ablation mode  : ablated=true -> capsule=0B, Dock=null, tools=hidden -> ablated=false -> capsule=',
      ', Dock=RESTORED',
      '[Stage 3] Real Go go.work Multi-Module (go test -json) + Python unittest + TS node --test (100% V8) + Mid-Run /berry amend Across 3 Slices -> P1-P4 Closeout',
      'Go go.work     : built-in runOracleInPlace (cwd=ran) | go test -json ./amf-go/... ./smf-go/... | RED -> GREEN (passed=6 across 2 modules) + smf cwd=ran/smf-go (passed=3) | customVerifiers=0',
      'Python unittest: built-in runOracleInPlace (cwd=asn1/sim-py) | python3 -m unittest | RED -> GREEN (passed=3) | __pycache__=0',
      'TS node --test : built-in runOracleInPlace | ha-quorum RED -> GREEN (passed=3, V8=100%) + !critical.gen.ts updated + URLLC SLA RED -> GREEN (passed=2, V8=100%)',
      'Mid-run amend  : unauth=BLOCKED(GUARD_BLOCKED) -> /berry amend -> rev=1->2 | retired=[REQ-LEGACY-ALARM, S-3] | added=[AMD-URLLC-SLA] | A3=CONTINUE | replay=BLOCKED',
      'attested | state=IDLE/completed | Dock=null | events=',
      '| eventChain=VALID',
      '[Stage 4] Compiled CLI From Deep 10-Level Symlinked Subdir (symRepoRoot/noc/console-ts/l3/.../l10) + Curia Strict (0 warnings)',
      'CLI check      : cwd=noc/console-ts/l3/l4/l5/l6/l7/l8/l9/l10 (via sym-5g) | exit=0 | zero node:sqlite |',
      '| BerryCode check (git): PASS',
      'CLI status     : cwd=noc/console-ts/l3/l4/l5/l6/l7/l8/l9/l10 (via sym-5g) | exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : cwd=noc/console-ts/l3/l4/l5/l6/l7/l8/l9/l10 (via sym-5g) | exit=0 | eventChainValid=true | rev=2 | oracles=5/5 | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | exposedBugs=',
      'Summary        : PASS in ',
      'files/10-level tree/symRepoRoot | O(dirty)=',
      '| BerrycodeConfig matrix=PASS | Go go.work+Py+TS(100% V8)+/berry amend+P1-P4=PASS | Curia 0 warnings | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_TELECOM_SECRET);
    expect(res.stderr).not.toContain(SYNTH_TELECOM_SECRET);

    const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(1800);

    const maxDepth = Number(/maxDepth=(\d+)/.exec(out)?.[1]);
    expect(Number.isFinite(maxDepth)).toBe(true);
    expect(maxDepth).toBeGreaterThanOrEqual(10);

    const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1200));

    const verboseBytes = Number(/verbose=(\d+)B/.exec(out)?.[1]);
    const overflowBytes = Number(/overflow=(\d+)B/.exec(out)?.[1]);
    expect(verboseBytes).toBeGreaterThan(0);
    expect(verboseBytes).toBeLessThanOrEqual(420);
    expect(overflowBytes).toBeGreaterThan(0);
    expect(overflowBytes).toBeLessThanOrEqual(420);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(105));

    const baseTmp = /Base temp dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const dshHome = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const symMatch = /Symlink root\s+:\s+(.+?)\s+->\s+(.+)/.exec(out);
    expect(baseTmp).toBeTruthy();
    expect(dshHome).toBeTruthy();
    expect(symMatch?.[1]).toBeTruthy();
    expect(symMatch?.[2]).toBeTruthy();
    expect(symMatch![1]).not.toEqual(symMatch![2]);
    expect(existsSync(baseTmp!)).toBe(false);
    expect(existsSync(dshHome!)).toBe(false);
    expect(existsSync(symMatch![1]!)).toBe(false);
    expect(existsSync(symMatch![2]!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(110000)));
});
