# dsh-host（DSH Cordis 宿主适配层）总体设计

Type: spec
Status: active
Updated: 2026-11-28
Version: 1.1.0

一句话说明：定义 Layer 2（`packages/dsh-host`，≤ 1,650 LOC）自包含 DSH Bundle 打包清单、3 个单向锁存 Zod 工具、DSH `0.2.2-rc.5` 实测能力探测、宿主直调 `workflowEngine.start()` 门禁与全部运行时桥接。

## 背景

`packages/dsh-host` 是全仓唯一允许导入 `@deepseek-ai/*` 与 Cordis 的包，也是唯一面向 DSH 的可安装 Bundle（顶层仅 `inject = ['agents', 'tools']`、`provide = ['berrycode']`）。v1.1.0 吸收原 `plans/ultracode/design.md` 的宿主代码设计并校准全部本机 DSH `0.2.2-rc.5` 实测 API（关闭二轮审计 A2-02 至 A2-07、A2-11、A2-18、A2-19 与 Phase 3 全部 7 项补丁）。

## 范围

- 包含：自包含打包清单（`package.json`、`cordis.patch.yml`、`skills/`）、`index.ts`、`capabilities.ts`、`service.ts`、`tools.ts`、`commands.ts`、`projection.ts`、`bridges/{prompt-context,firewall-post-exec,stop-gate,workflow-assess-gate,workflow-templates,goal-subagent,hmr-retainer}.ts`。
- 不包含：重型侧栏抽屉与 `/api/berrycode.v1` RPC（外置 `dsh-berrycode-cockpit`）、纯领域计算（[core](../core/design.md)）、底层 I/O 引擎（[engines](../engines/design.md)）。

## 契约

### 1. 自包含 DSH Bundle 打包清单（`packages/dsh-host/package.json`）

- 必须为独立可安装单元：内含 `cordis.patch.yml`、`skills/`（严格 4 个按需 Skill）、`lib/index.js`（tsdown 内联 `@berrycode/core` 与 `@berrycode/engines`，**runtime `dependencies` 严禁含 `workspace:*`**）及 `lib/client.js`（由 `packages/client` 编入，≤ 250 LOC）。
- `package.json` 必填字段（经 DSH `0.2.2-rc.5` `dsh-client-modules` 核验）：
  - `engines.dsh`: `">=0.2.0-rc.2 <0.3.0-0"`
  - `exports`: 必含 `"."` 与 `"./client": "./lib/client.js"`
  - `dsh.bundle`: `{ "patch": "./cordis.patch.yml" }`
  - `dsh.client`: `{ "platform": "web", "inject": ["@deepseek-ai/dsh-client-connection", "@deepseek-ai/dsh-client-ui-conversation", "@deepseek-ai/dsh-client-ui-layout"] }`（必须是含 `platform: "web"` 的对象，绝不简写路径）。

### 2. 三大单向锁存 Zod 工具契约（`tools.ts`）

按 Run 档位单向锁存 `when`（T0/T1=0、T2=`[berry_plan, berry_step]`、T3=`[berry_plan, berry_step, berry_recall]`），Run 结束前绝不增删工具。

- **`berry_plan`**：
  - `action: 'preflight'`：T3 宿主内直调 `workflowEngine.start()` 运行权威 `ultracode-preflight-discovery` 模板，返回结构化调研包与 `blockingQuestions`（含 `multi_select`）；
  - `action: 'record_clarification'`：`{ items: [{ reqId, statement }] }`，硬验宿主已记录真实 `preflight` 回执，且当有阻塞问题时已捕获真实 `ask_user_question` 或人类答复，写入 `CLAR-*` 并置 `ultracode_clarified = 1`；
  - `action: 'lock_plan'`：`{ sliceId, reqs, units, oracles }`，硬验非纯文档/配置类 REQ/EDGE/CLAR 必绑 ≥ 1 行为型 Oracle 并锁盘传递式测试底座闭包哈希；
  - `action: 'refine_sketch'`：`{ sliceId, tasks, oracles }`，校验 `refinedReqIds ⊇ sketchReqIds` 并触发 `context-prewarmer` 冻结编译 L1 Living Reuse Catalog；
  - `action: 'amend'`：`{ newObjective, supersededReqIds, addedReqs, impactedUnitIds }`，**强制校验一次性人类内存令牌 `pendingHumanAmendToken`**（仅 `/berry amend` 命令签发，模型自调直接 `GUARD_BLOCKED`）。
- **`berry_step`**：
  - `action: 'claim_unit'`：`{ unitId }`，写入 `runs.active_unit_id`；
  - `action: 'submit_unit'`：`{ unitId, summary }`，校验无在途写型后台任务，冻结 `candidateTreeDigest`，执行 5-Rung 原地验证、3 桶 Flaky 分诊与合入提交（被动采集 Red Receipt，无独立 `record_red_receipt` 动作）；
  - `action: 'assess'`：`{ checkpoint }`，T3 宿主内直调权威 `workflowEngine.start()`（A1/A5/A6）或执行 `<50ms` 0-Token 确定性门（A2/A3/A4，异常升档 LLM），经四重物理证明后原子落库；
  - `action: 'record_ruling'`：`{ scopePath, title, summary }`，落库 `ledger_notes(kind='ruling_precedent')`；
  - `action: 'close'`：`{ finalSummary }`，校验五大不变量 + T3 四重物理证明全绿，否则返回 `isError: true` 与精确欠账清单。
- **`berry_recall`**（仅 T3 锁存）：
  - `action: 'search'`：`{ query, scopePath?, maxBytes? }`（默认 ≤ 1,536 B）；
  - `action: 'record_debt'`：`{ scopePath, title, summary, ceiling, dueAt?, maxFileLoc?, upgradePlan }`。
- **统一错误码表（`BerryErrorCode`）**：`INVALID_TRANSITION` | `GUARD_BLOCKED` | `RUN_LOCKED_BY_OTHER_SESSION` | `FIREWALL_BLOCKED` | `ORACLE_FAILED` | `ZERO_TESTS_EXECUTED` | `ULTRACODE_ASSESSMENT_REQUIRED` | `SHELL_WORKFLOW_REJECTED` | `REMEDIATION_LIMIT_REACHED` | `CONTROL_PLANE_TAMPERED` | `BACKGROUND_JOB_ACTIVE` | `WORKSPACE_MUTATED_DURING_VERIFY` | `INFRA_UNHEALTHY` | `FLAKY_STORM_EXCEEDED` | `SCHEMA_VERSION_TOO_NEW` | `UNCLOSED_RUN_STALL` | `BUDGET_EXCEEDED` | `AMENDMENT_CONFLICT`。

### 3. DSH `0.2.2-rc.5` 实测能力探测与单一计量订阅（`capabilities.ts`）

- **Preset 作用域工具按 `agent` 探测**：严禁在顶层 `apply(ctx)` 无参缓存 `ctx.tools.get()`；每次需探测 `workflowEngine`、`goals`、`ask_user_question` 时均按当前 `agent` 调用 `ctx.tools.get(name, agent)` 或 `ctx.get('agentPresets')?.serviceFor(agent, name)`。
- **Skill 零拷贝挂载**：`import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'`，调用 `skillCtx.plugin(skillFilesystem, { providerName: 'dsh-berrycode', includeDefaultRoots: false, bundledSkillDir: fileURLToPath(new URL('../skills/', import.meta.url)), watch: false })`（绝不调用不存在的 `applyFilesystemProvider`）。
- **单一全局 `session/event` 订阅与原生服务复用**：
  - 仅在顶层注册一条 `ctx.on('session/event', ...)`，按 `sessionId -> runId` 映射聚合主控与全部子代理的 `assistant/message` 与 `assistant/attempt` 末条 usage（四互斥桶 `uncachedInput`/`output`/`cacheRead`/`cacheWrite`，绝不叠 `reasoningTokens`，不假设存在 `costUsd`），并统一在此消费 `event.type === 'job/settled'`；
  - 上下文水位直接复用 `ctx.get('tokenMeter')?.contextPressure(session)`；可用模型列表对接异步 `ctx.get('llm')?.listModels(provider)`；OS 沙箱为 `danger-full-access` 时自动收紧 R3 高危命令确认级别。

### 4. 运行时防绕过桥接与宿主直调 `workflowEngine`（`bridges/*`）

- **`firewall-post-exec.ts`（堵死 `isError` 逃逸与 PTY/MCP 侧信道）**：
  - 真实字段名锁定为 `exec.name` / `exec.arguments`；`tools.guard` 放行必须返回 `undefined`，阻断返回 `{ reason, info }`；
  - 写前覆盖全部变异工具（`write`/`edit`/`apply_patch`/`str_replace_editor`/`update_goal(complete)`）并管控高危 RCE MCP（如 `mcp__node_repl__js`）及持久化 PTY（`terminal_open`/`terminal_send`/`bash-persistent`：活跃 Run 下禁用或登记为未结后台写者阻塞 `submit_unit`）；
  - **无条件写后对账**：禁止用 `!result.isError` 跳过；在 `tools/execute` around-dispatch 中对「只读白名单外全量工具」登记 `dispatchedSnapshots.set(exec.token, preSnap)`（`pre-execute`/`guard`/`approval` 拒单永不进入 `tools/execute`），在 `post-execute` 或 `finally` 按 `dispatchedSnapshots.has(exec.token)` 无条件执行 O(dirty) 对账、越界回滚与 RAM SQLite 哨兵校验；
  - `agent/created` 对活跃 Run 会话树的全部子代理自动继承只读或 R1–R4 `tools.guard`。
- **`workflow-assess-gate.ts` & `workflow-templates.ts`**：
  - 内置权威 `PREFLIGHT_SCRIPT` 与 `ASSESSMENT_SCRIPT`，由 `berry_plan(preflight)` / `berry_step(assess)` 宿主内直调 `workflowEngine.start({ script, meta, args: sqliteTruth, parent: exec.agent })` 并 `await run.result`（无 `workflowEngine` 时降级并发拉起只读 `ctx.subagents`）；模型自行调通用 `workflow` 工具永不计入 UltraCode 关单回执；
  - 执行四重物理证明（`AttestationEnvelope`：真实只读子代理数、只读取证工具数、`verifyAssessmentTruth` 覆写 `verdict`、磁盘 `file:line` 存在性），未过返回 `SHELL_WORKFLOW_REJECTED`；
  - 维护 `units_done_since_assess`、`remediation_rounds` 与 `gapSignature` 熔断（协议唯一权威见 [ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)）。
- **`goal-subagent.ts`、`stop-gate.ts`、`projection.ts`、`hmr-retainer.ts`**：
  - 派发 Fresh Subagent 时挂载 `context-prewarmer`（≤2.2KB）与 `model-router` 路由结果；
  - `stop-gate.ts` 在 `agent/turn-stopping` 达 `maxInterventions = 2` 仍未合法关单时强制切 `PAUSED(UNCLOSED_RUN_STALL)` 并输出显式未完结告警横幅；
  - `projection.ts` 纯用 `sessionProjections.register` + `appendPluginRecord` 驱动单行 Dock（零 `/api/berrycode.v1` RPC）；
  - `hmr-retainer.ts` 区分 `'replacement'` 与 `'removal'`，热替换期保活 `AbortController`、RAM 哨兵基线、`pendingHumanAmendToken` 与 `childId -> policy` 表。

## 验收标准

- [x] `packages/dsh-host` 构建产物通过自包含检查：含 `cordis.patch.yml`、`skills/`、`lib/client.js`、`dsh.client` 对象及零 runtime `workspace:*`
- [x] `tools.ts` 单测覆盖 3 工具全部动作、人类独占 `pendingHumanAmendToken` 拦模型自调 `amend` 及全部 `BerryErrorCode`
- [x] `firewall-post-exec.ts` 单测覆盖 `tools/execute` `dispatchedSnapshots` 在工具写盘后抛错/abort 时仍无条件执行 O(dirty) 回滚，以及持久化 PTY 与高危 MCP 管控
- [x] `workflow-assess-gate.ts` 单测覆盖宿主直调 `workflowEngine.start()`、四重物理证明拦截空壳/幻觉 `file:line`、以及模型自调通用 `workflow` 不计关单回执
- [x] Real-Host 测试覆盖 Preset 动态探测 `ctx.tools.get(name, agent)`、`skillCtx.plugin(skillFilesystem, ...)` 挂载、单一全局 `session/event` 计量不双计与 HMR `'replacement'` 保活

> Verified: 2026-11-28 · fbd0c4f · 5/5 · tests 81
> Quality reviewed: lead agent 复审 packages/dsh-host/src/*、自包含 Bundle 与 DSH 0.2.2-rc.5 berry-dev/berry-web-dev 隔离 Profile 实测（81 单测与 15 任务 E2E 全绿）· 2026-11-28

## 适用边界

本层仅适配 DSH `>=0.2.0-rc.2 <0.3.0-0` Cordis 契约；可选扩展（`dsh-berrycode-parallel`、`dsh-berrycode-cockpit`、`dsh-berrycode-mutator`）通过 `inject = ['berrycode']` 注册至 `service.ts`，不污染核心层。
