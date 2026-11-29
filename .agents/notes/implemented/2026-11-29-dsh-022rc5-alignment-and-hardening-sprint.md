# Agent Note: Waves 43–61 真实 DSH 0.2.2-rc.5 对齐、Monorepo 与发版加固冲刺

Status: implemented

## Problem

在完成基础安全加固与三线零缺陷收敛后，Waves 43–61（`0476dc4` 至 `d9030ee`，收口日期 `2026-11-29`）围绕真机挂载、工程化自举与发版交付暴露出四类问题：

- **真实 DSH `0.2.2-rc.5` 契约错配**：对照本机 `app.asar` 源码核验，暴露 34 项运行时差异（28 项契约错配 + 6 项深水区回归），覆盖无损 JSON、Cordis 严格代理、投影写通道、停机门禁消息、子代理识别、经典浏览器客户端及 `structured_output` 计数边界。
- **Monorepo 与子目录 / worktree 缺口**：无根 `tsconfig.json` 的 pnpm / Turbo / Nx Monorepo 在 Rung 2 漏跑分包类型检查；`berrycode check` 漏检未跟踪文件；CLI 子命令与 `esbuild` 分块哈希受调用方 `cwd` 影响。
- **长会话内存与跨单元验证边界**：连续多轮 Run 与 HMR 下宿主瞬态 Map 易累积泄漏；多单元共享需求的集成 Oracle 在前置单元未完成时立即执行会引发死锁；`core.quotepath=true` 会转义 CJK 路径致对账失配。
- **发版交付缺少自动化防漂移闭环**：手工打包难以阻断 Tag 与 `package.json` 版本漂移、运行时 `workspace:*` 漏入及校验和缺失。

## Decision

在 Waves 43–61 冲刺内一次性收口上述架构与运行时契约，严守核心五包 `≤ 7,500 LOC` 硬红线与零新增运行时外部依赖：

### 1. 真实 DSH `0.2.2-rc.5` `app.asar` 34 项契约对齐

- **`snapshotJsonValue` 无损 JSON**：`firewall-post-exec.ts` 的 `block()` 在真实 DSH 严格模式下仅返纯可枚举 JSON 字段；`makeToolFailure()` 返回无非枚举装饰属性的纯 `ContentBlock[]`，避免 `snapshotJsonValue()` 序列化抛错。
- **Cordis `ReflectService` 代理 `ctx.get` 守卫**：`projection.ts` 等桥接统一用 `typeof ctx.get === 'function'` 替代直接属性回退，防止未注入服务经代理访问抛错，并安全探测 `agents`、`workingDirectory` 与 `agentPresets.serviceFor`。
- **`appendPluginRecord` 与投影协议**：`projection.ts` 按 `sessionProjections.appendPluginRecord` → 动态导入 `@deepseek-ai/dsh-session` → `session.append` 顺序写入，兼容 `key` / `stateVersion` / `init` / `apply` / `wire`，Headless 静默且 T0/T1 零 DB 短路。
- **`UserMessage` 停机门禁**：`stop-gate.ts` 注入规范 `DshUserMessage`（`id`、`role: 'user'`、`content` 文本块、`source.kind`），按 `dshAgentSessionId` 绑定根会话，并以 `tamperNotified` 打破篡改死循环且全异常零抛出。
- **`parentSession` 与 `origin === 'subagent'` 识别**：`dshAgentParentId` 兼容 `parentId ?? session.header.parentSession`；`prompt-context.ts` 与 `stop-gate.ts` 联合判定 `parentId`、`origin === 'subagent'` 与 `delegationDepth > 0` 隔离所有子代理。
- **宿主运行态细节回归**：`subagent_fallback` 在真实 DSH 中省略固定 `name` 交由宿主分配 `agent-N` 消除重名；`extractBuckets()` 解包嵌套 `chunk.usage`；`releaseRunGoal()` 优先读取 `GoalView.phase`。
- **经典浏览器客户端 `BerryDock` 与 `ctx.slots.inject`**：`packages/dsh-host/lib/client.js` 采用非 ESM `window.__ModuleLoader__.load` CJS 包装；[packages/client/src/index.ts](../../../packages/client/src/index.ts) 导出 React `BerryDock` 并经 `ctx.slots.inject` / `slots.register` 挂载单行 Dock（T0/T1/`IDLE` 返回 `null`）。
- **`structured_output` P1/P2 分离**：`firewall-post-exec.ts` 只读白名单保留 `structured_output` 供审计子代理回报结果，`workflow-assess-gate.ts` 同时将其从 P1/P2 工具调用计数豁免，防止虚增只读取证次数。

### 2. Monorepo、CLI 与构建确定性加固

- **Monorepo 分包 `tsconfig.json` 自动发现**：[packages/engines/src/native-analyzers.ts](../../../packages/engines/src/native-analyzers.ts) 经 `findNearestTsconfigs` 向上发现变更文件所属分包 `tsconfig.json`，由 `isSafeTsconfig` 拦截符号链接与嵌套子模块，去重限幅最多 4 个项目；CI 配置 `fetch-depth: 0` 与浅克隆回退。
- **`berrycode check` 未跟踪文件加固**：[packages/cli/src/bin.ts](../../../packages/cli/src/bin.ts) 为未跟踪文本文件合成受限 Diff（经 `resolveSafePath`，单文件 `≤ 512 KB`、总计 `≤ 4 MB`、跳过 NUL 二进制）纳入 Diff-Guard 与增量 Monorepo `tsc`，兼容 unborn 空树且零 `node:sqlite`。
- **Git toplevel 与 linked worktree 锚定**：全部 6 个 CLI 子命令统一由 `rev-parse --is-inside-work-tree --git-common-dir --show-toplevel` 锚定仓根，并按 `workspace_root` `realpath` 精确匹配隔离 linked worktree 的 `status` / `rollback` / `export --curia`。
- **CWD 无关构建分块**：[packages/cli/scripts/build.mjs](../../../packages/cli/scripts/build.mjs) 与 [packages/dsh-host/scripts/build.mjs](../../../packages/dsh-host/scripts/build.mjs) 固定 `esbuild` 参数 `absWorkingDir: pkgRoot`，保证跨调用目录产出的分块路径与内容哈希一致。

### 3. 生命周期、跨单元验证、Git 安全与自动化发版

- **`onRunCleared` 宿主全量零泄漏生命周期**：`clearSessionRun()` 剪枝子代映射（`childToRootSession`、`childAgentToSession`、`childPolicies`），在 Run 无活跃会话时清空 8 张 Run 级 Map（含 `reuseCatalogs`），并经 `onRunCleared` 扇出清理：
  - `ToolHostMemory`、`workflow-assess-gate` 的 `HOST_MEM`、`stop-gate` 的 `tamperNotified`
  - `index.ts` 的 `usageBaselines`、`meter.resetRun` 与 `runGoals`；HMR `'removal'` 同步释放全部句柄
- **`pendingReqs` 跨单元延后集成 Oracle 与 P4 证据格式**：`tools.ts` 计算活跃未完成单元（含 `task` 与 `isSketch`）的 `pendingReqs`，对关联未完成需求的多需求集成 Oracle 自动延后至依赖全闭环再验；`workflow-assess-gate.ts` 强制 P4 `evidenceRef` 匹配 `^[^:]+:\d+$`。
- **`core.quotepath=false`**：[packages/engines/src/git-workspace.ts](../../../packages/engines/src/git-workspace.ts) 在 `HARDENED_PREFIX` 固化 `-c core.quotepath=false`（`+0 LOC`），消除 CJK 路径八进制转义导致的对账与回滚错配。
- **Tag 触发自动化发版**：新增 [.github/workflows/release.yml](../../../.github/workflows/release.yml) 与 [scripts/pack-release.mjs](../../../scripts/pack-release.mjs)（入口 `pnpm run release:pack`）：
  - 由 `v*.*.*` Tag 驱动全量 `verify`、`selftest`、SemVer / Tag 对齐、零 `workspace:*` 断言与危险 `--out` 目录拒收
  - 原子产出双 `.tgz` 与 `SHA256SUMS.txt` 并执行校验和复验与幂等 GitHub Release 发布

## Alternatives considered

- **继续仅靠单测 Mock 而不对照本机 `0.2.2-rc.5` `app.asar` 源码**：无法暴露 `snapshotJsonValue`、Cordis `ReflectService` 代理、`UserMessage` 与经典客户端加载器等 34 项真实宿主契约差异，落选。
- **在 `berrycode check` 中静态导入 `node:sqlite` 或继续按调用方 `cwd` 定位状态库**：破坏 `check` / `rollback` 的零 SQLite 延迟加载契约，并在子目录或 linked worktree 中导致对账错位，落选。
- **禁止跨单元多需求集成 Oracle 或在前置单元验证期立即报错**：会在多 Slice 协作需求中引发不可解死锁或迫使拆碎端到端验证，故采用 `pendingReqs` 延后门禁。
- **维持人工本地 `npm pack` 与手工上传 Release 资产**：无法阻断 Tag 与包版本漂移、漏跑验证门禁及校验和缺失，落选。

## Consequences

- **预算与零缺陷收敛**：收口提交 `d9030ee` 上核心五包持续守住 `≤ 7,500 LOC` 硬红线且零新增第三方运行时依赖；Wave 60 多智能体终审通过零缺陷认证。
- **实证覆盖与线上发版**：全仓单元 / E2E / 消融套件、实运行示例矩阵、CLI `selftest`、工作区严格 `typecheck` 及仓外独立解包 Tarball 验证均全绿通过；GitHub Release `v0.1.1`（Release `46248217467`）已自动发布。
- **实测证据归属**：精确 LOC 实测、各维度测试与矩阵计数及复现命令单点归档于 [2026-11-29-v011-post-release-verification-snapshot.md](../../research/2026-11-29-v011-post-release-verification-snapshot.md)，本笔记不重复手抄。
- **后续盯防点**：DSH 宿主升级至 `0.3.x` 或调整 `sessionProjections` / `slots.inject` 签名时，须同步维护如下真机契约套件：
  - [v011-dsh-runtime-compat.test.ts](../../../evals/v011-dsh-runtime-compat.test.ts)
  - [real-dsh-snapshotjson-and-berrydock.test.ts](../../../evals/real-dsh-snapshotjson-and-berrydock.test.ts)

## Related

- [2026-11-29-v011-post-release-verification-snapshot.md](../../research/2026-11-29-v011-post-release-verification-snapshot.md)
- [2026-11-28-four-wave-adversarial-hardening.md](./2026-11-28-four-wave-adversarial-hardening.md)
- [2026-11-29-upgrade-curia-2-7.md](./2026-11-29-upgrade-curia-2-7.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
- [.github/workflows/release.yml](../../../.github/workflows/release.yml)
- [scripts/pack-release.mjs](../../../scripts/pack-release.mjs)
