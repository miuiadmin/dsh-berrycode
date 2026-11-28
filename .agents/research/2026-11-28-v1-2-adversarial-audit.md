# dsh-berrycode v1.1.0 二轮深度对抗审计与架构升维调研

Type: survey
Status: current
Updated: 2026-11-28

一句话说明：通过 3-Phase / 7-Agent 对抗式 Workflow 与本机 DSH 0.2.2-rc.5 源码实测，对 v1.1.0 全部架构与模块文档进行穿透复检，检出 15 项 P0 级漏洞与契约错配及 6 项 P1 级韧性缺陷，并沉淀 v1.2.0 以简代脆升维方案。

## 问题

v1.1.0 虽闭合了首轮静态文档断层，但在真实 DSH 0.2.2-rc.5 运行时、极端防绕过红队攻击与 10 万行级 Monorepo 超长自主运行压力下，仍需核验是否存在物理侧信道、宿主 API 错配、大仓性能炸弹或隐藏流程税。

## 方法与来源

- 审查基线：提交 `11785f2` 下的 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md)（`v1.1.0`）、[ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md)（`v1.1.0`）、四份模块设计规格及 [RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md)。
- 实测来源：本机 DSH `0.2.2-rc.5` 真实插件包（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/dsh-skill-filesystem`、`@deepseek-ai/dsh-jobs-local`、`@deepseek-ai/dsh-client-modules`、`dsh-mnemon`、`dsh-context`）及 `dsh` CLI 帮助输出。
- 编排方式：Phase 1 五路并发专精审计（DSH 运行时核验、红队安全、10 万行大仓韧性、战力升维、Curia 机制冻结）→ Phase 2 首席架构师综合 → Phase 3 独立对抗复验（含 7 项终审必合补丁）。

## 结论

二轮审计共检出 15 项 P0 级必翻车漏洞与 6 项 P1 级韧性缺陷，Phase 3 终审复验又拦截了 5 项新引入 P0 风险（`!result.isError` 跳过回滚、跨 `await` 持同步 SQLite 写锁死锁、模型传 JS 调 `workflow` 仍可傀儡绕过、`applyFilesystemProvider` 导出名不存在、RUNBOOK 漏 `add` 子命令）。通过 10 组以简代脆核心原语升级与 10 项高杠杆减法外置，系统在彻底堵死全部物理绕过与大仓短板的同时，核心生产源码定额从 7,500 LOC 净收拢至 `≤ 7,200 LOC`（留出 300 LOC 安全余量），并同步落地至 `v1.2.0` 标准与 `v1.1.0` 模块设计。

## 证据与出处

### 一、关键 P0 漏项与根治映射（节选核心高危项）

| 编号 | 类别 | 实测漏洞或错配 | v1.2.0 根治方案 |
| --- | --- | --- | --- |
| A2-01 | 安全 / 存储 | 仓内 `.dsh/berrycode/state.db` 被 `.git/info/exclude` 与 `:!.dsh/berrycode` 双重致盲，1 行 `bash` 即可篡改状态库，且 `git clean -fdx` 毁库 | 迁至仓外 `$DSH_HOME/berrycode/repos/<hash>/`（`0700`/`0600`），短同步事务 + 宿主 RAM `(ino, data_version, criticalTableSha256)` 哨兵失配即 fail-closed `PAUSED(CONTROL_PLANE_TAMPERED)` + `events.event_hash` |
| A2-02 / A2-03 | UltraCode 防绕过 | 模型自写 JS 调 `workflow` 可用 3 行傀儡脚本穿透校验；后台 `jobId` / `tool-jobs` 内联投递与正则剥壳极脆 | `berry_step(assess)` 与 `berry_plan(preflight)` 宿主内直调 `workflowEngine.start({ script: HOST_TEMPLATE, args: sqliteTruth, parent })` 并同步 `await run.result`；模型自调 `workflow` 永不计关单回执；叠加四重物理证明（`SHELL_WORKFLOW_REJECTED`） |
| A2-04 / A2-05 | DSH 契约 | Web/Desktop 将 `workflow`/`goal`/`ask_user` 迁入 Preset 子作用域，顶层无参 `ctx.tools.get()` 恒返 `undefined`；`@deepseek-ai/dsh-skill-filesystem` 无 `applyFilesystemProvider` 导出 | Preset 工具按 `agent` 调用 `ctx.tools.get(name, agent)`；改用 `skillCtx.plugin(skillFilesystem, { providerName: 'dsh-berrycode', includeDefaultRoots: false, bundledSkillDir, watch: false })` |
| A2-06 | 打包与 CLI | `cordis.patch.yml`、client、skills 未收口于可安装包，runtime `workspace:*` 装不上；`dsh plugin` 漏 `add`、`dsh.client` 须为对象含 `platform: 'web'` | 统一收口至 `packages/dsh-host/` 并 tsdown 内联内部包；修正 `dsh.client` 对象与 `exports['./client']`；RUNBOOK 修正为 `dsh plugin --profile berry-dev add link:...` 与 `dsh --profile headless` |
| A2-07 | 对账与侧信道 | `ToolExecution` 真实字段为 `exec.name`/`exec.arguments`；`!result.isError` 会放过写盘后抛错的回滚；漏管持久化 PTY（`terminal_open/send`）、MCP 与 POSIX 硬链接 | 改在 `tools/execute` around-dispatch 登记 `dispatchedSnapshots.set(exec.token, preSnap)` 无条件对账回滚；覆盖只读白名单外全量工具与持久化 PTY；受保护路径验 `(dev, ino)` 与 `nlink === 1` |
| A2-08 | 大仓性能 | 10 万文件仓每次 `bash` 跑全仓冷临时 `GIT_INDEX_FILE` + `git add -A` 阻塞 5–45 秒且撑爆 `.git/objects` | 改用 `git --no-optional-locks status --porcelain=v2 -z` + 仅脏/受保护闭包 `(mtimeMs, size)` 预镜像（15–80ms，零写 `.git/objects`） |
| A2-09 | 测试验证 | 独立裁判 Worktree 在 Task 2+ 叠 Diff 冲突、pnpm 软链逃逸回主仓、未锁测试 helper/config/conftest/runner | 核心串行砍掉裁判 Worktree 与并发槽位池（外置至 `dsh-berrycode-parallel`），改为传递式测试底座闭包冻结 + `argv` 白名单 + JSON/JUnit 机器报告 + Build-Before-Test + `bind(0)`/`pgid` 回收 + 候选树防 TOCTOU |
| A2-10 / A2-11 / A2-12 | Git 与权限 | `bash` 可改 `.git/hooks`/`diff.external`；模型可自调 `amend` 废需求；缺敏感凭据隔离 | 全部 Git 走 `execHardenedGit()` + `<3ms` Control-Plane Digest + 预登记 `pending_integration_tree_sha`；`amend` 改人类独占 `pendingHumanAmendToken`；敏感凭据并入 R1 死守 4 红线 |
| A2-13 / A2-15 / A2-16 / A2-17 | 韧性与流程税 | 缺 `RecoveryBriefing` 脱敏与 `user_version` 迁移；6 检查点全跑 3-Agent 击穿 `+10% Token` 与 `MTTR < 10s`；缺 Flaky 鉴伪与跨 Slice 预热 | 补强类型 `RecoveryBriefing`（≤1.5KB）与迁移器；合并 Cross-Exam 且 A2/A3/A4 走 `<50ms` 0-Token 确定性门；新增 3 桶 Flaky 鉴伪、`context-prewarmer` + L1 复用目录与 `model-router` |

## 适用边界

本审计基于静态源码核验与架构对抗推演，后续实际效果以 M1 Real-Host 对抗测试、12 腿 `selftest` 与 M3 消融实测报告为准。
