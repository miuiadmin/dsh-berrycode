# Agent Note: 区分存量测试与新建草稿测试冻结时机并增加连续防火墙拦截熔断

Status: implemented — 经两轮真机多模块大模型实战验证，存量测试保持零时刻冻结，新建草稿测试在首次变绿时永久冻结，连续 6 次防火墙拦截触发 C5_DEADLOCK 熔断

## Problem

在真机 DSH `0.2.2-rc.5` 上对两个 2,000 行级全新多模块项目（限流器/熔断器与事件溯源 DAG 调度引擎）执行完整 `/berry` 与 `/berry ultracode` 实战时，连续出现同一类非功能性死锁：

1. 模型在 `lock_plan` 之前盲写 900–1,100 行全新测试文件，锁盘瞬间即被 `lockedTestPaths` 与 `R2_OUT_OF_LEASE` 永久冻结。
2. 当某一集成测试夹具存在 1 处笔误（例如重试用例未对 `calls` 数组去重）时，即便所有业务实现与其余全部测试均正确，模型也无法修正自己刚新建且尚未跑绿过的草稿测试，在无人值守模式下陷入反复触发 `R2_OUT_OF_LEASE`、`R1_CONTROL_PLANE`、`R3_DESTRUCTIVE` 的空转循环，耗费数十步 Token 而无法进入后续 Slice。

## Decision

在 [`packages/dsh-host/src/bridges/firewall-post-exec.ts`](../../../packages/dsh-host/src/bridges/firewall-post-exec.ts) 与 [`packages/dsh-host/src/tools.ts`](../../../packages/dsh-host/src/tools.ts) 落地两项互补约束：

1. **按 `baseCommitSha` 与 `provenEpoch` 分层冻结测试**：
   - 凡在 Run 启动前已存在于 `run.baseCommitSha` Git 树中的存量测试（以及非 40 位真实 Git SHA 场景），在 `lock_plan` 零时刻即永久冻结，保持既有 `R4_LOCKED_TEST` 与 `R2_OUT_OF_LEASE` 铁律不变。
   - 凡本 Run 新建、不在 `baseCommitSha` 中且对应 Oracle 从未通过（`provenEpoch === null`）的草稿测试，允许在关联 Unit 活跃期间修正夹具笔误（仍受 Diff-Guard 反屎山扫描、`ZERO_TESTS_EXECUTED` 门禁与 R1/R3 防火墙约束）；一旦该 Oracle 首次通过验证（`provenEpoch !== null`），立即持久化并永久冻结其 `lockedClosureHashes`，后续任何篡改一律拦截。
2. **连续防火墙拦截熔断（`C5_DEADLOCK`）**：
   - 在 `attachFirewallPostExecBridge` 中按 `runId` 追踪连续 `FIREWALL_BLOCKED` 次数（任意合法工具调用或 `onRunCleared` 即清零）。
   - 连续拦截达到 6 次时，自动将 Run 切入 `PAUSED`（`pauseReason = 'C5_DEADLOCK'`），明确要求模型停止重试并等待人类执行 `/berry status`、`/berry amend` 或 `/berry resume`。

3. **测试闭包排除生产写域（`filterClosureForProd`）**：在 `tools.ts` 持久化 `lockedClosureHashes` 时，过滤掉非 `lockedTestPaths` 且命中任意活跃 Unit `allowedWriteGlobs` 的生产源码文件，防止 `computeTestClosureHashes` 沿测试 `import` 链把生产代码（如 `src/core/dag.mjs`）误锁进 `R4_LOCKED_TEST` 测试底座闭包导致返工无法修改。
4. **`slice_closeout` 按当前 Slice 作用域评估**：在 `workflow-assess-gate.ts` 与 `workflow-templates.ts` 中，当 `checkpoint === 'slice_closeout'` 且存在尚未细化的未来 `isSketch` Slice 时，仅对已落地非 Sketch 需求与对应 Oracle 执行审计与真相校验，避免未来未实现 Sketch 需求把 `A1` 误判为 `REMEDIATION_REQUIRED` 而阻塞 `REFINE_NEXT_SLICE`（`final_100pct` 仍保持全量 100% 强制审计）。

## Alternatives considered

- **在 `lock_plan` 彻底放开所有测试文件写权限**：否决。会削弱对人类存量回归测试与已通过测试的防篡改保护，违背 `docs/ARCHITECTURE.md` 零漂移与反屎山不变量。
- **仅靠 `/berry amend` 人工介入**：否决。无法支撑无人值守 T3 UltraCode 全新多 Slice 项目从零交付，且单靠人工无法阻止模型在等待前连续空转烧 Token。

## Consequences

- 人类存量测试与所有已首绿测试的 `R4_LOCKED_TEST` 防线零退化；全部既有防火墙与宿主单测保持绿灯。
- 全新多模块/多 Slice 大型 T3 项目在遭遇自写测试夹具笔误时可于首绿前自愈，并受 Diff-Guard 禁止弱化测试；若仍陷入越权死循环，6 次即熔断止损。
- `listBaseCommitFiles` 按 `(repoRoot, baseCommitSha)` 缓存 `git ls-tree` 结果（上限 64 条），热路径开销为 O(1)。
