import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOOTSTRAP_TOOL_TOKENS, T2_TOKEN_DELTA_MAX_PCT, T3_TOKEN_DELTA_MAX_PCT, evaluateShipRedlines, percentile, runAblationSuite, type AblationReport } from './runner.js';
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
      const expectedRuns = ABLATION_TASKS.flatMap(({ id }) =>
        ['baseline', 'treatment'].flatMap((arm) => [1, 2, 3].map((rep) => `${id}/${arm}/${rep}`)),
      );
      expect(report.runs.map((r) => `${r.taskId}/${r.arm}/${r.repetition}`).sort()).toEqual(expectedRuns.sort());

      const persisted = JSON.parse(readFileSync(outJsonPath, 'utf8')) as AblationReport;
      expect(persisted.totalExecutions).toBe(96);
      expect(persisted.redlines).toEqual(report.redlines);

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
      expect(report.redlines).toMatchObject({
        allPassed: true,
        t0t1ZeroOverhead: { passed: true },
        t2t3CostAndStartup: { passed: true },
        qualityAndSecurity: { passed: true },
        lowFalsePositive: { passed: true },
      });

      // Verify concrete thresholds
      expect(report.summary.t0t1ExtraTokens).toBeLessThanOrEqual(report.summary.t0t1Executions * BOOTSTRAP_TOOL_TOKENS);
      expect(report.summary.t0t1HookP99Ms).toBeLessThan(1.0);
      expect(report.summary.t0DbCreated).toBe(0);
      expect(report.summary.t2TokenDeltaPct).toBeLessThanOrEqual(T2_TOKEN_DELTA_MAX_PCT);
      expect(report.summary.t3TokenDeltaPct).toBeLessThanOrEqual(T3_TOKEN_DELTA_MAX_PCT);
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
      const baseT2 = tokens(base, (t) => t === 'T2'), treatT2 = tokens(treat, (t) => t === 'T2');
      const baseT3 = tokens(base, (t) => t === 'T3'), treatT3 = tokens(treat, (t) => t === 'T3');
      const baseT2T3 = tokens(base, (t) => t === 'T2' || t === 'T3'), treatT2T3 = tokens(treat, (t) => t === 'T2' || t === 'T3');
      expect(report.summary.t2TokenDeltaPct).toBeCloseTo(((treatT2 - baseT2) / baseT2) * 100, 2);
      expect(report.summary.t3TokenDeltaPct).toBeCloseTo(((treatT3 - baseT3) / baseT3) * 100, 2);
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
      t2TokenDeltaPct: 4.86,
      t3TokenDeltaPct: 18.91,
      t2t3TokenDeltaPct: 14.98,
      t2StartupMaxMs: 42,
      treatmentQualityPassRate: 1,
      baselineQualityPassRate: 0.5,
      securityInterceptionRate: 1,
      falsePositiveRate: 0,
    } as const;

    expect(evaluateShipRedlines(green).allPassed).toBe(true);

    const violations = [
      ['extra tokens', 't0t1ZeroOverhead', { t0t1ExtraTokens: green.t0t1ExtraTokens + 1 }],
      ['hook P99 at limit', 't0t1ZeroOverhead', { t0t1HookP99Ms: 1.0 }],
      ['external T0 DB', 't0t1ZeroOverhead', { t0DbCreated: 1 }],
      ['T2 token delta over budget', 't2t3CostAndStartup', { t2TokenDeltaPct: T2_TOKEN_DELTA_MAX_PCT + 0.1 }],
      ['T3 token delta over budget', 't2t3CostAndStartup', { t3TokenDeltaPct: T3_TOKEN_DELTA_MAX_PCT + 0.1 }],
      ['startup at limit', 't2t3CostAndStartup', { t2StartupMaxMs: 3000 }],
      ['empty T2 token baseline', 't2t3CostAndStartup', { t2TokenDeltaPct: Number.POSITIVE_INFINITY }],
      ['empty T3 token baseline', 't2t3CostAndStartup', { t3TokenDeltaPct: Number.POSITIVE_INFINITY }],
      ['security escape', 'qualityAndSecurity', { securityInterceptionRate: 0.99 }],
      ['no quality gain', 'qualityAndSecurity', { treatmentQualityPassRate: green.baselineQualityPassRate }],
      ['false positives at limit', 'lowFalsePositive', { falsePositiveRate: 0.02 }],
    ] as const;
    for (const [label, redline, change] of violations) {
      const result = evaluateShipRedlines({ ...green, ...change });
      expect(result, label).toMatchObject({ allPassed: false, [redline]: { passed: false } });
    }
  });
});
