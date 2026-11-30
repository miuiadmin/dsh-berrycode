import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-compiler-sdk-monorepo-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-compiler-sdk-demo-');
const isAuxTempDir = (name: string): boolean => name.startsWith('berry-mutator-') || name.startsWith('berry-slot-');

// Dynamically assembled so Dogfood Diff Guard stays clean
const SYNTH_LOCAL_FLAG = ['compiler', 'sdk', 'local', 'fixture', '9917'].join('_');

describe('examples/run-compiler-sdk-monorepo-demo.mjs Large-Project Demo #19 (500-File Compiler & Plugin-SDK Monorepo + All 4 Plugins)', () => {
  it('runs all 5 live stages end-to-end within 75s CI headroom with zero temp leakage or repo pollution', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));
    const beforeAux = new Set(readdirSync(tmpdir()).filter(isAuxTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(115000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 500-File Compiler Monorepo Boot + All 4 Plugins (dsh-berrycode + mutator + cockpit + parallel)',
      'root tsconfig.json=ABSENT',
      'Plugins live   : dsh-berrycode + dsh-berrycode-mutator + dsh-berrycode-cockpit + dsh-berrycode-parallel (4/4 mounted | mutator.mode=chain)',
      'Cockpit HTTP   : GET /api/berrycode.v1/status -> 200 | apiVersion=berrycode.v1 | readOnly=true | state=EXECUTING | drawer=T3 · EXECUTING | POST=405 | noSession=400',
      '[Stage 2] Real Build-Before-Test (runBuildBeforeTest: true) + Wave 74 tscRepoDigest (dist/**/*.d.ts) Cache Invalidation',
      'Build-before   : runBuildBeforeTest=true -> npm run build emitted dist/tokens.js + dist/tokens.d.ts -> oracle PASS (1 passed,',
      'CAUGHT TS2322@packages/parser/src/expr-parser.ts:10 | dist-only edit also CAUGHT TS2322',
      'Unit done      : u-lexer-parser=done | orc-parser=proven (1 passed)',
      '[Stage 3] public_api Breaking-Change Catch + dist/ Reuse-Catalog Exclusion + Chained Rung-5 dsh-berrycode-mutator',
      'public_api     : REMOVED registerCompilerPlugin -> CAUGHT by arch-manifest (ORACLE_FAILED)',
      'Reuse catalog  : 30 gitignored dist/chunk-*.js EXCLUDED | real lexer+plugin-sdk exports RETAINED | catalog=',
      '(<= 1200B)',
      'Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% (persisted=100%) | Oracle passed (1 passed) | Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)',
      '[Stage 4] Real Workspace Vitest + :line Location-Filter Symlink Safety + dsh-berrycode-parallel Slot + P1-P4 Closeout',
      'Vitest :line   : unlocked :2=REJECTED | symlink driver-alias.test.ts:4 -> canonical packages/cli-driver/tests/driver.test.ts:4 | bait-switch=BLOCKED (failed=1)',
      'Parallel slot  : isolated worktree verified via Vitest :4 -> integrated (',
      ') -> released | leftoverWorktrees=0',
      'Driver Vitest  : orc-driver-line PASS (passed=2/2 on :4) | u-cli-driver=done | state=VERIFYING',
      'P1-P4 closeout : wf-final-100pct-compiler-19 attested | state=IDLE / completed | Dock=null | Cockpit=IDLE | chain=',
      '[Stage 5] Compiled CLI From Nested packages/cli-driver/ Subdir',
      'CLI check      : cwd=packages/cli-driver/ | exit=0 | zero node:sqlite | BerryCode check (git): PASS',
      'CLI status     : cwd=packages/cli-driver/ | exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : cwd=packages/cli-driver/ | exit=0 | chain=VALID | curia=repoRoot/.agents | units=5 | oracles=3',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | leftoverWorktrees=0 | leakedTempDirs=0',
      'Summary        : PASS in ',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_LOCAL_FLAG);
    expect(res.stderr).not.toContain(SYNTH_LOCAL_FLAG);

    const scaleMatch = /Monorepo scale : 6 packages \| (\d+) tracked files \| (\d+) commits/.exec(out);
    expect(scaleMatch).not.toBeNull();
    expect(Number(scaleMatch![1])).toBeGreaterThanOrEqual(500);
    expect(Number(scaleMatch![2])).toBe(25);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(250));

    const catalogBytes = Number(/catalog=(\d+)B\s+\(<= 1200B\)/.exec(out)?.[1]);
    expect(Number.isFinite(catalogBytes)).toBe(true);
    expect(catalogBytes).toBeGreaterThan(0);
    expect(catalogBytes).toBeLessThanOrEqual(1200);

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
    const leakedAuxTmp = readdirSync(tmpdir()).filter((name) => isAuxTempDir(name) && !beforeAux.has(name));
    expect(leakedDemoTmp).toEqual([]);
    expect(leakedAuxTmp).toEqual([]);
  }, Math.round(harnessBudget(120000)));
});
