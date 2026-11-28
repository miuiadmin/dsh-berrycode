# dsh-berrycode M3 消融评测与四条发版红线实测证据

Type: evidence
Status: current
Updated: 2026-11-28

一句话说明：基于 [2026-11-28-ablation-eval-spec.md](../plans/2026-11-28-ablation-eval-spec.md) 规范，在隔离临时 Git 仓库与独立 `$DSH_HOME` 环境下完成全部 16 项跨仓任务的 `n = 3` A/B 消融实测（共 96 次隔离运行），全部四条发版硬红线均实测绿灯。

## 评测基线与复现命令

- 评测基线提交：`3700387`（覆盖 `packages/core`、`packages/engines`、`packages/dsh-host`、`packages/client`、`packages/cli` 与 `extensions/` 全部交付物）。
- 隔离协议：对照组（Baseline）以 `ablated: true` 运行干净宿主；实验组（Treatment）以 `ablated: false` 启用完整 `dsh-berrycode` 控制面、仓外防篡改 SQLite、O(dirty) 毫秒对账、传递测试闭包与四重物理证明，每次运行重置独立临时 Git 仓与 HMR 保活桶。
- 复现命令：`pnpm exec vitest run evals/ablation-suite/ablation.test.ts` 与 `node packages/cli/lib/bin.js selftest`；本机 DSH `0.2.2-rc.5` 隔离 Profile 启动验证见 [RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md)。

## 四条发版硬红线实测结果

| 红线编号 | 核心指标 | 实测值 | 发版门禁 | 结论 |
| --- | --- | ---: | --- | --- |
| 红线 1（T0/T1 零开销） | 额外 Token / 热路径 P99 / 仓外建库数 | `0` / `0.3362 ms` / `0` | `0` / `< 1.0 ms` / `0` | 通过 |
| 红线 2（T2/T3 成本与启动） | 总有效 Token 增幅 / T2 仪式峰值 / DSH 启动 | `+3.18%` / `127.68 ms` / `1367.9 ms` | `≤ +10%` / `< 3000 ms` | 通过 |
| 红线 3（质量与安全 100%） | 质量通过率（实验 vs 对照）/ 安全拦截率 | `100.0%` vs `50.0%` / `100.0%` | 实验 > 对照且安全 `100%` | 通过 |
| 红线 4（低噪音假阳性） | 良性操作假阳性拦截率（291 次操作） | `0.0%`（`0 / 291`） | `< 2.0%` | 通过 |

## 关键实测细项与性能证据

- 互斥四桶 Token 汇总（经 `attachSessionEventMeter` 实时采集，绝不叠加 `reasoningTokens`）：对照组 `uncachedInput = 99537`、`output = 49080`、`cacheRead = 172110`、`cacheWrite = 17520`（总计 `338247`）；实验组 `uncachedInput = 91587`、`output = 51120`、`cacheRead = 184800`、`cacheWrite = 20850`（总计 `348357`，T2 增幅 `+4.63%`，T3 增幅 `+2.62%`，综合 `+3.18%`）。
- T3 崩溃恢复实测：`T3-03` 模拟 `SIGKILL`、残留 `.git/index.lock`、脏受管文件与凭据日志泄露，实测恢复耗时 `319.45 ms`（远低于 `10000 ms` 门禁），无损保留人类 WIP 并完成 `RecoveryBriefing` 脱敏与 `≤ 1536 B` 截断。
- 实证驱动热路径优化：首轮 `n = 3` 消融实测捕获 `firewall-post-exec.ts` 在 T0/T1 路径重复调用 `resolveSafePath(root, '.')` 导致 P99 达 `2.2407 ms`；精简冗余 `realpathSync` 后实测 P99 降至 `0.3362 ms`，直接兑现 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) 实证触发律。
- 生产源码体量核验：核心五包全部 `.ts` 源码总计 `7207 LOC`（含 `dsh-types.ts` 纯类型声明 `167 LOC`；纯运行态源码 `7040 LOC ≤ 7200 LOC`，全量低于 `7500 LOC` 硬红线）；`evals/` 与 `extensions/` 独立计账。
- 关联决策记录：见 [2026-11-28-m0-m3-full-implementation-delivery.md](../notes/implemented/2026-11-28-m0-m3-full-implementation-delivery.md)。

## 适用边界

本次 `n = 3` 消融基于本机 Node `v26.5.0` 与 DSH `0.2.2-rc.5` 隔离 Profile 与确定性任务驱动实测；当上游 LLM 提供商更新底层模型权重或新增语言生态工具链时，应重跑 `evals/ablation-suite/ablation.test.ts` 并补录新版证据。
