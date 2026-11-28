# Agent Note: 四波多智能体对抗安全审计与跨层加固裁决

Status: implemented

## Problem

M0 至 M3 全链路交付后，在实机挂载 DSH `0.2.2-rc.5` 与四波多智能体对抗安全审计中，暴露出四类高风险缺口：宿主插件注册契约与实机运行态存在字段错配（工具输出渲染、斜杠命令 `handler`、事件链 `next()` 透传与 `sessionProjections` 容错）；架构标准 I4 所定义的 Opt-in `.berrycode/arch-manifest.yaml` 架构适应度校验尚未落地；Layer 0 至 Layer 3 存在多处静态与运行时绕过面（相对路径与 shell 包装器穿透 R1–R4、空集需求绿灯、`nongoal_guard` 逃逸、Git 控制面摘要漏检与符号链接逃逸、`judge-runner` 报告篡改、宿主 `lock_plan` 自签状态与弱评估自证、客户端与 CLI 缺少完整性与输出清洗）；仓内可选扩展 `mutator` / `parallel` / `cockpit` 缺少符号链接隔离与环境清洗。

## Decision

1. 实机 DSH `0.2.2-rc.5` 契约对齐与 CI 固化：在 `packages/dsh-host/` 补齐工具 `output` 契约（`schema` 与 `render`）及二参 `{ when }` 注册、斜杠命令 `definitionId` / `input` / `handler` 双兼容、中间件 `tools/pre-execute` 显式透传 `next?.()`，以及 `sessionProjections` 注册异常自动降级至 `/berry status`，并接入 `.github/workflows/ci.yml` 全量门禁。
2. Opt-in 架构适应度与规格预热：新增零第三方依赖的 `packages/engines/src/arch-fitness.ts`，缺省完全静默，仅当目标仓存在 `.berrycode/arch-manifest.yaml`（或 `.yml`）时由 `native-analyzers.ts` 自动执行 Layer 禁止导入、Canonical Owner 独占导出与 Public API 导出回归校验；同步在 `context-prewarmer.ts` 纳管 `.berrycode/specs/*.md` 作为低成本预热指针。
3. Wave 1（Layer 0 纯领域内核加固）：在 `packages/core/` 补强 `normalizePosixPath` 相对越界保留与 `~` 展开，收紧 `firewall.ts` 对 `env` / `sudo` / `command` / `nohup` 包装器、复杂 `rm -rf` 参数与混淆管道的拦截；在 `coverage-graph.ts` 实施空活跃需求集必红（`NO_ACTIVE_REQUIREMENTS`）、强制 `nongoal_guard` / `cross_exam` 鲜度计入 I1、`antiSlopClean` 与 `architectureHealth=DEGRADED` 覆盖 `verdict`；在 `model-router.ts` 支持 camelCase 高危路径拆词并锁死 `implementer_high`；在 `fsm.ts` 收紧 `advance` 活跃单元完成态检查与重复缺口熔断判据。
4. Wave 2（Layer 1 执行引擎安全与系统不变量）：在 `packages/engines/` 以统一 `realpath` 边界封装 `arch-fitness.ts` 与 `context-prewarmer.ts` 防符号链接逃逸，并移除后者对 `node:sqlite` 的旁路直连；在 `diff-guard.ts` 按 hunk 剩余行计数解析并剥离注释防误判与绕过；在 `git-workspace.ts` 扩展控制面摘要覆盖 `commondir`、`info/exclude`、`info/attributes`、`alternates` 与递归 `hooks/`，并将 `--ignored=matching` 纳入 O(dirty) 对账；在 `judge-runner.ts` 禁止 `node` 的 eval/preload 参数、强制剥离并重写报告路径、抵御空测试文件幽灵通过并按 `pgid` 回收子进程；在 `flight-exporter.ts` 与 `forensics.ts` 强化导出脱敏与私钥擦除。
5. Wave 3（Layer 2 宿主防绕过不变量）：在 `packages/dsh-host/` 拦截 shell 命令串中的 `$DSH_HOME/berrycode` 与敏感凭据引用；在 `tools.ts` 禁止模型经 `lock_plan` / `refine_sketch` 伪造需求状态、单元完成态或预填 `redReceiptSha` / `proofStatus`，禁止 T3 在无宿主 `runAssessmentWorkflow` 钩子时本地自证关单；在 `workflow-assess-gate.ts` 将 `deterministic_fast_path` 排除出关单证明与断路器重置，并把真实 `changedPaths` 接通 `onUnitVerified` 以填充活体公共原语目录。
6. Wave 4（跨层收尾、Layer 3 与可选扩展加固）：在 `packages/core/` 修复代理对 UTF-8 字节计数与 SHA-256 编码，防止活动 Run 档位误降级；在 `packages/dsh-host/` 贯通预研 `autoResolvedDecisions` 回执与真实 Git 树摘要校验；在 `packages/client/` 清洗 Dock 渲染文本（去除 ANSI、控制字符与 HTML 标签）并严格校验投影结构；在 `packages/cli/` 增设只读预检（空文件、`PRAGMA quick_check`、`user_version` 与 `verifyEventHashChain`）并拒绝未知选项；在 `extensions/` 中为 `mutator` 与 `parallel` 补齐符号链接逃逸阻断、加固 Git 参数与环境变量白名单，为 `cockpit` 增加响应头 `x-content-type-options: nosniff`、路径校验与文本清洗。

## Alternatives considered

- 仅靠系统提示词约束模型不伪造 `lock_plan` 字段、不经包装器绕过 shell 防火墙或不提交空测试：对抗审计表明提示词约束在模型重试与边界输入下必然失效，故全部下沉为 Layer 0–2 确定性代码门禁与物理 fail-closed。
- 引入第三方 YAML 与 TypeScript AST 解析库实现 `.berrycode/arch-manifest.yaml` 校验器：会破坏 `packages/engines` 零运行时外部依赖与单自包含 Bundle 约束并膨胀体积，故在 `arch-fitness.ts` 内实现轻量确定性解析器与词法级注释剥离。
- 放宽核心五包 `≤ 7500 LOC` 预算红线以堆叠加固逻辑：会导致抽象膨胀与维护面失控，故在 Wave 2–4 同步实施紧凑化重构，在闭合全部安全项的同时将总行数控制在预算内。

## Consequences

- 四波对抗审计覆盖的 Layer 0–3 与三个可选扩展绕过项全部闭合，全仓核心五包运行态源码收敛至 `7448 LOC`（严守 `≤ 7500 LOC` 红线），测试套件扩展至 600 项并通过四层架构边界与 `selftest` 门禁。
- 目标仓默认零配置且零侵入，仅在显式提供 `.berrycode/arch-manifest.yaml` 或 `.berrycode/specs/` 时激活 Opt-in 架构适应度检查与规格预热；所有加固逻辑均保持同步短事务与单工作树原地验证，不引入额外运行时外部依赖。
- 词法级 `arch-fitness.ts` 刻意不执行跨文件类型推导，仅覆盖静态 import/export 与命名导出回归；目标仓如需深度语义依赖图校验，仍由项目原生 `tsc` 或专职边界测试承担。

## Related

- [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
- [2026-11-28-architecture-v1-2-resilience-upgrade.md](./2026-11-28-architecture-v1-2-resilience-upgrade.md)
- [2026-11-28-m0-m3-full-implementation-delivery.md](./2026-11-28-m0-m3-full-implementation-delivery.md)
- [dsh-local-dev RUNBOOK.md](../../skills/dsh-local-dev/RUNBOOK.md)
