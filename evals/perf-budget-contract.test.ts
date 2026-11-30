import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  e2ePerfScale,
  harnessBudget,
  machineBudget,
  machineScale,
  perfBudget,
} from '../examples/perf-budget.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 机器自适应性能预算的契约：本地严苛、CI 按系数放大、只放大不缩小。
// 这组断言是 W90 的回归锁 —— 一旦有人把预算做成"永远放宽"，本地口径会立刻变红。
describe('examples/perf-budget.mjs — machine-adaptive E2E perf budget contract', () => {
  it('1. Local default keeps the original (strict) thresholds', () => {
    expect(e2ePerfScale({})).toBe(1);
    expect(machineScale({})).toBe(1);
    expect(perfBudget(1500, 20000, {})).toBe(1500);
    expect(machineBudget(40, {})).toBe(40);
  });

  it('2. CI factors scale budgets upward (never shrink), including invalid/narrow values', () => {
    expect(perfBudget(1500, 20000, { BERRY_E2E_PERF_BUDGET: '5' })).toBe(7500);
    expect(machineBudget(40, { BERRY_E2E_MACHINE_BUDGET: '10' })).toBe(400);
    // 小于等于 1 的系数一律按 1 处理：预算下限恒为原始阈值
    expect(e2ePerfScale({ BERRY_E2E_PERF_BUDGET: '0.5' })).toBe(1);
    expect(e2ePerfScale({ BERRY_E2E_PERF_BUDGET: 'not-a-number' })).toBe(1);
    expect(perfBudget(1500, 20000, { BERRY_E2E_PERF_BUDGET: '-3' })).toBe(1500);
  });

  it('3. Small repos (< 5000 files) stay strict even under CI factors — scale must justify the allowance', () => {
    expect(perfBudget(250, 1200, { BERRY_E2E_PERF_BUDGET: '10' })).toBe(250);
    expect(perfBudget(350, 4999, { BERRY_E2E_PERF_BUDGET: '10' })).toBe(350);
    expect(perfBudget(350, 5000, { BERRY_E2E_PERF_BUDGET: '10' })).toBe(3500);
  });

  it('4. harnessBudget is a safety-net timeout (>= 2x locally) and never below the raw timeout', () => {
    expect(harnessBudget(175000, {})).toBe(350000);
    expect(harnessBudget(175000, { BERRY_E2E_PERF_BUDGET: '5' })).toBe(875000);
    expect(harnessBudget(1000, { BERRY_E2E_PERF_BUDGET: '0.1' })).toBeGreaterThanOrEqual(1000);
  });

  it('5. machineScale falls back to the E2E factor when only BERRY_E2E_PERF_BUDGET is set', () => {
    expect(machineScale({ BERRY_E2E_PERF_BUDGET: '5' })).toBe(5);
    expect(machineScale({ BERRY_E2E_PERF_BUDGET: '5', BERRY_E2E_MACHINE_BUDGET: '10' })).toBe(10);
  });

  it('6. Call-site shape: never wrap the measured value in a budget helper (the scale factor cancels and CI stays strict)', () => {
    const offenders: string[] = [];
    for (const f of readdirSync(join(REPO_ROOT, 'evals')).filter((n) => n.endsWith('.test.ts'))) {
      const src = readFileSync(join(REPO_ROOT, 'evals', f), 'utf8');
      // 先压平空白再判定：跨行换行（`expect(\n  evalPerfBudget(x),\n)`）同样是包裹实测值，逐行匹配会漏。
      // 跳过本文件（本文件用字面量喂 helper，从不包裹实测值）。
      if (f === 'perf-budget-contract.test.ts') continue;
      if (/expect\(\s*(?:evalPerfBudget|perfBudget|machineBudget)\(/.test(src.replace(/\s+/g, ' '))) offenders.push(f);
    }
    expect(offenders, `measured value must be unwrapped; found: ${offenders.join(', ')}`).toEqual([]);
  });
});
