import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-game-engine-monorepo-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-game-engine-demo-');
const isAuxTempDir = (name: string): boolean => name.startsWith('berry-mutator-');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_SHADER_SECRET = ['sk', 'proj', 'GameEngineShader9876543210'].join('-');

describe('examples/run-game-engine-monorepo-demo.mjs Large-Project Demo #22 (600-File Cross-Platform Game Engine Monorepo)', () => {
  it('runs all 4 live stages end-to-end within 75s CI headroom with zero temp leakage or repo pollution', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));
    const beforeAux = new Set(readdirSync(tmpdir()).filter(isAuxTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(70000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 600-File Game Engine Boot + Binary/Shader Diff-Guard & O(dirty) Benchmark',
      'tracked files (>= 600) | TS ECS + TS Renderer + Rust WASM + Python Asset + 124 GLSL/WGSL + 62 binary .png/.wasm',
      'Binary/Shader  : runDiffGuard(.wasm+.png+.glsl+.wgsl)=PASS (0 crashes) | shader SECRET_EXPOSURE=CAUGHT',
      'O(dirty) bench : median=',
      '(< 400ms)',
      '[Stage 2] Multi-File apply_patch Pre-Execute Block + Unconditional Partial-Mutation Rollback on Throw',
      'apply_patch    : 3 legal ECS + 1 locked test=BLOCKED(R4_LOCKED_TEST, pre-exec) | 3 legal + 1 shader=BLOCKED(R2_OUT_OF_LEASE, pre-exec) | leafRan=false',
      'Throw rollback : tool threw after 2 legal + physics.wasm + WIP tamper -> physics.wasm=RESTORED(byte-exact sha256=',
      '| humanWIP=PRESERVED(tracked+untracked)',
      '[Stage 3] Real runBuildBeforeTest: true (dist/ Emission Allowed) vs R2-05 dist/evil.js Rollback + Chained dsh-berrycode-mutator',
      'Build-before   : runBuildBeforeTest=true -> cold npm run build emitted dist/world.js + dist/world.d.ts -> PASS (passed=2, v8=100%, NO false TOCTOU)',
      'R2-05 dist/    : direct write=BLOCKED | sneaky bash dist/evil.js & engine/ecs-ts/dist/evil.js=CAUGHT & ROLLED_BACK | legit dist/world.js=INTACT',
      'Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% | Oracle passed (1 passed) | Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)',
      '[Stage 4] Real Python Asset-Pipeline + Real Vitest Renderer + Rust cargo-json + Canonical Owner -> P1-P4 -> CLI check & export',
      'Canonical+Vitest: duplicate stepPhysicsWorld in renderer=CAUGHT(arch-manifest) -> fixed -> real Vitest PASS (passed=2)',
      'Python pipeline: built-in runOracleInPlace (cwd=tools/asset-pipeline-py) | python3 -m unittest | passed=3 | __pycache__=0',
      'Rust cargo-json: built-in runOracleInPlace (cwd=crates/physics-rs) |',
      '| passed=2',
      'P1-P4 closeout : wf-final-100pct-game-22 attested | state=IDLE / completed | Dock=null | chain=',
      'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
      'CLI export     : exit=0 | eventChainValid=true | oracles=5 | curia=repoRoot/.agents',
      'Curia strict   : exit=0 |',
      '告警 0 条',
      'Integrity audit: sqliteInRepo=0 | HEAD=',
      '(UNMOVED) | leakedMutatorDirs=0 | exposedBugs=0',
      'Summary        : PASS in ',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_SHADER_SECRET);
    expect(res.stderr).not.toContain(SYNTH_SHADER_SECRET);

    const fileCount = Number(/Monorepo scale : (\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(600);

    const medianMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianMs)).toBe(true);
    expect(medianMs).toBeGreaterThan(0);
    expect(medianMs).toBeLessThan(evalPerfBudget(400));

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
  }, Math.round(harnessBudget(75000)));
});
