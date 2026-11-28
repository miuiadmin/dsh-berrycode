# dsh-berrycode

> 面向 **DeepSeek Harness (DSH)** 的原生进程内工程自治控制面微内核——专供**精准编程、超长全自动稳定执行、大型项目深度开发、规范开发与反屎山架构治理**。

## 核心指标与设计预算

- **5 态 14 边 FSM**：`IDLE` / `SCOPING` / `EXECUTING` / `VERIFYING` / `PAUSED`
- **6 + 1 强类型仓外 SQLite 表**：`$DSH_HOME/berrycode/repos/<hash>/state.db`（WAL + 短同步事务 + RAM 哨兵防篡改 + `user_version` 在线迁移器）
- **≤ 3 按需工具（Run 内单向锁存）**：`berry_plan`、`berry_step`、`berry_recall`（T0/T1 = 0 工具，避免击穿 KV-Cache）
- **≤ 7,200 LOC 核心生产源码（硬红线 ≤ 7,500，100% TypeScript）**：四层严格单向解耦微内核，Layer 0 零外部/零 Node I/O 依赖
- **T0 / T1 严格 0 B 隐身**：日常问答与局部小改零注入、零 Dock、热路径 P99 < 1.0ms
- **五大终极工程不变量**：
  1. **100% 不遗漏（Zero Omission）** — Requirement-to-Proof 覆盖图 + 人类独占令牌 `reconcileAmendment` 原子修订
  2. **100% 不走偏（Zero Drift）** — 仓外控制面 + 写前 4 条零误报红线（含敏感凭据与硬链接）+ 全非只读工具 O(dirty) 对账 + 加固 Git
  3. **100% 不屎山（Zero Slop）** — 5-Rung 逐级证伪 + `<100ms` Diff-Hunk 守卫 + 传递式测试底座闭包冻结 + 机器报告 0 用例必红 + V8/LCOV 覆盖率 + 3 桶 Flaky 鉴伪
  4. **架构优秀（Architectural Excellence）** — Opt-in 架构适应度 + Wave 0 契约前置 + 零 LLM 上下文预热与 Living Reuse Catalog + 宿主直调 `workflowEngine` 四重物理证明
  5. **可持续发展（Sustainable Compounding）** — FTS5 活体台账 + 无损崩溃取证恢复（MTTR < 10s）+ 仓外黑匣子战报导出 + 12 腿 `selftest` 与消融门禁

## 四档渐进开发体验

| 档位 | 命令 / 触发 | 典型场景 | 常驻 Prompt | 锁存工具 |
| --- | --- | --- | ---: | ---: |
| **T0: Ghost Chat** | 无活跃 Run + 问答/阅读 | 代码解释、架构讨论 | 0 B | 0 |
| **T1: Silent Fast-Path** | 无活跃 Run + 1–3 文件小改 | 快速修小 Bug、局部微调 | 0 B | 0 |
| **T2: Deep-Track** | `/berry <需求>` | 跨多文件功能、中大型重构（15m–2h） | ≤ 260/420 B | 2 |
| **T3: UltraCode Mode** | `/berry ultracode <目标>`（别名 `/ultracode`、`/berry marathon`） | 旗舰 100% 全自动大型研发：先深度 `workflow` 研究并**一次性澄清** → 无人值守 100% 闭环 → **每次进度评估强制走 `workflow` 模式** | ≤ 260/420 B | 3 |

## 文档与工作区规范

本项目文档采用 **Curia MD 2.6** 两根管理（规则入口见 [`AGENTS.md`](./AGENTS.md)，规范全文见 [`.agents/README.md`](./.agents/README.md)）：`docs/` 存放现行标准与外部事实，`.agents/` 存放计划、调研、决策笔记、技能与归档。

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — **《`dsh-berrycode` 终极架构白皮书（v1.2）》**（`Type: standard` / `v1.2.0`，经两轮 18-Agent 深度对抗审计与本机 DSH `0.2.2-rc.5` 源码核验收敛的唯一权威架构基线）
- [`docs/ULTRACODE_SPEC.md`](./docs/ULTRACODE_SPEC.md) — **《`UltraCode` 全自动旗舰模式协议规范（v1.2）》**（`Type: standard` / `v1.2.0`，宿主直调 `workflowEngine` 前置深度预研 → 一次性批量澄清 → 100% 零妥协研发 → 分层检查点强制评估与四重物理证明）
- [`.agents/plans/2026-11-28-m0-m3-implementation-plan.md`](./.agents/plans/2026-11-28-m0-m3-implementation-plan.md) — **《`dsh-berrycode` M0 到 M3 实施总计划》**（`Type: plan` / `active`，唯一活跃执行清单）
- [`.agents/research/2026-11-28-benchmark-tools-and-dsh-source-survey.md`](./.agents/research/2026-11-28-benchmark-tools-and-dsh-source-survey.md) — **《七大标杆工具与 DSH 0.2.2-rc.5 源码级深度研究档案》**（`Type: survey`）
- [`.agents/research/2026-11-28-v1-2-adversarial-audit.md`](./.agents/research/2026-11-28-v1-2-adversarial-audit.md) — **《`dsh-berrycode` v1.1.0 二轮深度对抗审计与架构升维调研》**（`Type: survey`）

## 当前阶段

- **Status**：Architecture Ratified (`v1.2.0`) — 两轮对抗审计与全部文档基线已落盘闭环，待启动 **M0（`@berrycode/core` 纯内核与依赖方向 CI 门禁）**。
