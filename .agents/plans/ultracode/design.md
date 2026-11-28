# ultracode（T3 全自动旗舰模式与强制 Workflow 门禁）总体设计

Type: spec
Status: superseded
Updated: 2026-11-28
Version: 1.0.0
Superseded-by: [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)

> **已取代说明**：本文件作为早期分拆草稿已于 v1.2.0 退役并保留原样供历史溯源——UltraCode 唯一权威协议标准见 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)（`v1.2.0`），宿主侧 `workflow-assess-gate.ts` 与 `workflow-templates.ts` 代码设计已合并归入 [dsh-host/design.md](../dsh-host/design.md)（`v1.1.0`），裁决依据见 [2026-11-28-architecture-v1-2-resilience-upgrade.md](../../notes/implemented/2026-11-28-architecture-v1-2-resilience-upgrade.md)。

一句话说明：定义 T3 UltraCode 模式的宿主编排协议、`workflow-assess-gate.ts` 前后台回执捕获、跨轮返工防死循环熔断、Curia 取代链读取与原版双戳对齐细则。

## 背景

上位协议标准见 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)（`v1.1.0`）。本设计规格将其下沉为 M2 可直接编码的宿主门禁与降级细节（关闭审计项 P1-01、P1-02、P1-05、P1-07）。

## 范围

- 包含：`packages/dsh-host/src/bridges/workflow-assess-gate.ts`、两大强制 Workflow 的 Schema 校验器与脚本模板、UltraCode 协议在 `skills/berry-scope/SKILL.md` 与 `skills/berry-review/SKILL.md` 中的正向配方落位。
- 不包含：新增第 5 个独立 Skill、新增第 7 张 SQLite 表或修改本仓原版 Curia 检查器。

## 契约

### 1. 严格命名与 Schema 唯一口径（关闭 P1-01）

- 桥接模块路径唯一固定为 `packages/dsh-host/src/bridges/workflow-assess-gate.ts`。
- 需求逐项评估状态枚举唯一固定为 `'VERIFIED_100' | 'PARTIAL' | 'MISSING' | 'DRIFTED'`（严禁任何位置出现带百分号的 `VERIFIED_100%`）。
- 强制 Workflow 名称唯一固定为：`ultracode-preflight-discovery` 与 `ultracode-progress-assessment`。

### 2. 前台与后台 `workflow` 双路径被动回执捕获（关闭 P1-02）

- **前台同步路径**：在 `tools/post-execute` 捕获 `toolName === 'workflow'` 且非 `run_in_background` 的执行结果，提取 `meta.name` 与返回的 JSON 载荷，通过 Zod Schema 校验后原子落库。
- **后台异步路径**：若模型调用 `workflow` 时传入 `run_in_background: true`，在 `tools/post-execute` 解析返回的 `job_id` 并登记内存/保活表 `pendingWorkflowJobs.set(jobId, { runId, workflowName, startedEpoch })`；随后在 `tools/post-execute` 捕获 `toolName === 'job_output'` 且返回终态结果时，按 `job_id` 关联回原 Workflow 类型、校验 Zod Schema 并完成同等原子记账。
- **原子落库动作（`ultracode-progress-assessment`）**：
  1. `runs.last_assess_workflow_id = <executionOrJobId>`；
  2. `runs.last_assess_epoch = runs.workspace_tree_epoch`；
  3. `runs.last_assess_verdict = result.verdict`；
  4. `runs.units_done_since_assess = 0`；
  5. 写入不可变 `events(kind = 'assessment', payload_json = JSON.stringify(result))`。

### 3. A2 周期持久化与跨轮返工防死循环熔断（关闭 P1-02）

- **A2 周期评估触发**：每个原子 Task 在 `VERIFYING` 绿灯合入主干后，原子执行 `runs.units_done_since_assess += 1`；当 `units_done_since_assess >= assessIntervalUnits`（默认 `4`）时，下一次 `berry_step` 返回提示并阻断新单元领取，强制先执行 `ultracode-progress-assessment`。崩溃重启后直接从 SQLite 恢复计数。
- **跨轮 `REMEDIATION_REQUIRED` 防死循环熔断**：
  - 评估返回 `REMEDIATION_REQUIRED` 且存在 `remediationTasks` 时，宿主计算本次未闭合缺口集合的规范化指纹 `gapSignature = sha256(sorted(reqId + ':' + status + ':' + normalizedGap))` 并递增 `runs.remediation_rounds`；
  - 若 `runs.remediation_rounds >= maxRemediationRounds`（默认 `3`），或与上一轮 `assessment` 事件的 `gapSignature` 完全一致：禁止继续自动注入补救任务，直接经 FSM 边 #10 切入 `PAUSED`（`last_assess_verdict = 'PAUSE_FOR_HUMAN'`）并生成 1 页人类决策简报；
  - 若评估返回 `CONTINUE`、`REFINE_NEXT_SLICE` 或 `READY_FOR_100PCT_CLOSEOUT`，原子将 `runs.remediation_rounds` 清零。

### 4. Curia 取代链读取与原版双戳对齐（关闭 P1-05、P1-07）

- Stage 0 `codebase-mapper` 与 Stage 3 `requirement-100pct-auditor` 调用引擎层 `resolveCuriaDocument(path)`：凡扫描 `.agents/` 或 `docs/` 命中带 `Type:` 与 `Status: superseded` 的文档，自动沿 `Superseded-by:` 解析至现行终点再送入分析上下文，严禁将过时规范作为现行依据。
- 节级双戳对齐：凡写入本仓或目标 Curia 仓 `.agents/plans/<模块>/design.md` 的验收记录，严格落盘 Curia 2.6 原版双戳格式——`> Verified: yyyy-mm-dd · <commit> · N/N · tests M` 与 `> Quality reviewed: workflow:<workflowId> <摘要>`，确保原版 `check-docs.mjs --strict` 零告警通过；运行态只读导出 `.berrycode/STATUS.md` 可使用 `> Assessed-by-workflow: <workflowId>`。

### 5. `selftest` 合成反例覆盖

`selftest.ts` 针对 `workflow-assess-gate.ts` 必跑 4 条合成反例：① `ultracode_clarified === 0` 试图进入 `EXECUTING` 必被拒；② `last_assess_epoch < workspace_tree_epoch` 试图调 `berry_step(close)` 或 `update_goal(complete)` 必被拒；③ 评估结论含任一 `PARTIAL` 项试图关单必被拒；④ 连续 3 轮 `REMEDIATION_REQUIRED` 必触发 `PAUSED` 熔断。

## 验收标准

- [ ] `workflow-assess-gate.ts` 单测覆盖前台 `workflow` 与后台 `workflow + job_output` 两种回执记账路径
- [ ] 单测验证 `VERIFIED_100` 校验通过、`VERIFIED_100%` 被 Zod 严格拒绝
- [ ] 单测验证 A2 `units_done_since_assess` 跨进程重启不丢计数，且 `remediation_rounds >= 3` 或重复 `gapSignature` 必触发 `PAUSED`
- [ ] 单测验证 Curia `Superseded-by:` 多跳取代链自动追到现行终点，且输出的双戳通过原版 `check-docs.mjs --strict`
- [ ] `selftest` 4 条 UltraCode 合成坏样例全部触发拦截

## 适用边界

在未挂载 `dsh-tool-workflow` 的极简 DSH Profile 中，本模块自动降级为并发拉起 3 个只读隔离 `ctx.subagents.startActivation` 并执行同一 Zod Schema 校验与原子记账，绝不退化为主控自评。
