# Agent Note: 架构与 UltraCode 标准升版至 v1.1.0 并闭合立项遗漏

Status: implemented

## Problem

立项遗漏审计 [2026-11-28-plan-omission-audit.md](../../research/2026-11-28-plan-omission-audit.md) 在进入 M0 编码前实测检出 19 项规格断层与内部冲突，包括 Node 24 SQLite `CHECK (col IN (NULL, ...))` 三值逻辑静默放行非法字符串、FTS5 外部内容表缺失同步触发器、5 态 FSM 缺失 `SCOPING → PAUSED` 与 `VERIFYING → SCOPING` 边、`skills/` 上限与第 5 个 Skill 冲突、反黑洞双戳与本仓原版 Curia 检查器冲突，以及 M2 LOC 预算倒挂。

## Decision

将 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) 与 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md) 同批由 `v1.0.0` 升级至 `v1.1.0`，并落地以下五项关键裁决：

- SQLite 约束与同步补全：将可空枚举 `CHECK` 全部改为 `CHECK (col IS NULL OR col IN (...))`，补齐会话锁（`owner_session_id`/`owner_pid`/`lease_expires_at`）、`active_unit_id`、`units_done_since_assess`、`remediation_rounds`、`spent_tokens`、`oracles.dirty_epoch`、`ledger_notes.ceiling` 与 3 条 FTS5 `AFTER INSERT/DELETE/UPDATE` 同步触发器，并在 Node 24 `node:sqlite` 实测通过。
- FSM 展开为 5 态 14 边：保持 5 个状态不变，修正 ASCII 图箭头指向，显式补齐 `SCOPING → PAUSED` 与 `VERIFYING → SCOPING` 两条边，并在命令面补 `/berry cancel` 与 `/berry abort`，消除 `/berry status --assess` 与 0 Token 瞬查的语义冲突。
- 维持 `skills/` 硬上限 `≤ 4`：不新增第 5 个 `berry-ultracode` Skill，将 UltraCode 前置预研与一次性澄清并入 `berry-scope`，将 3 路强制进度评估并入 `berry-review`，避免破坏提示词与技能预算上限。
- 对齐 Curia 2.6 原版双戳口径：模块 `design.md` 严格使用原版 `check-docs.mjs` 认可的 `> Verified:` 与 `> Quality reviewed: workflow:<id> ...`，零修改检查器；`> Assessed-by-workflow:` 仅用于运行态只读导出物 `.berrycode/STATUS.md`。
- 校准核心源码预算分摊：总核心生产源码维持 `≤ 7,500 LOC` 不变，调整阶段分摊为 `M0 1,800 + M1 2,700 + M2 2,400 + M3 600`，并明示 `evals/` 与独立可选扩展插件包不计入核心 7,500 LOC 上限。

## Alternatives considered

- 上调 `skills/` 上限至 5 以保留独立 `skills/berry-ultracode/SKILL.md`：会增加模型技能路由歧义且与 `berry-scope`/`berry-review` 产生职责重叠，落选。
- 修改本仓 `.agents/tools/check-docs.mjs` 使其接受 `> Assessed-by-workflow:` 作为第二戳：会破坏与上游 `create-curia 2.6.0` 原版检查器（sha256 `19db3342`）的零补丁对拍关系，增加升级维护债，落选。
- 在标准文本中继续折叠 FSM 边为 10 行：掩盖 `PAUSED` 多目标出口且漏掉 `REFINE_NEXT_SLICE` 与预研挂起路径，落选。

## Consequences

- 两份现行标准在字段名、枚举值（`VERIFIED_100`）、桥接文件名（`workflow-assess-gate.ts`）、状态机与预算口径上恢复 100% 一致，可无歧义下沉到四份模块 `plans/<模块>/design.md`。
- 原版 Curia 检查器零修改保持与上游对拍，后续升级只需直换脚本。

## Related

- [2026-11-28-plan-omission-audit.md](../../research/2026-11-28-plan-omission-audit.md)
- [2026-11-28-m0-m3-implementation-plan.md](../../plans/2026-11-28-m0-m3-implementation-plan.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
