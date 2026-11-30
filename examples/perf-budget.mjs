/**
 * CLI / E2E 演示的「机器自适应性能预算」唯一归属（零依赖、无 I/O 副作用）。
 *
 * 背景：演示与 CLI 检查里形如 `assert.ok(medianDirtyMs < 1500, …)` 的耗时红线，
 * 记录的是**开发机**实测值。本机（多核 / 本地盘）上它是真红线；GitHub 2 vCPU runner
 * 上同样的代码慢 5–10 倍，于是出现"代码没坏、CI 恒红"的假信号
 * （2026-11-30 Wave 89 后三次 Release 恒红的真实根因）。
 *
 * 口径（见 .agents/notes/implemented/2026-11-30-e2e-perf-budget-machine-adaptive.md）：
 * - 本地默认 `BERRY_E2E_PERF_BUDGET=0` → 预算 = 原始阈值，**严苛不变**；
 * - CI 设机器系数（GitHub 2 vCPU 实测 `10`）→ 预算 = 原始阈值 × 系数；
 * - 系数只放大、不缩小：预算恒 ≥ 原始阈值；
 * - 演示侧另按规模分级：< 5000 文件的小规模演示仍守原阈值。
 */

const posScale = (raw, fallback = 1) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 1 ? n : fallback;
};

/** 大规模 git 级操作的预算系数（CI 设 BERRY_E2E_PERF_BUDGET）。 */
export const e2ePerfScale = (env = process.env) => posScale(env.BERRY_E2E_PERF_BUDGET, 1);

/** 单进程微基准（T0 热路径、pre-execute hook、recall、index 扫描）的预算系数。 */
export const machineScale = (env = process.env) => posScale(env.BERRY_E2E_MACHINE_BUDGET, e2ePerfScale(env));

/** 大规模端到端预算：< 5000 文件保持不变，否则按机器系数放大（只放大不缩小）。 */
export const perfBudget = (originalMs, files = Number.POSITIVE_INFINITY, env = process.env) =>
  files < 5000 ? originalMs : originalMs * e2ePerfScale(env);

/** 单进程微基准预算（CI 与本地可分别设定）。 */
export const machineBudget = (originalMs, env = process.env) => originalMs * machineScale(env);

/**
 * 进程/用例的**安全网超时**（不是性能断言）：本地至少 2×、CI 按机器系数放大。
 * 目的仅是避免"演示还没跑完就被 kill"，不影响任何性能红线判定。
 */
export const harnessBudget = (originalMs, env = process.env) => originalMs * Math.max(2, e2ePerfScale(env));
