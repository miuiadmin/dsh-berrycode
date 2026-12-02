import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// 机器自适应安全网：每个用例都真的 spawn 子进程跑 17-leg selftest（git/node/tsc），
// 裸 30s 常量在 2 vCPU CI 上不随机器系数放大。统一走 harnessBudget（本地 2x=30s，CI 放大）。
import { harnessBudget } from '../../../examples/perf-budget.mjs';
import {
  GitWorkspaceEngine,
  runBerrySelftest,
  runDiffGuard,
  runNativeAnalyzers,
  runOracleInPlace,
  runSqliteMigrations,
  SELFTEST_LEG_COUNT,
  SqliteStateStore,
} from '../src/index.js';

const LIVE_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const EXPECTED_LEG_NAMES = [
  'legal_commit_green',
  'diff_guard_blocks_slop_and_backdoors',
  'r1_control_plane_and_credentials',
  'r2_symlink_escape_and_nested_submodule',
  'r4_posix_hardlink_penetration',
  'sqlite_ram_sentinel_external_tamper',
  'hardened_git_ignores_diff_external',
  'unconditional_reconcile_after_error',
  'judge_blocks_zero_tests_and_tampered_helper',
  'sqlite_constraints_and_v1_to_v2_migration',
  'anti_shell_assessment_and_ghost_path',
  'curia_export_passes_strict',
  'v2_five_state_write_lock_and_scoping_allowlist',
  'v2_shell_interpreter_pipe_and_extended_r1',
  'v2_empty_test_body_focused_and_monotonic_repair',
  'v2_dual_track_c5_and_auth_token_atomicity',
  'v2_diff_coverage_and_offline_chain_tamper',
] as const;

function gitStatusPorcelain(): string {
  return execFileSync('git', ['status', '--porcelain'], {
    cwd: LIVE_REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('packages/engines barrel exports & 17-leg selftest engine', () => {
  it('re-exports all Layer 1 engine entrypoints from src/index.ts', () => {
    expect(typeof runSqliteMigrations).toBe('function');
    expect(typeof SqliteStateStore.open).toBe('function');
    expect(typeof GitWorkspaceEngine).toBe('function');
    expect(typeof runDiffGuard).toBe('function');
    expect(typeof runNativeAnalyzers).toBe('function');
    expect(typeof runOracleInPlace).toBe('function');
    expect(typeof runBerrySelftest).toBe('function');
    expect(SELFTEST_LEG_COUNT).toBe(17);
  });

  it(`passes all ${SELFTEST_LEG_COUNT}/${SELFTEST_LEG_COUNT} legs in isolated temp dirs with zero writes to live workspace`, async () => {
    const statusBefore = gitStatusPorcelain();
    const report = await runBerrySelftest();
    const statusAfter = gitStatusPorcelain();

    expect(statusAfter).toBe(statusBefore);
    expect(report.total).toBe(SELFTEST_LEG_COUNT);
    expect(report.legs).toHaveLength(SELFTEST_LEG_COUNT);
    expect(report.legs.map((l) => l.name)).toEqual([...EXPECTED_LEG_NAMES]);
    expect(report.legs.map((l) => l.leg)).toEqual(
      Array.from({ length: SELFTEST_LEG_COUNT }, (_, i) => i + 1),
    );
    for (const leg of report.legs) {
      expect(leg.ok, `Leg ${leg.leg} (${leg.name}) failed: ${leg.detail}`).toBe(true);
      expect(leg.durationMs).toBeGreaterThanOrEqual(0);
      expect(leg.detail.length).toBeGreaterThan(0);
    }
    expect(report.passed).toBe(SELFTEST_LEG_COUNT);
    expect(report.ok).toBe(true);
  }, Math.round(harnessBudget(15_000)));

  it('turns RED on leg 2 (and leg 15) when a sabotaged mute diffGuardFn is injected', async () => {
    const statusBefore = gitStatusPorcelain();
    const report = await runBerrySelftest({
      diffGuardFn: () => ({ ok: true, durationMs: 0, findings: [] }),
    });
    expect(gitStatusPorcelain()).toBe(statusBefore);

    expect(report.ok).toBe(false);
    expect(report.total).toBe(SELFTEST_LEG_COUNT);
    expect(report.passed).toBe(SELFTEST_LEG_COUNT - 2);
    const leg2 = report.legs.find((l) => l.leg === 2);
    expect(leg2?.name).toBe('diff_guard_blocks_slop_and_backdoors');
    expect(leg2?.ok).toBe(false);
    expect(report.legs.filter((l) => !l.ok).map((l) => l.leg)).toEqual([2, 15]);
  }, Math.round(harnessBudget(15_000)));

  it('turns RED on leg 11 when a sabotaged verifyAssessmentHook blindly trusts shell verdicts', async () => {
    const statusBefore = gitStatusPorcelain();
    const report = await runBerrySelftest({
      verifyAssessmentHook: (_repoRoot, _reqs, _oracles, assessment) => ({
        verdict: assessment.verdict,
        overridden: false,
        blockingGaps: [],
      }),
    });
    expect(gitStatusPorcelain()).toBe(statusBefore);

    expect(report.ok).toBe(false);
    expect(report.total).toBe(SELFTEST_LEG_COUNT);
    expect(report.passed).toBe(SELFTEST_LEG_COUNT - 1);
    const leg11 = report.legs.find((l) => l.leg === 11);
    expect(leg11?.name).toBe('anti_shell_assessment_and_ghost_path');
    expect(leg11?.ok).toBe(false);
    expect(report.legs.filter((l) => !l.ok).map((l) => l.leg)).toEqual([11]);
  }, Math.round(harnessBudget(15_000)));

  it('leg 12 invokes real exportFlightReport and validates both generated Curia files against check-docs --strict (ENG-22)', async () => {
    let observedPaths: readonly string[] = [];
    const report = await runBerrySelftest({
      runNativeAnalyzersFn: async (repoRoot, changedPaths, opts) => {
        observedPaths = [...changedPaths];
        return runNativeAnalyzers(repoRoot, changedPaths, opts);
      },
    });

    const leg12 = report.legs.find((l) => l.leg === 12);
    expect(leg12?.ok, leg12?.detail).toBe(true);
    expect(observedPaths).toHaveLength(2);
    expect(observedPaths.some((p) => p.replace(/\\/g, '/').startsWith('.agents/research/'))).toBe(true);
    expect(observedPaths.some((p) => p.replace(/\\/g, '/').startsWith('.agents/notes/implemented/'))).toBe(true);
  }, Math.round(harnessBudget(15_000)));
});
