# dsh-berrycode M0 到 M3 实施总计划

Type: plan
Status: active
Updated: 2026-11-28

一句话说明：承接架构与 UltraCode 现行标准，按 M0 到 M3 四阶段补齐全部 P0 到 P2 计划遗漏并完成 `dsh-berrycode` 编码、真机实装与消融验收。

## 背景

项目总体架构以 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md)（`v1.0.0`）为准，UltraCode 旗舰模式以 [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md)（`v1.0.0`）为准。Git 建仓、对拍档 `.git/hooks/pre-commit`、[GLOSSARY.md](../GLOSSARY.md) 术语基线与过时路径清理已在基线提交 `17ed06f` 落地；立项审计 [2026-11-28-plan-omission-audit.md](../research/2026-11-28-plan-omission-audit.md) 检出 19 项工程与治理遗漏（P0 10 项、P1 7 项、P2 2 项），本计划将其剩余待闭合项编入分阶段可验证清单，作为当前唯一活跃执行计划。

## 步骤

### 阶段 0：编码前置清障与契约补全（关闭 P0-01 至 P0-10、P1-01、P1-04、P1-05、P2-01、P2-02）

1. 修订两份 `docs/` 标准至 `v1.1.0` 并同批落盘决策笔记：修复 SQLite `CHECK (col IS NULL OR ...)`、补全 5 处 SQL 断层与 FTS5 同步触发器、修正 FSM 图表与缺失边、裁决 `skills/` 数量上限与反黑洞双戳口径、对齐命令面与 `README.md` 别名、校准 M0 到 M3 LOC 分摊（关闭 P0-01、P0-02、P0-05、P1-01、P1-04、P1-05、P1-06、P2-02）。
2. 按 Curia 固定形态建好四个核心模块设计文档（均 `Type: spec`、`Version: 1.0.0`，采用节级完成态双戳追踪）：`plans/core/design.md`（关闭 P0-04、P0-05、P0-09）、`plans/engines/design.md`（关闭 P0-02、P0-06、P0-07、P0-08、P0-09、P1-07）、`plans/dsh-host/design.md`（关闭 P0-03、P0-07、P1-03）、`plans/ultracode/design.md`（关闭 P1-01、P1-02、P1-05）（同步关闭 P2-01）。
3. 编写本地 DSH 隔离 Profile 挂载与 Real-Host 验收手册 `.agents/skills/dsh-local-dev/RUNBOOK.md`（关闭 P0-10）。验证：执行 `node .agents/tools/check-docs.mjs --strict` 与 `--selftest` 全部退出码 0。

### 阶段 M0：纯内核与契约骨架（`@berrycode/core`）

1. 搭建 pnpm Monorepo 脚手架、TypeScript 配置与 CI 依赖方向 AST 门禁（强阻断 Layer 0 任何 Node I/O 与 `@deepseek-ai/*` 导入）。
2. 实现 `packages/core` 全部纯模块：完整类型与端口契约、5 态穷举 FSM、需求覆盖图与 `reconcileAmendment`、T0 到 T3 分档与模型感知微胶囊编译器、4 条写前红线与 3 阶梯故障归约器。
3. 验证：100% 离线毫秒单测覆盖全部迁移边、异常分支与依赖方向门禁。

### 阶段 M1：最小闭环引擎与 DSH MVP（T0 到 T2）

1. 实现 `packages/engines`：6+1 强类型 `sqlite-store`（含 `busy_timeout`、会话锁与 FTS5 同步触发器）、`git-workspace`（临时 `GIT_INDEX_FILE` Post-Bash 真理对账、`.git/info/exclude` 自动排除与快照回滚）、`diff-guard`、`native-analyzers`（含自动探测 `.agents/tools/check-docs.mjs --strict`）、`judge-runner`（不可变裁判树、Monorepo 依赖复用、0 用例空集必红、多语言覆盖率降级与 Red Receipt 豁免矩阵）与 `selftest` 合成夹具引擎。
2. 实现 `packages/dsh-host`：`DshHostCapabilities` 统一探测与费用探针、Cordis 原生扩展服务、2 工具单向锁存（`berry_plan`、`berry_step`）、4 条红线 `pre-execute` 与 `tools.guard`、`post-execute` 对账、`stop-gate`、`/berry` 命令面与 HMR 资源保活。
3. 验证：装入本机 DSH 0.2.2-rc.5 隔离 Profile 实测——T0/T1 严格 0 B 与 P99 < 1.0ms；真机拦截 `bash` 偷改测试、`process.env.VITEST` 后门、0 用例假绿与 `update_goal(complete)` 绕过；`selftest` 全绿。

### 阶段 M2：UltraCode 旗舰全自动引擎（T3）

1. 实现 `ctx.goals` 唯一续跑集成、Fresh Subagent 调度（`maxDepth` 与 `childId` 策略注册表）、预热 Worktree 槽位池（≤ 2）与 Single-Writer 整合门、3 阶梯修复与 DAG `blocked_by_upstream` 级联保护、Git-First 崩溃恢复与 FTS5 活体台账。
2. 实现 `workflow-assess-gate.ts` 与 UltraCode 两大强制 Workflow 模板（含 Curia 取代链读取、A2 周期持久化计数、跨轮 `maxRemediationRounds` 熔断、后台 `workflow` 回执捕获及 `selftest` 反例覆盖）。
3. 实现 `packages/client` 极简前端（单行 Dock 胶囊与右侧栏状态抽屉，T0/T1 零渲染）。
4. 验证：实测 `/berry ultracode` 走通深度调研、一次性澄清、多 Slice 15+ 原子任务闭环与强制 Workflow 进度评估；模拟 `SIGKILL`、连续 `compaction` 与 `/berry amend` 在 10 秒内无损续跑。

### 阶段 M3：端到端消融基准与可选扩展生态

1. 新建 `.agents/plans/yyyy-mm-dd-ablation-eval-spec.md` 定义 10 到 20 个跨仓评测任务、评分器与推理模型成本采集口径（关闭 P2-02 剩余消融规格项）。
2. 实现 `packages/cli`（`check / status / debt / rollback / selftest`）、`/berry ablate` 与官方可选扩展示范（`mutator` / `cockpit` / `parallel`，不计入核心 7,500 LOC 上限）。
3. 验证：实测结果落盘 `.agents/research/`，全部满足四条发版红线（T0/T1 0 Token、T2/T3 总 Token 增幅 ≤ +10%、安全红线 100%、假阳性 < 2%、启动 < 3s）。

## 未完成事项

- [x] 阶段 0.1：将 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) 与 [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) 修订至 `v1.1.0` 并补记 [2026-11-28-standard-v1-1-gap-closure.md](../notes/implemented/2026-11-28-standard-v1-1-gap-closure.md)，一次性闭合 SQL 三值逻辑与 5 处断层、FSM 缺边、Skill 数量上限、双戳口径、命令面、`README.md` 别名与 LOC 预算分摊（P0-01、P0-02、P0-05、P1-01、P1-04、P1-05、P1-06、P2-02）
- [x] 阶段 0.2：建立 [core/design.md](./core/design.md)、[engines/design.md](./engines/design.md)、[dsh-host/design.md](./dsh-host/design.md)、[ultracode/design.md](./ultracode/design.md) 四份模块设计规格，补全核心类型、3 工具 Zod 契约、Post-Bash 工作树快照、多窗口会话锁、裁判树依赖复用、非 JS/TS 覆盖率降级、Red Receipt 豁免矩阵、费用探针与 UltraCode 熔断规则（P0-03、P0-04、P0-06、P0-07、P0-08、P0-09、P1-02、P1-03、P1-07、P2-01）
- [x] 阶段 0.3：编写 [dsh-local-dev/RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md) 本地隔离 Profile 开发与 Real-Host 验收手册（P0-10）
- [ ] 阶段 M0：搭建 pnpm Monorepo 脚手架、CI 依赖方向门禁与 `@berrycode/core` 全部纯内核实现及 100% 离线单测
- [ ] 阶段 M1：实现 `@berrycode/engines` 与 `packages/dsh-host`（T0 到 T2）并通过本机 DSH 0.2.2-rc.5 真机拦截与 `selftest` 验收
- [ ] 阶段 M2：实现 T3 UltraCode 全自动引擎、`workflow-assess-gate` 与极简 `packages/client`，通过 15+ 任务全链路与崩溃续跑实测
- [ ] 阶段 M3：完成消融评测规格（P2-02）、`packages/cli`、可选扩展与四条发版红线实测报告落盘
