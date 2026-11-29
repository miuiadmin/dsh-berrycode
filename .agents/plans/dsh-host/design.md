# dsh-host（DSH Cordis 宿主适配层）总体设计

Type: spec
Status: active
Updated: 2026-11-29
Version: 1.1.0

一句话说明：定义 Layer 2（`packages/dsh-host`，2,827 LOC，含 `dsh-types.ts` 99 LOC）自包含 DSH Bundle 打包清单、3 个单向锁存 JSON Schema 工具、DSH `0.2.2-rc.5` 实测能力探测、宿主直调 `workflowEngine.start()` 门禁与全部运行时桥接。

## 背景

`packages/dsh-host` 是全仓唯一允许导入 `@deepseek-ai/*` 与 Cordis 的包，也是唯一面向 DSH 的可安装 Bundle（顶层仅 `inject = ['agents', 'tools']`、`provide = ['berrycode']`）。v1.1.0 吸收原 `plans/ultracode/design.md` 的宿主代码设计并校准全部本机 DSH `0.2.2-rc.5` 实测 API（关闭二轮审计 A2-02 至 A2-07、A2-11、A2-18、A2-19 与 Phase 3 全部 7 项补丁）。

## 范围

- 包含：自包含打包清单（`package.json`、`cordis.patch.yml`、`scripts/build.mjs`、`skills/`）、`dsh-types.ts`、`index.ts`、`capabilities.ts`、`service.ts`、`tools.ts`、`commands.ts`、`projection.ts`、`bridges/{prompt-context,firewall-post-exec,stop-gate,workflow-assess-gate,workflow-templates,goal-subagent,hmr-retainer}.ts`。
- 不包含：重型侧栏抽屉与 `/api/berrycode.v1` RPC（外置 `dsh-berrycode-cockpit`）、纯领域计算（[core](../core/design.md)）、底层 I/O 引擎（[engines](../engines/design.md)）。

## 契约

### 1. 自包含 DSH Bundle 打包清单（`packages/dsh-host/package.json`）

- 必须为独立可安装单元：内含 `cordis.patch.yml`、`skills/`（严格 4 个按需 Skill）、`lib/index.js`（由 `scripts/build.mjs` 调用 `esbuild` 内联 `@berrycode/core` 与 `@berrycode/engines`，**runtime `dependencies` 严禁含 `workspace:*`**）及 `lib/client.js`（由 `scripts/build.mjs` 调用 `esbuild` 将 `packages/client` 编入，≤ 250 LOC）。
- `package.json` 必填字段（经 DSH `0.2.2-rc.5` `dsh-client-modules` 核验）：
  - `engines.dsh`: `">=0.2.0-rc.2 <0.3.0-0"`
  - `exports`: 必含 `"."` 与 `"./client": "./lib/client.js"`
  - `dsh.bundle`: `{ "patch": "./cordis.patch.yml" }`
  - `dsh.client`: `{ "platform": "web", "inject": ["@deepseek-ai/dsh-client-connection", "@deepseek-ai/dsh-client-ui-conversation", "@deepseek-ai/dsh-client-ui-layout"] }`（必须是含 `platform: "web"` 的对象，绝不简写路径）。

### 2. 三大单向锁存 JSON Schema 工具契约（`tools.ts`）

按 Run 档位单向锁存 `when`（T0/T1 = 0、T2 = `[berry_plan, berry_step]`、T3 = `[berry_plan, berry_step, berry_recall]`），Run 结束前绝不增删工具；工具采用纯 JSON Schema 全量参数定义（`PLAN_PARAMS`、`STEP_PARAMS`、`RECALL_PARAMS` 覆盖各 `action` 所需完整字段与嵌套对象数组）、DSH `0.2.2-rc.5` `output: { schema, render }` 契约（`BERRY_TOOL_OUTPUT`）以及双参 `tools.register(def, { when })`。

- **`berry_plan`**：
  - `action: 'preflight'`：T3 宿主内直调 `workflowEngine.start()` 运行权威 `ultracode-preflight-discovery` 模板，返回结构化调研包与 `blockingQuestions`（含 `multi_select`）；
  - `action: 'record_clarification'`：`{ items: [{ reqId, statement }] }`，硬验宿主已记录真实 `preflight` 回执，且当存在阻塞问题时已由宿主捕获真实 `ask_user_question` 或人类答复（拒收模型自填 `humanResponse`），写入 `CLAR-*` 并将无阻塞时的 `autoResolvedDecisions` 自动落库为 `ledger_notes(kind='ruling_precedent')`，随后置 `ultracode_clarified = 1`；
  - `action: 'lock_plan'`：`{ sliceId, reqs, units, oracles }`，硬验非纯文档/配置类 `REQ`/`EDGE`/`AMD`/`CLAR` 必绑 ≥ 1 行为型 Oracle，校验行为型 Oracle 的 `lockedTestPaths` 指向仓内既有文件且覆盖 `argv` 中的测试路径，并由宿主实算 `computeTestClosureHashes`（拒绝空闭包）持久化落盘；
  - `action: 'refine_sketch'`：`{ sliceId, tasks, oracles, reqIds? }`，禁止覆盖既有单元或 Oracle，校验 `refinedReqIds ⊇ sketchReqIds` 与行为型 Oracle 覆盖，并触发 `context-prewarmer` 冻结编译 L1 Living Reuse Catalog；
  - `action: 'amend'`：`{ newObjective, supersededReqIds, addedReqs, impactedUnitIds }`，**强制校验一次性人类内存令牌 `pendingHumanAmendToken`**（仅 `/berry amend` 命令签发，模型自调直接 `GUARD_BLOCKED`）。
- **`berry_step`**：
  - `action: 'claim_unit'`：`{ unitId }`，写入 `runs.active_unit_id`；
  - `action: 'submit_unit'`：`{ unitId, summary, changedPaths?, commitSha?, hasDiff?, runAnalyzers?, checkFlaky?, enableFlakyProbes? }`，校验无在途写型后台任务，由宿主实算 `buildHostGitDiff`（含未跟踪文本文件）与 `computeGitTreeDigest` 串联 `verifyGitControlPlane`、`runDiffGuard`、`runArchFitnessCheck`（及可选 `runNativeAnalyzers` 与扩展分析器/校验器），执行原地验证并被动采集 Red Receipt；失败且非 `ENV_INFRA` 时按需实调 `runFlakyProbes` 做 2 探针鉴伪（命中 `ISOLATE_DEBT` 自动写入 `ledger_notes(kind='debt')`），经 `reduceFailureRung` 命中 `FRESH_SUBAGENT` 时通过 `dispatchR2Subagent` 实调 `dispatchFreshSubagent` 派发 R2 救火子代理；
  - `action: 'assess'`：`{ checkpoint }`，T3 宿主内直调权威 `workflowEngine.start()`（A1/A5/A6）或执行 `<50ms` 0-Token 确定性门（A2/A3/A4，异常升档 LLM），经四重物理证明后原子落库；当 `VERIFYING` 态获得 `verdict === 'REFINE_NEXT_SLICE'` 时自动经 FSM `refine_next_slice` 边迁回 `SCOPING`；
  - `action: 'record_ruling'`：`{ scopePath, title, summary }`，落库 `ledger_notes(kind='ruling_precedent')`；
  - `action: 'close'`：`{ finalSummary }`，由宿主实算 `checkHostGuards` 与 `evaluateDebtLedger`（核验活跃 `debt` 台账的 `dueAt` 与 `maxFileLoc`，到期或超限自动升级为 `status = 'upgrade_due'` 并使 `I5` 失败阻断关单），校验五大不变量 + T3 四重物理证明全绿，否则返回 `isError: true` 与精确欠账清单。
- **`berry_recall`**（仅 T3 锁存）：
  - `action: 'search'`：`{ query, scopePath?, maxBytes? }`（默认 ≤ 1,536 B）；
  - `action: 'record_debt'`：`{ scopePath, title, summary, ceiling, dueAt?, maxFileLoc?, upgradePlan }`；
  - `action: 'retire_debt'`：`{ noteId }`，校验对应 `debt` 台账存在且满足 `maxFileLoc` 上限（超限返回 `GUARD_BLOCKED`），将台账置为 `status = 'retired'` 并记录检查点事件。
- **统一错误码表（`BerryErrorCode`）**：`INVALID_TRANSITION` | `GUARD_BLOCKED` | `RUN_LOCKED_BY_OTHER_SESSION` | `FIREWALL_BLOCKED` | `ORACLE_FAILED` | `ZERO_TESTS_EXECUTED` | `ULTRACODE_ASSESSMENT_REQUIRED` | `SHELL_WORKFLOW_REJECTED` | `REMEDIATION_LIMIT_REACHED` | `CONTROL_PLANE_TAMPERED` | `BACKGROUND_JOB_ACTIVE` | `WORKSPACE_MUTATED_DURING_VERIFY` | `INFRA_UNHEALTHY` | `FLAKY_STORM_EXCEEDED` | `SCHEMA_VERSION_TOO_NEW` | `UNCLOSED_RUN_STALL` | `BUDGET_EXCEEDED` | `AMENDMENT_CONFLICT`。

### 3. DSH `0.2.2-rc.5` 实测能力探测与单一计量订阅（`capabilities.ts`）

- **Preset 作用域工具与服务按 `agent` 探测**：严禁在顶层 `apply(ctx)` 无参缓存 `ctx.tools.get()`；探测工具调用 `ctx.tools.get(name, agent)`（回退 `agent?.ctx?.tools?.get(name, agent)`），探测 `workflowEngine`、`goals`、`subagents`、`tokenMeter`、`llm` 严格按 `agent?.ctx?.get(name) ?? ctx.get('agentPresets')?.serviceFor(agent, name) ?? ctx.get(name)` 顺序解析。
- **Skill 零拷贝挂载**：`import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'`，调用 `skillCtx.plugin(skillFilesystem, { providerName: 'dsh-berrycode', includeDefaultRoots: false, bundledSkillDir: fileURLToPath(new URL('../skills/', import.meta.url)), watch: false })`（绝不调用不存在的 `applyFilesystemProvider`）。
- **单一全局 `session/event` 订阅、`ask_user_question` 采集与预算熔断**：
  - 仅在顶层注册一条 `ctx.on('session/event', ...)`，按 `sessionId -> runId` 映射聚合主控与全部子代理的 `assistant/message` 与 `assistant/attempt` 末条 usage（四互斥桶 `uncachedInput`/`output`/`cacheRead`/`cacheWrite`，绝不叠 `reasoningTokens`，不假设存在 `costUsd`），经 `onUsageUpdated` 实时落库并在触及 `maxBudgetUsd` 或 `maxHours` 时自动经 FSM 熔断切入 `PAUSED(BUDGET_EXCEEDED)` 并推送投影更新，同时统一消费 `event.type === 'job/settled'`；
  - 联合监听 `tools/post-execute`（`ask_user_question` / `mcp__hapi__ask_user_question`）与 `session/event`（`ask_user/resolved`、`tool/result`），经 `extractAskUserClarificationAnswers` 仅对 T3 Run 写入 `state.clarificationAnswers`；对 `mode: 'timed'` 挂起返回（`status === 'pending'` 或 `pending === true`）与错误/拒绝态忽略不放行，待异步 `ask_user/resolved` 到达后收敛解锁（用户跳过项回填 `(skipped — default recommended)`）；
  - 上下文水位直接复用 `ctx.get('tokenMeter')?.contextPressure(session)`；可用模型列表对接异步 `ctx.get('llm')?.listModels(provider)`；OS 沙箱为 `danger-full-access` 时自动收紧 R3 高危命令确认级别。

### 4. 运行时防绕过桥接、宿主直调 `workflowEngine` 与命令恢复面（`bridges/*`、`commands.ts`）

- **`firewall-post-exec.ts`（堵死 `isError` 逃逸与 PTY/MCP 侧信道）**：
  - 真实字段名锁定为 `exec.name` / `exec.arguments`；`tools.guard` 放行必须返回 `undefined`，阻断返回 `{ reason, info }`；
  - 写前覆盖全部变异工具（`write`/`edit`/`apply_patch`/`str_replace_editor`/`update_goal(complete)`）并管控高危 RCE MCP（如 `mcp__node_repl__js`）及持久化 PTY（`terminal_open`/`terminal_send`/`bash-persistent`：活跃 Run 下禁用或登记为未结后台写者阻塞 `submit_unit`）；
  - **无条件写后对账**：禁止用 `!result.isError` 跳过；在 `tools/execute` around-dispatch 中对「只读白名单外全量工具」登记 `dispatchedSnapshots.set(exec.token, preSnap)`（`pre-execute`/`guard`/`approval` 拒单永不进入 `tools/execute`），在 `post-execute` 或 `finally` 按 `dispatchedSnapshots.has(exec.token)` 无条件执行 O(dirty) 对账、越界回滚与 RAM SQLite 哨兵校验；
  - `agent/created` 对活跃 Run 会话树的全部子代理自动继承只读或 R1–R4 `tools.guard`。
- **`workflow-assess-gate.ts` & `workflow-templates.ts`**：
  - 内置权威 `PREFLIGHT_SCRIPT` 与 `ASSESSMENT_SCRIPT`，由 `berry_plan(preflight)` / `berry_step(assess)` 宿主内直调 `workflowEngine.start({ script, meta, args: sqliteTruth, parent: exec.agent })` 并 `await run.result`（无 `workflowEngine` 时降级并发拉起只读 `ctx.subagents`）；模型自行调通用 `workflow` 工具永不计入 UltraCode 关单回执；
  - 执行四重物理证明（`AttestationEnvelope`：真实只读子代理数、只读取证工具数、`verifyAssessmentTruth` 覆写 `verdict`、磁盘 `file:line` 存在性），未过返回 `SHELL_WORKFLOW_REJECTED`；
  - 维护 `units_done_since_assess`、`remediation_rounds` 与 `gapSignature` 熔断（协议唯一权威见 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)）；判定 `REMEDIATION_REQUIRED` 且未触及熔断上限时，自动将报告中的 `remediationTasks` 物化为待办单元 `rem-<round>-<idx>` 写入 `work_units`，若当前为 `VERIFYING` 则经 `retry_or_advance(advance)` 自动迁回 `EXECUTING`。
- **`goal-subagent.ts`、`stop-gate.ts`、`projection.ts`、`hmr-retainer.ts` 与 `commands.ts`**：
  - `dispatchFreshSubagent` 挂载 `context-prewarmer`（≤ 2.2KB）与 `model-router` 路由结果（覆盖常规派发与 `submit_unit` R2 救火实接线）；
  - `/berry review` 实算工作区 diff 并联合运行 `runDiffGuard` 与 `runNativeAnalyzers` 输出结构化发现；`/berry resume [replan]` 原子接管失效租约后调用 `recoverCrashNonDestructively` 生成 `RecoveryBriefing`，对 T3 Run 自动触发 A4 `recovery` 检查点评估（检出恢复漂移即升档 LLM 审计）；
  - `stop-gate.ts` 在 `agent/turn-stopping` 达 `maxInterventions = 2` 仍未合法关单时强制切 `PAUSED(UNCLOSED_RUN_STALL)` 并输出显式未完结告警横幅；
  - `projection.ts` 纯用 `sessionProjections.register` + `appendPluginRecord` 驱动单行 Dock（零 `/api/berrycode.v1` RPC）；
  - `hmr-retainer.ts` 区分 `'replacement'` 与 `'removal'`，热替换期保活 `AbortController`、RAM 哨兵基线、`pendingHumanAmendToken` 与 `childId -> policy` 表；Run 结案/清理及 HMR `'removal'` 时经 `onRunCleared` 全量零泄漏回收全部 12 张运行时 Map、`ToolHostMemory`、`workflow-assess-gate` 及 `usageBaselines`/`meter`/`runGoals`。

## 验收标准

- [x] `packages/dsh-host` 经 `scripts/build.mjs`（`esbuild`）构建通过自包含检查：含 `cordis.patch.yml`、`skills/`、`lib/client.js`、`dsh.client` 对象及零 runtime `workspace:*`
- [x] `tools.ts` 单测覆盖纯 JSON Schema 全量参数、`output: { schema, render }`、双参 `tools.register(def, { when })`、宿主实算 diff/闭包哈希、`runFlakyProbes`、R2 派发、`REFINE_NEXT_SLICE` 迁移、债项到期升级及人类独占 `pendingHumanAmendToken`
- [x] `firewall-post-exec.ts` 单测覆盖 `tools/execute` `dispatchedSnapshots` 在工具写盘后抛错/abort 时仍无条件执行 O(dirty) 回滚，以及持久化 PTY 与高危 MCP 管控
- [x] `workflow-assess-gate.ts` 单测覆盖宿主直调 `workflowEngine.start()`、四重物理证明拦截空壳/幻觉 `file:line`、`remediationTasks` 自动落库以及模型自调通用 `workflow` 不计关单回执
- [x] Real-Host 与命令单测覆盖 Preset 动态探测顺序、`skillCtx.plugin(skillFilesystem, ...)`、`ask_user_question`（含 `mode: 'timed'` 收敛）、预算熔断、`/berry review`、`/berry resume` 恢复与 HMR `'replacement'` 保活

> Verified: 2026-11-29 · f6fc275 · 5/5 · tests 147
> Quality reviewed: lead agent 于提交 f6fc275 复审 packages/dsh-host/src/*（2,827 LOC，含 dsh-types.ts 99 LOC，涵盖完整 onRunCleared 零泄漏回收——覆盖全部 12 张运行时 Map、ToolHostMemory、workflow-assess-gate、usageBaselines/meter/runGoals 与 HMR removal 清理）、esbuild 固定 absWorkingDir 自包含 Bundle、离线解包 .tgz 独立运行冒烟与 DSH 0.2.2-rc.5 隔离 headless/web Profile 实测（147 条单测全绿，零 Cordis 告警）· 2026-11-29

## 适用边界

本层仅适配 DSH `>=0.2.0-rc.2 <0.3.0-0` Cordis 契约；可选扩展（`dsh-berrycode-parallel`、`dsh-berrycode-cockpit`、`dsh-berrycode-mutator`）通过 `inject = ['berrycode']` 注册至 `service.ts`，不污染核心层。
