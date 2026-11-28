# Agent Note: 引入 Curia MD 2.6.0 管理工作区文档

Status: implemented

## Problem

`dsh-berrycode` 已沉淀架构白皮书、UltraCode 协议规范与标杆研究档案，即将进入多阶段编码与多智能体协作阶段；项目缺少统一的文档归属、头块约定、过时取代链与静态自检入口，人与各类编码智能体容易把过程文档、决策因果与外部契约混放。

## Decision

通过上游 `miuiadmin/curia-md` 的 `curia-v2.6.0` 生成器初始化 Curia 2.6 文档工作区，建立 `.agents/` 与 `docs/` 两根布局、三条符号链接桥（`CLAUDE.md`、`.claude/skills`、`.codex/skills`）及原版零依赖检查器 [check-docs.mjs](../../tools/check-docs.mjs)（sha256 前 8 位 `19db3342`）。

在 [AGENTS.md](../../../AGENTS.md) 保留上游「通用规则 / 桥 / 结构速览」三节完整骨架，将项目名占位替换为 `dsh-berrycode`，并在「本地追加」节登记 `create-curia 2.6.0` 基线、现行标准锚点与对拍档提交钩子。在 [GLOSSARY.md](../../GLOSSARY.md) 替换模板占位示例为 `dsh-berrycode` 核心领域术语，并在 [README.md](../../../README.md) 补充 Curia 文档入口。

经人工确认，对新建仓的三篇立项文档完成一次性规范归位：将 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) 与 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md) 升格为 `Type: standard`（`Status: current`、`Version: 1.0.0`），将原 `docs/RESEARCH_COMPARISON.md` 归位至 [2026-11-28-benchmark-tools-and-dsh-source-survey.md](../../research/2026-11-28-benchmark-tools-and-dsh-source-survey.md)（`Type: survey`）并同步全仓相对链接。同时初始化 Git 仓库（`main` 分支）、添加 `.gitignore` 并安装 Curia 2.6 对拍档 `.git/hooks/pre-commit`。

## Alternatives considered

- 直接使用本机已有检出 `~/Documents/code/curia`（`create-curia 2.5.0`）：该检出滞后于上游最新正式标签，缺少 2.6.0 的 `--selftest` 检测器自检、节级双戳与 `AGENTS.md`「本地追加」对拍槽位，且与项目架构文档已引用的 Curia v2.6 口径不一致，故改为从上游 `curia-v2.6.0` 初始化且不改动本机原检出目录。
- 将三篇既有立项文档全部留作 `docs/` 无头块自由知识：本仓为当日新建仓，尚无历史提交与外部路径依赖，保留调研档案在 `docs/` 会违反两根边界，且两篇 `v1.0` 契约缺少 `Type: standard` 版本头块；经人工确认后在首次建仓前一步归位成本最低。

## Consequences

- 两根边界清晰：`docs/` 现存 2 篇 `Type: standard`（`v1.0.0`），`.agents/research/` 收录立项 `survey`，Claude Code、Codex 与 DSH 通过三条桥与根目录 `AGENTS.md` 读取同一套规则与技能（`write-doc`、`write-note`、`prose-standard`）。
- 静态检查默认面与全仓实测 `--strict` 零告警、`--health` 载荷 14/14 且三桥均为 `symlink-ok`、`--selftest` 全项通过；对拍档 `pre-commit` 钩子仅在提交触及 `.agents/` 或 `docs/` 时校验暂存区快照。
- 缺口：`.git/hooks/pre-commit` 属于本机 Git 钩子、不随克隆传播，后续若需跨协作者共享可在工程脚手架阶段补充安装脚本或 CI 检查步骤。

## Related

- [AGENTS.md](../../../AGENTS.md)
- [Curia 2.6 规范全文](../../README.md)
- [GLOSSARY.md](../../GLOSSARY.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
- [立项源码调研档案](../../research/2026-11-28-benchmark-tools-and-dsh-source-survey.md)
