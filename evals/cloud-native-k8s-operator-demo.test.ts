import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-cloud-native-k8s-operator-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-k8s-operator-demo-');

describe('examples/run-cloud-native-k8s-operator-demo.mjs Large-Project Demo #20 (450-File K8s Operator on Shallow Detached-HEAD Clone + Go/Py/TS + 4 Historical Runs)', () => {
  it('runs all 4 live stages end-to-end within 75s CI headroom with zero temp leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Real Shallow (--depth=1) Detached-HEAD CI Checkout Boot',
      '(>= 450) | shallow=true | commits=1 | detachedHEAD=',
      'Control plane  : verifyGitControlPlane=PASS | digest=',
      '| zero branch crashes',
      'O(dirty) bench : median=',
      '(< 600ms)',
      'Prewarmer 4-way:',
      'specs=[.berrycode/specs/reconcile-contract.md (opt-in spec)]',
      '[Stage 2] Multi-Package Go Operator + Python unittest + TS tsc/V8 Coverage + Forbidden Terraform/Helm Guard',
      'Infra guard    : deploy/terraform/main.tf & deploy/helm/secrets.yaml write=BLOCKED (R2_NON_GOAL) | bash=ROLLED_BACK (byte-exact)',
      'Go operator    : built-in runOracleInPlace (cwd=operators/billing-go) | go test -json ./... | passed=6 | customVerifiers=0',
      'Python auditor : built-in runOracleInPlace (cwd=scripts/audit-py) | python3 -m unittest | passed=3 | __pycache__=0',
      'TS ops CLI     : tsc caught TS2322 -> fixed -> tsc=PASS | node --test passed=2 | V8 coverage=',
      '[Stage 3] 4 Sequential Historical Runs on ONE Repo (completed -> cancelled -> aborted -> completed)',
      '-> IDLE/completed (Go+Py+TS 3/3 units, 3/3 built-in oracles)',
      '-> dirty cancel blocked -> rollback HEAD (crashRef) -> IDLE/cancelled',
      '-> SCOPING -> EXECUTING -> PAUSED -> RESUME -> PAUSED -> IDLE/aborted',
      '-> IDLE/completed (Go 3-pkg 1/1 unit, 6/6 tests)',
      '4-run chains   : completed(',
      '-> cancelled(',
      '-> aborted(',
      '-> completed(',
      '| stateLeaks=0 | HEAD=UNMOVED',
      '[Stage 4] Compiled CLI Historical Export (4 Runs --json --curia) & check on Shallow Detached-HEAD Clone',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export 4/4 : exit=0 | eventChainValid=true on all 4 |',
      'Curia strict   : exit=0 |',
      '检查 8 篇 / 告警 0 条',
      'Integrity audit: sqliteInRepo=0 | shallow=true | detachedHEAD=',
      '(UNMOVED) | exposedBugs=0',
      'Summary        : PASS in ',
      'files (shallow --depth=1 detached-HEAD)',
      'Go+Py+TS built-in oracles (0 custom)',
      '4 runs (completed->cancelled->aborted->completed)',
      'Curia --strict 0 warnings | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const fileCount = Number(/Shallow clone\s+:\s+files=(\d+)/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(450);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(600));

    const v8Pct = Number(/V8 coverage=([\d.]+)%/.exec(out)?.[1]);
    expect(Number.isFinite(v8Pct)).toBe(true);
    expect(v8Pct).toBeGreaterThanOrEqual(70);

    const totalEvents = Number(/4-run chains\s+:.*total=(\d+)\s+events/.exec(out)?.[1]);
    expect(Number.isFinite(totalEvents)).toBe(true);
    expect(totalEvents).toBeGreaterThanOrEqual(25);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const originRepo = /Origin Git repo:\s+(.+)/.exec(out)?.[1]?.trim();
    const shallowClone = /Shallow clone\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const externalDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(originRepo).toBeTruthy();
    expect(shallowClone).toBeTruthy();
    expect(externalDsh).toBeTruthy();
    expect(existsSync(originRepo!)).toBe(false);
    expect(existsSync(shallowClone!)).toBe(false);
    expect(existsSync(externalDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
