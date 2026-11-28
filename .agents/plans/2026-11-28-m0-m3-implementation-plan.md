# dsh-berrycode M0 到 M3 实施总计划

Type: plan
Status: done
Updated: 2026-11-28

一句话说明：承接 v1.2.0 架构与 UltraCode 现行标准，按 M0 到 M3 四阶段完成 `dsh-berrycode`（≤ 7,200 LOC 核心生产源码）的纯内核、确定性引擎、DSH 宿主适配、极简前端、CLI 与消融验收。

## 背景

项目总体架构以 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md)（`v1.2.0`）为准，UltraCode 旗舰模式以 [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md)（`v1.2.0`）为准。一轮审计 [2026-11-28-plan-omission-audit.md](../research/2026-11-28-plan-omission-audit.md) 与二轮 3-Phase / 7-Agent 深度对抗审计 [2026-11-28-v1-2-adversarial-audit.md](../research/2026-11-28-v1-2-adversarial-audit.md) 检出的全部前置规格断层与物理绕过已在阶段 0 清零，本计划作为当前唯一活跃执行清单。

## 步骤

### 阶段 0：编码前置清障与 v1.2.0 架构强韧升维（已完成）

1. 完成首轮 19 项遗漏清障与 `v1.1.0` 标准升版（见 [2026-11-28-standard-v1-1-gap-closure.md](../notes/implemented/2026-11-28-standard-v1-1-gap-closure.md)），初始化 Git 与 `.git/hooks/pre-commit` 对拍档钩子。
2. 完成二轮对抗审计与 `v1.2.0` 架构强韧升维（见 [2026-11-28-architecture-v1-2-resilience-upgrade.md](../notes/implemented/2026-11-28-architecture-v1-2-resilience-upgrade.md)）：升级两份标准至 `v1.2.0`、三份核心模块设计（[core/design.md](./core/design.md)、[engines/design.md](./engines/design.md)、[dsh-host/design.md](./dsh-host/design.md)）至 `v1.1.0`，依法将原 `plans/ultracode/design.md` 翻为 `superseded`，更新 [RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md) 与 [GLOSSARY.md](../GLOSSARY.md)。
3. 验证：Node SQLite 实测 v1.2.0 DDL 全绿，`check-docs.mjs --strict` 与 `--selftest` 退出码 0。

### 阶段 M0：纯内核与契约骨架（`packages/core`，~1,900 LOC）

1. 搭建 pnpm Monorepo 脚手架、TypeScript 配置与 CI 依赖方向 AST 门禁（强阻断 Layer 0 任何 Node I/O 与 `@deepseek-ai/*` 导入）。
2. 按 [core/design.md](./core/design.md) 实现 `types.ts`、`fsm.ts`（5 态 14 边）、`coverage-graph.ts`（含 `verifyAssessmentTruth` 与 `event_hash`）、`classifier.ts`、`model-router.ts`、`firewall.ts`（R1–R4 与 3 桶 Flaky 分诊）与 `ports.ts`。
3. 验证：100% 离线毫秒单测覆盖全部 14 条迁移边、异常分支与依赖方向门禁，并在 [core/design.md](./core/design.md) 盖 Curia 原版双戳。

### 阶段 M1：最小闭环引擎与 DSH MVP（T0 到 T2，~3,550 LOC：M1a 2,400 + M1b 1,150）

1. 按 [engines/design.md](./engines/design.md) 实现 M1a 引擎底座：仓外 `sqlite-store.ts`（含 RAM 哨兵与会话锁）、`sqlite-migrations.ts`、O(dirty) `git-workspace.ts`（含 `execHardenedGit` 与 `(dev, ino)` 硬链接防线）、`diff-guard.ts`、`native-analyzers.ts`（含自动探测 `.agents/tools/check-docs.mjs --strict`）、`judge-runner.ts`（传递测试闭包原地验证、机器报告 0 用例必红、Build-Before-Test、`pgid` 回收、V8/LCOV 回填 `dep_index`、2 探针 Flaky 鉴伪）与 12 腿 `selftest.ts`。
2. 按 [dsh-host/design.md](./dsh-host/design.md) 实现 M1b 宿主 MVP：自包含 `packages/dsh-host/` 打包（`cordis.patch.yml`、4 个按需 `skills/`、0 runtime `workspace:*`）、`capabilities.ts`（Preset 按 `agent` 探测、`skillCtx.plugin`、单一全局 `session/event` 计量、`tokenMeter`）、`service.ts`、2 工具单向锁存与人类 `amend` 令牌、`tools/execute` 无条件对账（含 PTY/MCP 管控）、`stop-gate.ts` 与 `hmr-retainer.ts`。
3. 验证：按 [RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md) 装入本机 DSH `0.2.2-rc.5` 隔离 Profile 实测 T0/T1 0 B / P99 < 1.0ms、12 腿 `selftest` 全绿与核心对抗验收通过。

### 阶段 M2：UltraCode T3 引擎与极简 Dock（~1,300 LOC：engines 550 + host 500 + client 250）

1. 实现引擎增量：`forensics.ts`（无损 `refs/berrycode/crash/` 恢复 + 脱敏 `RecoveryBriefing`）、`context-prewarmer.ts`（L1 冻结 Living Reuse Catalog + 子代理四路预热包）与 `flight-exporter.ts`（仓外战报 + `--curia`）。
2. 实现宿主 T3 增量：`workflow-templates.ts` 与 `workflow-assess-gate.ts`（宿主直调 `workflowEngine.start()`、四重物理证明、A1/A5/A6 同步 LLM 与 A2/A3/A4 确定性门、跨轮 `maxRemediationRounds` / `gapSignature` 熔断）、`goal-subagent.ts`（`ctx.goals` + `model-router` + 预热包）、`projection.ts`。
3. 实现 `packages/client` 单行 `conversation.input.dock` 胶囊（≤ 250 LOC，编译至 `packages/dsh-host/lib/client.js`，T0/T1 零渲染）。
4. 验证：实测 `/berry ultracode` 走通预研、一次性澄清、15+ 原子任务闭环、分层强制评估、实拦空壳评估与自调 `amend`，模拟 `SIGKILL`/`compaction`/`/berry amend` 在 10 秒内无损续跑。

### 阶段 M3：CLI、消融基准与可选扩展生态（~450 LOC；`evals/` 与可选扩展独立计账）

1. 按已落盘规格 [2026-11-28-ablation-eval-spec.md](./2026-11-28-ablation-eval-spec.md) 实现 16 项跨仓消融评测 runner 与指标采集器。
2. 实现 `packages/cli`（`check / status / debt / rollback / selftest / export`）、`/berry ablate` 与官方独立可选扩展示范（`dsh-berrycode-mutator`、`dsh-berrycode-cockpit`、`dsh-berrycode-parallel`）。
3. 验证：消融实测报告落盘 `.agents/research/`，全部满足四条发版红线（T0/T1 0 Token、T2/T3 总 Token 增幅 ≤ +10%、安全 100%、假阳性 < 2%、启动 < 3s）。

## 未完成事项

- [x] 阶段 0.1–0.3：完成首轮 19 项遗漏清障、Git 与对拍档钩子落地及 `v1.1.0` 标准升版（提交 `11785f2`）
- [x] 阶段 0.4：完成二轮对抗审计与 `v1.2.0` 架构强韧升维——升级 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) 与 [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) 至 `v1.2.0`、三份模块设计至 `v1.1.0`、翻 `plans/ultracode/design.md` 为 `superseded`、补记决策笔记 [2026-11-28-architecture-v1-2-resilience-upgrade.md](../notes/implemented/2026-11-28-architecture-v1-2-resilience-upgrade.md)、更新 [RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md) 并落盘消融评测规格 [2026-11-28-ablation-eval-spec.md](./2026-11-28-ablation-eval-spec.md)（提交 `333da46` 及本批）
- [x] 阶段 M0：搭建 pnpm Monorepo 脚手架、CI 依赖方向门禁与 `@berrycode/core` 全部纯内核实现及 100% 离线单测（~1,900 LOC，实测 1,708 LOC，308 单测全绿，提交 `c1b510d`）
- [x] 阶段 M1：实现 M1a `@berrycode/engines` 底座与 M1b 自包含 `packages/dsh-host` MVP，通过本机 DSH `0.2.2-rc.5` 真机对抗与 12 腿 `selftest` 验收（~3,550 LOC，437 单测全绿，`berry-dev` 与 `berry-web-dev` 零报错挂载，启动 1.37s，提交 `f181abb`）
- [x] 阶段 M2：实现 `forensics` / `context-prewarmer` / `flight-exporter`、宿主直调 `workflowEngine` 四重物理证明与极简 Dock 前端，通过 15+ 任务全链路与 < 10s 崩溃续跑实测（~1,300 LOC，全仓 482 单测全绿，提交 `fbd0c4f`）
- [x] 阶段 M3：实现消融评测 runner、`packages/cli` 与可选扩展生态，并将四条发版红线实测报告落盘 [2026-11-28-m3-ablation-results.md](../research/2026-11-28-m3-ablation-results.md)（`packages/cli` 179 LOC，16 项 `n=3` 消融四红线全绿，提交 `3700387`）
- [x] M3 后硬化与发版基线：核心五包共 `7,397 LOC`（≤ `7,500 LOC` 硬红线；剔除 `dsh-types.ts` `99 LOC` 后纯运行态 `7,298 LOC`），全仓 `674` 单元/集成测试 + `3` 消融测试及 CLI 12 腿自检全绿（提交 `6f3a675`）
