# Agent Note: v1.2.0 架构强韧升维、去重收敛与机制冻结裁决

Status: implemented

## Problem

在完成 `v1.1.0` 文档基线后，二轮 3-Phase / 7-Agent 对抗审计 [2026-11-28-v1-2-adversarial-audit.md](../../research/2026-11-28-v1-2-adversarial-audit.md) 与本机 DSH `0.2.2-rc.5` 源码核验暴露出多处物理安全绕过（仓内 `state.db` 双重排除致盲、模型自写空壳 `workflow`、写盘抛错借 `!result.isError` 逃逸回滚、`.git/hooks`/`diff.external`/POSIX 硬链接/持久化 PTY 侧信道）、5 处 DSH 实测 API 错配、10 万文件仓全量临时索引性能炸弹，以及 `plans/ultracode/design.md` 与 `docs/ULTRACODE_SPEC.md` 严重双写。

## Decision

将 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) 与 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md) 同步升级至 `v1.2.0`，将 [core/design.md](../../plans/core/design.md)、[engines/design.md](../../plans/engines/design.md)、[dsh-host/design.md](../../plans/dsh-host/design.md) 升级至 `v1.1.0`，并将 [ultracode/design.md](../../plans/ultracode/design.md) 翻为 `Status: superseded`（`Superseded-by: ../../../docs/ULTRACODE_SPEC.md`），核心裁决如下：

- 仓外控制面与 fail-closed 哨兵：状态库物理迁至 `$DSH_HOME/berrycode/repos/<sha256(realpath(git-common-dir)).slice(0,16)>/state.db`（`0700`/`0600`），删除 `.git/info/exclude` 侵入与跨 `await` 同步写锁设想，改为极短同步事务 + 宿主 RAM 预期 `(ino, PRAGMA data_version, criticalTableSha256)` 哨兵失配即 fail-closed 切入 `PAUSED(CONTROL_PLANE_TAMPERED)`，并新增 `PRAGMA user_version` 在线迁移器与 `events.event_hash`。
- 以传递测试闭包原地验证取代核心裁判 Worktree：砍掉极脆且在 Task 2+ 必冲突的独立裁判树 Worktree、多生态 `node_modules` 整目录软链与核心并发槽位池（保留 `WorkspaceSlotPort` 外置给可选 `dsh-berrycode-parallel`），改为原地传递式测试底座闭包冻结 + `argv` 白名单 + 宿主强追 JSON/JUnit 机器报告 + Build-Before-Test + `bind(0)`/`pgid` 回收 + 统一 V8/LCOV 覆盖率解析并自动回填 `dep_index`。
- 宿主直调 `workflowEngine.start()` 根除空壳评估与双审流程税：`berry_step(assess)` 与 `berry_plan(preflight)` 直接在宿主工具体内调用原生 `workflowEngine.start({ script: HOST_TEMPLATE, args: sqliteTruth, parent })` 并同步 `await run.result`，砍掉易脆的后台 `job_output`/正则剥壳双通道，模型自调 `workflow` 工具永不计关单回执；合并 Cross-Exam 为「Layer 1 确定性证据预检 + 2 路正交只读 LLM」，将 A2/A3/A4 收敛为 `<50ms` 0-Token 确定性门（仅异常升档 LLM）。
- 全非只读工具 O(dirty) 对账与加固 Git：改在 `tools/execute` around-dispatch 登记 `exec.token` 无条件对账（禁止 `!result.isError` 跳过），用 `git --no-optional-locks status --porcelain=v2 -z` + 选择性预镜像替代全仓冷 `git add -A`，全部 Git 走 `execHardenedGit()` + `<3ms` Control-Plane Digest，敏感凭据并入 R1 死守 4 红线，`amend` 改人类独占 `pendingHumanAmendToken`，持久化 PTY 与高危 MCP 纳入防护。
- 核心增效与精准减法：新增 3 桶 Flaky 鉴伪、`context-prewarmer`（含 L1 冻结 Living Reuse Catalog）、`model-router` 与仓外 `flight-exporter`；外置侧栏抽屉与 `/api/berrycode.v1` RPC 至可选 `dsh-berrycode-cockpit`，核心前端仅留 `conversation.input.dock`（≤ 250 LOC）；确立五包总定额 `1,900 + 2,950 + 1,650 + 250 + 450 = 7,200 LOC`（低于 7,500 红线，净留 300 LOC 余量）与 Curia 机制冻结五道闸门。

## Alternatives considered

- 在仓内继续保留 `.dsh/berrycode/state.db` 并试图用复杂 `bash` 静态解析拦截 `sqlite3`/`node` 命令：任意 shell 混淆或子脚本均可绕过且无法防 `git clean -fdx`，落选。
- 继续允许模型自由传入 `workflow` 脚本并在宿主侧通过监听 `job_output` 与子代理计数防作弊：Phase 3 实证 3 行傀儡脚本即可穿透且后台双通道增加 ~150 LOC 脆弱解析代码，落选。
- 在核心引擎同时保留独立裁判 Worktree、预热槽位池与 `.berrycode/test-env.yaml` 多服务编排：直接导致 pnpm Monorepo 软链逃逸与 `packages/engines` 预算击穿，落选。

## Consequences

- 全部 15 项 P0 物理绕过、DSH 0.2.2-rc.5 实测 API 错配与大仓性能瓶颈在编码前彻底闭合，核心生产源码定额净降 300 LOC 且 M0–M3 里程碑算术 100% 守恒（`1,900 + 3,550 + 1,300 + 450 = 7,200`）。
- 并发多槽 Worktree、多服务编排与重型侧栏驾驶舱延迟至 M3 可选扩展包，按 Curia 机制冻结原则待真实采用信号出现后再按需启用。

## Related

- [2026-11-28-v1-2-adversarial-audit.md](../../research/2026-11-28-v1-2-adversarial-audit.md)
- [2026-11-28-standard-v1-1-gap-closure.md](./2026-11-28-standard-v1-1-gap-closure.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
- [plans/ultracode/design.md](../../plans/ultracode/design.md)
