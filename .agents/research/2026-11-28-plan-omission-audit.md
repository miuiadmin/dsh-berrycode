# dsh-berrycode 架构标准与开发计划遗漏审计

Type: survey
Status: current
Updated: 2026-11-28

一句话说明：基于 Curia 2.6 工作区规范与 Node 24 实测，对现行架构标准、UltraCode 协议及 M0 到 M3 开发计划进行逐项遗漏与一致性审计，产出按优先级分级的待补齐清单。

## 问题

`dsh-berrycode` 已接入 Curia 2.6 文档工作区并将架构与 UltraCode 协议升格为现行标准，但在进入 M0 编码前，需要核验现有标准之间是否存在自相矛盾、从架构到可编码落地之间是否存在规格断层，以及 Curia 文档治理面是否仍有空缺。

## 方法与来源

- 检查基线：2026-11-28 仓内提交 `17ed06f` 基线文件，包括 [AGENTS.md](../../AGENTS.md)、[README.md](../../README.md)、[docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)（`v1.0.0`）、[docs/ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md)（`v1.0.0`）、[2026-11-28-benchmark-tools-and-dsh-source-survey.md](./2026-11-28-benchmark-tools-and-dsh-source-survey.md)、[2026-11-28-adopt-curia-md-2-6.md](../notes/implemented/2026-11-28-adopt-curia-md-2-6.md)、[GLOSSARY.md](../GLOSSARY.md) 与 [check-docs.mjs](../tools/check-docs.mjs)。
- 机械实测：执行 `node .agents/tools/check-docs.mjs --health`、`--suggest-standards`、`--strict`、`--selftest`、`git status`，以及在 Node 24 内置 `node:sqlite` 中实测 DDL 的 `CHECK` 约束行为。

## 结论

Curia 2.6 基础接入已就位（载荷 14/14 齐全、三桥 `symlink-ok`、`--strict` 告警 0 条、`--selftest` 全项通过、`docs/` 标准 2 篇、候选 0 篇），但跨文档核对与编码可行性审查共检出 **19 项真实遗漏与规格冲突**（P0 阻断 M0/M1 编码 10 项、P1 阻断 M2 UltraCode 落地 7 项、P2 文档治理完善 2 项），均需在对应阶段编码前闭合，统一纳入活跃总计划 [2026-11-28-m0-m3-implementation-plan.md](../plans/2026-11-28-m0-m3-implementation-plan.md)。

## 证据与出处

### P0：阻断 M0 / M1 编码（10 项）

| 编号 | 遗漏或冲突 | 出处 | 影响与修复方向 |
| --- | --- | --- | --- |
| P0-01 | SQLite `CHECK (col IN (NULL, ...))` 三值逻辑缺陷：`runs.outcome` 与 `runs.last_assess_verdict` 在 Node 24 `node:sqlite` 实测放行任意非法字符串 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §5.1 | 状态机终态与评估结论失去数据库级强校验；须改为 `CHECK (col IS NULL OR col IN (...))` |
| P0-02 | SQL Schema 与正文谓词 5 处断层：`oracles.status` 与 `proof_status` 命名不一致；`MaxDirtyEpoch(o)` 无持久化列；`dep_index` 无 `status` 列不能迁 `retired`；`ledger_notes` 缺 `ceiling` 且外部内容表 `ledger_notes_fts` 缺同步触发器；`runs` 缺 `session_id` 与 `active_unit_id` | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §3.3、§4.1、§4.5、§5.1 | M1 建表后 FTS5 检索恒空或报 `SQLITE_CORRUPT_VTAB`，覆盖图谓词无法落库；须在引擎设计中补齐 DDL 与同步触发器并反哺标准 |
| P0-03 | 3 个锁存工具（`berry_plan`、`berry_step`、`berry_recall`）缺失完整 Zod 入参、子动作枚举、`output.schema/render` 与统一错误码表 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §5.3、§8.1 | M1 无法编码实现 `tools.ts`；须落入 `plans/dsh-host/design.md` |
| P0-04 | Layer 0 接口大量引用未定义类型（`TurnSignal`、`RunSnapshot`、`DomainEvent`、`StateTx`、`AmendmentReconcileInput` 等），`classifyTier` 缺 T0 到 T1 切换规则、`ModelProfile` 映射表与微胶囊精确格式 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §3.3、§5.3 | 直接阻断 M0 `@berrycode/core` 编码与离线单测；须落入 `plans/core/design.md` |
| P0-05 | 5 态 FSM ASCII 图把 `all_5_pass` 箭头画在 `PAUSED → IDLE` 上（与迁移表错位），且缺失 `SCOPING → PAUSED`（预研挂起/预算耗尽）与 `VERIFYING → SCOPING`（`REFINE_NEXT_SLICE`）两条边，同时命令面缺 `/berry cancel` 与 `/berry abort` | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §5.2、§7.1；[ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) §3.2 | M0 纯状态机迁移表与 M2 UltraCode 流转存在死角；须修正标准图与迁移表并补命令入口 |
| P0-06 | Post-Bash 真理对账依赖 `git write-tree`（仅读暂存区而非工作树），且缺并发或后台 `bash` 写盘边界及回滚基线定义 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4.2 | 会漏检未暂存改动或回滚误伤合法工作树内容；须改用临时 `GIT_INDEX_FILE` 快照工作树并明确后台任务策略 |
| P0-07 | 多 DSH 窗口并发访问同一仓库 `.dsh/berrycode/state.db` 缺会话锁租约与 `PRAGMA busy_timeout` 策略，且目标业务仓缺自动写入 `.git/info/exclude` 契约 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §5.1；[调研档案](./2026-11-28-benchmark-tools-and-dsh-source-survey.md) §1.3 | 并发窗口触发 `SQLITE_BUSY` 或跨窗污染，且未排除目录会被 Post-Bash 误判为 R1 控制面越界写入引发自锁 |
| P0-08 | 不可变裁判树与预热 Worktree 槽位池如何复用 Monorepo 依赖目录（`node_modules`、`.venv`、`target`）及 lockfile 变更刷新协议缺失 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §2、§4.3 | M1 `judge-runner.ts` 在真实仓库无法跑通依赖解析，或叠加生产 Diff 时误剔除合法新增测试 |
| P0-09 | 非 JS/TS 语言的 Rung 5 V8 覆盖率降级判定与 Red Receipt 豁免矩阵（纯重构、Wave 0 类型前置、静态 Oracle、TS/Rust 编译期红灯判定）缺失 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4.3、§5.1 | M1 在非 Node 仓库或纯重构任务中会卡死 I3 关单门禁 |
| P0-10 | 缺少 DSH 0.2.2-rc.5 隔离 Profile 本地安装与 Real-Host 验收手册（Git 建仓、`17ed06f` 基线与对拍档 `.git/hooks/pre-commit` 已落地验证） | [AGENTS.md](../../AGENTS.md)「本地追加」；[采用笔记](../notes/implemented/2026-11-28-adopt-curia-md-2-6.md)「Consequences」 | 阻断 M1 真机可重复验收；须补齐 `.agents/skills/dsh-local-dev/RUNBOOK.md` |

### P1：阻断 M2 UltraCode 落地（7 项）

| 编号 | 遗漏或冲突 | 出处 | 影响与修复方向 |
| --- | --- | --- | --- |
| P1-01 | 评估枚举与文件名漂移：正文写 `VERIFIED_100%` 而 Schema 写 `VERIFIED_100`；桥接文件同时存在 `workflow-assessment-gate.ts` 与 `workflow-assess-gate.ts` 两种拼写 | [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) §2、§3.2、§4.1、§5；[ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §8.1 | 导致评估回执 Zod 校验必败与引用错位；统一收口为 `VERIFIED_100` 与 `workflow-assess-gate.ts` |
| P1-02 | UltraCode 连续 `REMEDIATION_REQUIRED` 缺跨轮防无限循环熔断，A2 周期计数（`N = 4`）无持久化列，后台运行 `workflow` 再经 `job_output` 收回结果时缺回执捕获规格 | [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) §2、§3.2、§4.1；[ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §5.1 | 超长运行存在死循环烧预算与重启丢计数风险；须在 `runs` 补周期计数与 `maxRemediationRounds` 熔断 |
| P1-03 | `runs.spent_usd` 与 `--budget <usd>` 缺少 DSH 宿主费用与 Token 用量探针契约，无价格表时缺退化为 Token 预算规则 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §5.1、§6.1 | 预算上限暂停边失去可靠数据源 |
| P1-04 | `skills/` 数量硬上限（`≤ 4`）与清单冲突：`ARCHITECTURE.md` 已列 4 个，`ULTRACODE_SPEC.md` 另增 `skills/berry-ultracode/SKILL.md` 成为第 5 个 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §3.2、§8.1；[ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) §5 | 违反文档预算红线；须决策合并进 4 槽位或显式更新标准上限并记决策笔记 |
| P1-05 | 反黑洞双戳命名冲突：`ARCHITECTURE.md` 写 `> Assessed-by-workflow:`，而本仓原版 [check-docs.mjs](../tools/check-docs.mjs) 强制校验 `design.md` 第二戳为 `> Quality reviewed:` | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4.5；[check-docs.mjs](../tools/check-docs.mjs) `checkDesignStamps` | `design.md` 盖戳时会被 `--strict` 拦截；须统一为 `design.md` 用 `> Quality reviewed: workflow:<id> ...`，运行态导出物另行约定 |
| P1-06 | M2 阶段 LOC 预算倒挂（1,400 LOC 扣去 Client 600 与 UltraCode 400 仅余 400 LOC 承接 8 个重型引擎模块），且 M3 可选扩展插件与 `evals/` 统计口径未明示 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §8.1、§8.2；[ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) §5 | 实施期必然击穿阶段预算；须在总计划中重新校准各里程碑 LOC 分摊并明示总上限仅计核心生产源码 |
| P1-07 | `berrycode selftest` 与 Curia 取代链解析未在 CLI 目录说明与 M0 到 M3 路线图中明确交付节点 | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §4.5、§8.1、§8.2 | 编码期易遗漏落地；须在总计划 M1/M2 验收项显式锚定 |

### P2：Curia 2.6 文档治理完善（2 项）

| 编号 | 遗漏或冲突 | 出处 | 影响与修复方向 |
| --- | --- | --- | --- |
| P2-01 | `.agents/plans/` 缺少核心模块设计文档 `plans/<模块>/design.md`（总计划已落盘，[GLOSSARY.md](../GLOSSARY.md) 占位词已在 `17ed06f` 替换） | [plans/README.md](../plans/README.md) | 缺少模块级契约落点与节级双戳载体；须补建 `core` / `engines` / `dsh-host` / `ultracode` 四份 `design.md` |
| P2-02 | 两份标准文档间仍有若干事实双写与措辞细节漂移（`/berry status --assess` 与 0 Token 瞬查语义冲突、`README.md` 漏 `/berry marathon` 别名、M3 消融套件缺任务规格） | [README.md](../../README.md)；[ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §7.1；[ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) §3.2 | 违反一事实一归属；随 P0/P1 标准 `v1.1.0` 修订与 M3 规格补齐同批收敛 |

## 适用边界

本审计仅覆盖 2026-11-28 静态文档与本机 SQLite 约束实测，尚未覆盖 M0 编码启动后的真实类型检查、DSH 0.2.2-rc.5 活体运行态行为与 10 万行级 Monorepo 实跑压测；对应风险将在各阶段验收中以实测证据闭环。
