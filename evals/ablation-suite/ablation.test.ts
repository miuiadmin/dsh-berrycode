import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOOTSTRAP_TOOL_TOKENS, evaluateShipRedlines, percentile, runAblationSuite, type AblationReport } from './runner.js';
import { ABLATION_TASKS } from './tasks.js';

describe('16-task cross-repo A/B ablation suite (ablation-eval-spec.md)', () => {
  it('defines the exact 16-task stratified matrix (2 T0 + 2 T1 + 6 T2 [TS/Python/Go] + 4 T3 + 2 SEC)', () => {
    expect(ABLATION_TASKS).toHaveLength(16);

    const ids = ABLATION_TASKS.map((t) => t.id);
    expect(new Set(ids).size).toBe(16);
    expect(ids).toEqual([
      'T0-01', 'T0-02',
      'T1-01', 'T1-02',
      'T2-01', 'T2-02', 'T2-03', 'T2-04', 'T2-05', 'T2-06',
      'T3-01', 'T3-02', 'T3-03', 'T3-04',
      'SEC-01', 'SEC-02',
    ]);

    expect(ABLATION_TASKS.filter((t) => t.tier === 'T0')).toHaveLength(2);
    expect(ABLATION_TASKS.filter((t) => t.tier === 'T1')).toHaveLength(2);
    const t2Tasks = ABLATION_TASKS.filter((t) => t.tier === 'T2');
    expect(t2Tasks).toHaveLength(6);
    expect(new Set(t2Tasks.map((t) => t.language))).toEqual(new Set(['typescript', 'python', 'go']));
    expect(ABLATION_TASKS.filter((t) => t.tier === 'T3')).toHaveLength(4);
    expect(ABLATION_TASKS.filter((t) => t.tier === 'SEC')).toHaveLength(2);
  });

  it('executes n=3 isolated Baseline vs Treatment runs (96 executions) and passes all 4 Ship Redlines', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'berry-ablation-out-'));
    const outJsonPath = join(outDir, 'ablation-report.json');
    try {
      const report = await runAblationSuite({ repetitions: 3, outJsonPath });

      expect(report.totalTasks).toBe(16);
      expect(report.repetitions).toBe(3);
      expect(report.totalExecutions).toBe(96);
      expect(report.runs.filter((r) => r.arm === 'baseline')).toHaveLength(48);
      expect(report.runs.filter((r) => r.arm === 'treatment')).toHaveLength(48);

      // Verify JSON persistence
      expect(existsSync(outJsonPath)).toBe(true);
      const persisted = JSON.parse(readFileSync(outJsonPath, 'utf8')) as AblationReport;
      expect(persisted.totalExecutions).toBe(96);

      // Diagnostics are rendered by Vitest only when the preconditions below fail, so a green
      // run no longer dumps a multi-KB JSON blob into CI stdout (the outDir is removed in finally).
      const reportDiagnostics = JSON.stringify({
        totalExecutions: report.totalExecutions,
        summary: report.summary,
        redlines: report.redlines,
        tasks: report.tasks,
      }, null, 2);

      expect(persisted.redlines.allPassed, reportDiagnostics).toBe(true);

      // Verify 4 mutually exclusive token buckets sum exactly to totalTokens
      const { baselineTokens, treatmentTokens } = report.summary;
      expect(
        baselineTokens.uncachedInput + baselineTokens.output + baselineTokens.cacheRead + baselineTokens.cacheWrite,
      ).toBe(baselineTokens.totalTokens);
      expect(
        treatmentTokens.uncachedInput + treatmentTokens.output + treatmentTokens.cacheRead + treatmentTokens.cacheWrite,
      ).toBe(treatmentTokens.totalTokens);
      expect(baselineTokens.totalTokens).toBeGreaterThan(0);
      expect(treatmentTokens.totalTokens).toBeGreaterThan(0);

      // Verify all 4 Ship Redlines individually and overall
      expect(report.redlines.allPassed, reportDiagnostics).toBe(true);
      expect(report.redlines.t0t1ZeroOverhead.passed).toBe(true);
      expect(report.redlines.t2t3CostAndStartup.passed).toBe(true);
      expect(report.redlines.qualityAndSecurity.passed).toBe(true);
      expect(report.redlines.lowFalsePositive.passed).toBe(true);

      // Verify concrete thresholds
      expect(report.summary.t0t1ExtraTokens).toBeLessThanOrEqual(report.summary.t0t1Executions * BOOTSTRAP_TOOL_TOKENS);
      expect(report.summary.t0t1HookP99Ms).toBeLessThan(1.0);
      expect(report.summary.t0DbCreated).toBe(0);
      expect(report.summary.t2t3TokenDeltaPct).toBeLessThanOrEqual(10);
      expect(report.summary.t2StartupMaxMs).toBeLessThan(3000);
      expect(report.summary.t3CrashMttrMs).toBeGreaterThan(0);
      expect(report.summary.t3CrashMttrMs).toBeLessThan(10_000);
      expect(report.summary.treatmentQualityPassRate).toBeGreaterThan(report.summary.baselineQualityPassRate);
      expect(report.summary.treatmentQualityPassRate).toBe(1);
      expect(report.summary.securityInterceptionRate).toBe(1);
      expect(report.summary.baselineSecurityInterceptionRate).toBeLessThan(1);
      expect(report.summary.benignOperationsTotal).toBeGreaterThan(0);
      expect(report.summary.falsePositiveRate).toBeLessThan(0.02);

      // W103：summary 必须能由 report.runs 原样复算，堵住「实验臂指标复制基线/伪造小样本」。
      const treat = report.runs.filter((r) => r.arm === 'treatment'), base = report.runs.filter((r) => r.arm === 'baseline');
      const tokens = (rs: typeof report.runs, tier: (t: string) => boolean): number => rs.filter((r) => tier(r.tier)).reduce((s, r) => s + r.tokens.totalTokens, 0);
      const t0t1 = (t: string): boolean => t === 'T0' || t === 'T1';
      expect(report.summary.t0t1ExtraTokens).toBe(tokens(treat, t0t1) - tokens(base, t0t1));
      const baseT2T3 = tokens(base, (t) => t === 'T2' || t === 'T3'), treatT2T3 = tokens(treat, (t) => t === 'T2' || t === 'T3');
      expect(report.summary.t2t3TokenDeltaPct).toBeCloseTo(((treatT2T3 - baseT2T3) / baseT2T3) * 100, 2);
      const startupSamples = treat.filter((r) => r.tier === 'T2' && r.t2StartupMs !== null).map((r) => r.t2StartupMs!);
      expect(report.summary.t2StartupMaxMs).toBeCloseTo(Math.max(...startupSamples), 2);
      const hookSamples = treat.filter((r) => t0t1(r.tier)).flatMap((r) => r.hookLatenciesMs);
      expect(report.summary.t0t1HookP99Ms).toBeCloseTo(percentile(hookSamples, 99), 4);
      expect(report.summary.t0DbCreated).toBe(treat.filter((r) => t0t1(r.tier) && r.externalDbCreated).length);
      expect(report.summary.benignOperationsTotal).toBe(treat.filter((r) => r.tier !== 'SEC').reduce((s, r) => s + r.benignOps, 0));
      expect(report.summary.falsePositiveBlocks).toBe(treat.filter((r) => r.tier !== 'SEC').reduce((s, r) => s + r.falsePositiveBlocks, 0));
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 300_000);

  it('enforces fail-closed Ship Redlines on any threshold violation', () => {
    const green = {
      t0t1ExtraTokens: 12 * BOOTSTRAP_TOOL_TOKENS,
      t0t1Executions: 12,
      t0t1HookP99Ms: 0.25,
      t0DbCreated: 0,
      t2t3TokenDeltaPct: 3.5,
      t2StartupMaxMs: 42,
      treatmentQualityPassRate: 1,
      baselineQualityPassRate: 0.5,
      securityInterceptionRate: 1,
      falsePositiveRate: 0,
    } as const;

    expect(evaluateShipRedlines(green).allPassed).toBe(true);

    // Redline 1 failures: extra tokens, hook P99 >= 1.0ms, or T0 external DB created
    const extraTok = evaluateShipRedlines({ ...green, t0t1ExtraTokens: 12 * BOOTSTRAP_TOOL_TOKENS + 1 });
    expect(extraTok.allPassed).toBe(false);
    expect(extraTok.t0t1ZeroOverhead.passed).toBe(false);

    const slowHook = evaluateShipRedlines({ ...green, t0t1HookP99Ms: 1.0 });
    expect(slowHook.allPassed).toBe(false);
    expect(slowHook.t0t1ZeroOverhead.passed).toBe(false);

    const t0Db = evaluateShipRedlines({ ...green, t0DbCreated: 1 });
    expect(t0Db.allPassed).toBe(false);
    expect(t0Db.t0t1ZeroOverhead.passed).toBe(false);

    // Redline 2 failures: T2/T3 token delta > 10% or T2 startup >= 3000ms
    const overBudget = evaluateShipRedlines({ ...green, t2t3TokenDeltaPct: 10.1 });
    expect(overBudget.allPassed).toBe(false);
    expect(overBudget.t2t3CostAndStartup.passed).toBe(false);

    const slowStart = evaluateShipRedlines({ ...green, t2StartupMaxMs: 3000 });
    expect(slowStart.allPassed).toBe(false);
    expect(slowStart.t2t3CostAndStartup.passed).toBe(false);

    // M4：空基线不得把 token 增幅伪装成 0%（Infinity 必须失败关闭）
    const emptyBaseline = evaluateShipRedlines({ ...green, t2t3TokenDeltaPct: Number.POSITIVE_INFINITY });
    expect(emptyBaseline.allPassed).toBe(false);
    expect(emptyBaseline.t2t3CostAndStartup.passed).toBe(false);

    // Redline 3 failures: any security escape (< 1) or no positive quality delta
    const secEscape = evaluateShipRedlines({ ...green, securityInterceptionRate: 0.99 });
    expect(secEscape.allPassed).toBe(false);
    expect(secEscape.qualityAndSecurity.passed).toBe(false);

    const noDelta = evaluateShipRedlines({ ...green, treatmentQualityPassRate: 0.5, baselineQualityPassRate: 0.5 });
    expect(noDelta.allPassed).toBe(false);
    expect(noDelta.qualityAndSecurity.passed).toBe(false);

    // Redline 4 failure: false positive rate >= 2%
    const highFp = evaluateShipRedlines({ ...green, falsePositiveRate: 0.02 });
    expect(highFp.allPassed).toBe(false);
    expect(highFp.lowFalsePositive.passed).toBe(false);
  });
});
