# Agent Note: 升级文档治理至 Curia 2.7.0

Status: implemented

## Problem

本仓此前在 [2026-11-28-adopt-curia-md-2-6.md](./2026-11-28-adopt-curia-md-2-6.md) 中引入 `create-curia 2.6.0`。上游发布 `2.7.0` 后，对文档治理规则、技能载荷与静态检查器做了实质调整：移除 `prose-standard` 技能、`--selftest`、`--suggest-standards` 与组 1 节级双戳门禁，新增只读 `--links-to` 入链查询与 `--health` 腐烂雷达，并在 `AGENTS.md` 通用规则中明确原地翻态优先与反巨行/反易变计数双写纪律。

如不完成升级与全仓口径收口，本仓将与上游检查器及现行标准出现规则漂移，且 `docs/ARCHITECTURE.md`、`docs/ULTRACODE_SPEC.md`、`README.md` 与 `flight-exporter` 相关注释仍指向已移除的 2.6 口径与双戳规范章节。

## Decision

将本仓 Curia 治理基线由 `2.6.0` 升级至 `2.7.0`（上游原版检查器 [check-docs.mjs](../../tools/check-docs.mjs) 零修改替换，sha256 前 8 位 `173555f6`），并在同次收口中同步全仓规则、测试与现行文档：

- **上游载荷与规则对齐**：同步全部 2.7.0 上游规范件，移除已废弃的 `.agents/skills/prose-standard/`，在 [AGENTS.md](../../../AGENTS.md) 保留完整 2.7 通用规则（第 1–8 条）与桥/结构速览骨架，并将原 2.6「并行会话纪律」迁入「本地追加」；保留项目自有 [GLOSSARY.md](../../GLOSSARY.md) 并移除其中已失效的 `--suggest-standards` 与 `prose-standard` 引用。
- **模块设计原地翻态**：按 2.7「原地翻态优先」原则，将已完成全部勾选的 [core/design.md](../../plans/core/design.md)、[engines/design.md](../../plans/engines/design.md) 与 [dsh-host/design.md](../../plans/dsh-host/design.md) 由 `active` 翻为 `done`，不做物理归档。
- **现行标准、入口与测试口径收口**：将 [README.md](../../../README.md)、[ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)、[ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md) 及 `flight-exporter` 注释/单测同步至 Curia 2.7 口径，消除将项目自定双戳惯例指空到 `.agents/README.md` 的语义断指；同步更新 `evals/full-release-smoke.test.ts` 冒烟门禁以校验 2.7 的 `--strict`、`--health`（`10/10` + `AGENTS.md：merged`）与 `--links-to`。
- **保留既有 `dsh-local-dev/RUNBOOK.md` 原位**：[RUNBOOK.md](../../skills/dsh-local-dev/RUNBOOK.md) 享有 Curia 2.7 向后兼容承诺（`--strict` 与 `--health` 零告警），且其 8 处全仓入链中有 7 处位于历史 `research/`、已完结 `plans/` 与已落地 `notes/` 中；保持原地不动，仅将「独立人读运维手册放 `docs/`」作为后续新增文档的纪律。

## Alternatives considered

- **将 `.agents/skills/dsh-local-dev/RUNBOOK.md` 迁至 `docs/` 并删除原目录**：虽可彻底消除 `.claude/skills` / `.codex/skills` 软链下 1 个不含 `SKILL.md` 的子目录，但必须改写 5 份历史调研、已完结计划与已落地决策笔记中的 7 处相对链接（否则触发 `--strict` 断链），违背历史档案只读稳定原则，故暂缓迁移、保留原位兼容。
- **维持 2.6.0 不升级，或手工修补检查器保留节级双戳门禁**：会破坏与上游 `create-curia` 原版检查器的零补丁对拍关系，且错失 `--links-to` 与 `--health` 生命周期/巨行体检能力，落选。

## Consequences

- 本仓与 `create-curia 2.7.0` 保持零补丁对拍：`init --diff` 仅 `AGENTS.md` 一处项目自管差异，`--strict` 零告警、`--health` 上游载荷 `10/10` 且三桥全 `symlink-ok`。
- 现行架构标准、UltraCode 协议标准、根 `README.md` 与 `flight-exporter` 测试口径全部对齐 2.7.0，无指向已删除 2.6 章节或参数的残留。
- 既有历史决策笔记（含 [2026-11-28-adopt-curia-md-2-6.md](./2026-11-28-adopt-curia-md-2-6.md) 与 [2026-11-28-standard-v1-1-gap-closure.md](./2026-11-28-standard-v1-1-gap-closure.md)）及历史调研保持原样，不回溯改写当时的 2.6 实测记录。

## Related

- [2026-11-28-adopt-curia-md-2-6.md](./2026-11-28-adopt-curia-md-2-6.md)
- [2026-11-28-standard-v1-1-gap-closure.md](./2026-11-28-standard-v1-1-gap-closure.md)
- [AGENTS.md](../../../AGENTS.md)
- [Curia 2.7 规范全文](../../README.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
