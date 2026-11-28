# Agent Note: M0 到 M3 全链路工程落地与实证收敛记录

Status: implemented

## Problem

在 v1.2.0 架构标准与 UltraCode 协议定稿后，需要按 M0 到 M3 四阶段落地 `dsh-berrycode` 的纯领域微内核、确定性执行引擎、自包含 DSH 宿主适配、纯浏览器极简 Dock、可选 CLI、独立可选扩展与 16 项消融基准，并严格满足四层依赖方向、≤ 7500 LOC 硬红线与四条发版红线。

## Decision

1. Layer 0 纯内核坚持零 Node I/O 与零第三方依赖：在 `packages/core/src/coverage-graph.ts` 内实现纯 ES2023 同步 SHA-256 与 `verifyEventHashChain`，在 `packages/core/src/ports.ts` 以最小结构化 `CancelSignal` 承接标准 `AbortSignal`，由 `evals/arch-boundaries.test.ts` 通过 TypeScript Compiler API 强阻断任何违规导入。
2. Layer 2 宿主采用 `esbuild` 内联打包产出 `packages/dsh-host/lib/{index,client}.js`，确保运行时 `dependencies` 零 `workspace:*`，并经本机 DSH `0.2.2-rc.5` 的 `berry-dev`（headless）与 `berry-web-dev`（web）双隔离 Profile 实测挂载与启动（`1367.9 ms < 3000 ms`）。
3. 严格依据 M3 消融实测驱动优化：发现 `firewall-post-exec.ts` 在 T0/T1 路径冗余调用两次 `realpathSync` 造成 P99 `2.24 ms` 后立即定点消除，将热路径 P99 压降至 `0.34 ms`。
4. 将 `dsh-berrycode-mutator`、`dsh-berrycode-cockpit` 与 `dsh-berrycode-parallel` 置于仓内独立目录 `extensions/`，仅通过 `inject = ['berrycode']` 消费 `BerrycodeService`，与核心生产预算彻底解耦。

## Alternatives considered

- 在 Layer 0 直接引用 `node:crypto` 或 WebCrypto：会破坏纯 ES2023 零平台绑定与同步事件哈希链契约，故弃用。
- 将 `dsh-berrycode` 拆分为多个需分别发布的 npm 运行时包：会触发 DSH 插件管理器无法解析 `workspace:*` 的已知故障，故坚持单自包含 Bundle 收口于 `packages/dsh-host/`。

## Consequences

- 全仓核心五包纯运行态源码控制在 `7040 LOC`（含 `dsh-types.ts` 共 `7207 LOC`，严守 `≤ 7500 LOC` 硬红线），四层依赖门禁与 12 腿 `selftest` 全绿。
- 16 项 `n = 3` 消融评测实测结果已固化至 [2026-11-28-m3-ablation-results.md](../../research/2026-11-28-m3-ablation-results.md)，后续任何机制变更均可直接重跑门禁复验。

## Related

- [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
- [2026-11-28-m0-m3-implementation-plan.md](../../plans/2026-11-28-m0-m3-implementation-plan.md)
- [2026-11-28-m3-ablation-results.md](../../research/2026-11-28-m3-ablation-results.md)
