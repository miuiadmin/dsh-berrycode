import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-ai-ml-data-pipeline-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-aiml-demo-');

describe('examples/run-ai-ml-data-pipeline-demo.mjs Large-Project Demo #17', () => {
  it('runs all 5 polyglot AI/ML stages against compiled bundles with built-in cwd oracles, zero hostile hook triggers, and zero temp leaks', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(60000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      'Large-Project Demo #17: 300+ File Polyglot AI/ML & Data Engineering Monorepo',
      '[Stage 1] 300+ File AI/ML Monorepo Under 4 Hostile Git Traps',
      'Monorepo scale : files=322 (>= 300) | languages=Python3+CJK-Python3+Go+TS | assets=v1.bin(2048B)+sample.parquet(1024B)+exp.ipynb',
      'Hostile traps  : pre-commit + core.quotepath=true + diff.external + commit.gpgsign=true -> triggers=0',
      'CJK & binary   : rawGit=octal-escaped | GitWorkspaceEngine=UTF-8(pipelines/特征工程-py/src/feature_store.py) | DiffGuard(bin+parquet)=PASS | Prewarmer=',
      '[Stage 2] Built-In python3 -m unittest + InPlaceOracleInput.cwd Across 2 Python Sub-Packages (incl. CJK dir)',
      'Python ETL     : cwd=pipelines/etl-py | conftest.py=LOCKED | RED(fail=',
      '-> GREEN(pass=4, customVerifiers=0)',
      'Python CJK     : cwd=pipelines/特征工程-py | conftest.py=LOCKED | RED(fail=',
      'Py anti-slop   : except-pass=BLOCKED(EMPTY_CATCH) | assert-True=BLOCKED(TEST_SKIP_OR_TAUTOLOGY) | __pycache__=0',
      '[Stage 3] Built-In go test -json + cwd in services/ingestor-go + TS SDK node --test V8 Coverage',
      'Go Ingestor    : cwd=services/ingestor-go | go test -json | RED(fail=',
      '-> GREEN(pass=4)',
      'TS Control SDK : cwd=sdk/control-ts | node --test TAP | RED(fail=',
      'v8Cov=',
      '[Stage 4] Racy-Git Same-Size Same-Mtime Binary Model Weight Rollback + Secret Redaction in Flight Export',
      'Racy-Git bin   : models/weights/v1.bin (size=2048B, same-mtime) -> BLOCKED(R2_NON_GOAL) | byte-for-byte rollback=VERIFIED',
      'Secret redact  : 4 dynamic ML keys -> ringLog=REDACTED | external(.json+.md)=100% REDACTED | curia(report+note)=100% REDACTED',
      '[Stage 5] P1–P4 Closeout + Compiled CLI check / status / export --json --curia + Zero Hostile Hook Audit',
      'verdict=READY_FOR_100PCT_CLOSEOUT | state=IDLE / completed',
      'chain=VALID | sentinel=OK',
      'CLI 1/3 check  : exit=0 | BerryCode check (git): PASS',
      'CLI 2/3 status : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI 3/3 export : exit=0 | eventChainValid=true | redacted=4/4 | check-docs --strict:',
      '告警 0 条',
      'Hook audit     : triggers=0 | trapsIntact=4/4 (pre-commit, core.quotepath=true, diff.external, commit.gpgsign=true) | __pycache__=0 | .dsh=absent',
      'Summary        : PASS in ',
      'files=322 | pyUnittest(etl+cjk)+goTestJson+tsNodeV8+racyGitBin+redact+curia=verified | hostileTriggers=0 | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const v8CovPct = Number(/v8Cov=([\d.]+)%/.exec(out)?.[1]);
    expect(Number.isFinite(v8CovPct)).toBe(true);
    expect(v8CovPct).toBeGreaterThanOrEqual(80);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(45));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(65000)));
});
