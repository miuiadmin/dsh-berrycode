# dsh-host（DSH Cordis 宿主适配层）总体设计

Type: spec
Status: active
Updated: 2026-11-28
Version: 1.0.0

一句话说明：定义 Layer 2（`packages/dsh-host`）的 3 个单向锁存 Zod 工具精确契约、`DshHostCapabilities` 能力与费用探针、Cordis 扩展服务与多 Profile 生命周期桥接。

## 背景

`packages/dsh-host` 是全仓唯一允许导入 `@deepseek-ai/*` 与 Cordis 的层（预算 ≤ 2,000 LOC），顶层仅声明 `export const inject = ['agents', 'tools']` 与 `export const provide = ['berrycode']`。本规格关闭审计项 P0-03、P0-07、P1-03。

## 范围

- 包含：`index.ts`、`capabilities.ts`、`service.ts`、`tools.ts`、`commands.ts`、`projection-rpc.ts` 与 `bridges/*`。
- 不包含：纯状态机运算（[core](../core/design.md)）、SQLite/Git 底层实现（[engines](../engines/design.md)）与 UltraCode 评估脚本正文（[ultracode](../ultracode/design.md)）。

## 契约

### 1. 三大单向锁存 Zod 工具契约（`tools.ts`）

工具经 `tools.register(defineTool({ ..., output: { schema, render } }), { when })` 注册；`when` 仅按活跃 Run 档位单向锁存（T0/T1=0、T2=`[berry_plan, berry_step]`、T3=`[berry_plan, berry_step, berry_recall]`），Run 结束前不中途增删。

#### (1) `berry_plan`（规划、修订、澄清锁盘与 Sketch 细化）

- 输入（Discriminated Union on `action`）：
  - `action: 'lock_plan'`：`{ sliceId, reqs: [{ reqId, kind, statement, forbiddenGlobs? }], units: [{ unitId, parentId?, kind, seq, wave, isSketch, title, scopeSummary, reqIds, dependsOn, allowedWriteGlobs }], oracles: [{ oracleId, reqIds, kind, argv, lockedTestPaths, timeoutTier }] }`
  - `action: 'refine_sketch'`：`{ sliceId, tasks: [...], oracles: [...] }`（强校验 `refinedReqIds ⊇ sketchReqIds`）
  - `action: 'record_clarification'`：`{ items: [{ reqId, statement }] }`（T3 一次性澄清落盘，写入 `CLAR-*` 并置 `ultracode_clarified = 1`）
  - `action: 'amend'`：`{ newObjective, supersededReqIds, addedReqs, impactedUnitIds }`（触发 `reconcileAmendment` 原子事务与旧世代子代理取消）
- 输出：`{ ok: boolean, state: RunState, revision: number, chainDigest: string, summary: string, errorCode?: BerryErrorCode }`。

#### (2) `berry_step`（单元推进、红灯回执、验证触发、Ruling 登记与 100% 关单）

- 输入（Discriminated Union on `action`）：
  - `action: 'claim_unit'`：`{ unitId }`（写入 `runs.active_unit_id` 并打写前 Git Plumbing 快照）
  - `action: 'record_red_receipt'`：`{ oracleId }`（宿主在裁判树实跑确认合法 Red 并落库 `red_receipt_sha`）
  - `action: 'submit_unit'`：`{ unitId, summary, retiredIdentifiers?: string[] }`（迁入 `VERIFYING`，依次跑 Rung 1–5、整合门与波纹对账）
  - `action: 'record_ruling'`：`{ scopePath, title, summary }`（写入 `ledger_notes(kind='ruling_precedent')` 与 `events`）
  - `action: 'close'`：`{ finalSummary }`（遍历五大不变量；T3 额外强验 `ultracode_clarified === 1`、`last_assess_epoch >= workspace_tree_epoch` 与 `READY_FOR_100PCT_CLOSEOUT`，任一缺口返回 `isError: true` + 结构化缺口列表）
- 输出：`{ ok: boolean, state: RunState, epoch: number, verdict?: string, gaps?: readonly string[], errorCode?: BerryErrorCode }`。

#### (3) `berry_recall`（仅 T3 锁存：按目录检索 FTS5 活体台账与登记技术债）

- 输入（Discriminated Union on `action`）：
  - `action: 'search'`：`{ query: string, scopePath?: string, maxBytes?: number }`（默认上限 `1536` 字节）
  - `action: 'record_debt'`：`{ scopePath, title, summary, ceiling, triggerPredicate, upgradePlan }`
- 输出：`{ ok: boolean, notes?: readonly LedgerNote[], noteId?: string, errorCode?: BerryErrorCode }`。

#### 统一错误码表（`BerryErrorCode`）

`INVALID_TRANSITION` | `GUARD_BLOCKED` | `RUN_LOCKED_BY_OTHER_SESSION` | `FIREWALL_BLOCKED` | `ORACLE_FAILED` | `ZERO_TESTS_EXECUTED` | `ULTRACODE_ASSESSMENT_REQUIRED` | `REMEDIATION_LIMIT_REACHED` | `BUDGET_EXCEEDED` | `AMENDMENT_CONFLICT`

### 2. 能力探测与费用/Token 用量探针（`capabilities.ts`）

- 全特征探测（零版本号分支），完整矩阵承接 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §6.1。
- 费用与 Token 计量探针（关闭 P1-03）：
  - 订阅 `session/event`（主控会话）与子代理 `agent/created` 挂载的 `session/event`，累计 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens` 至 `runs.spent_tokens`；
  - 若宿主配置了可选模型单价表（或 DSH 事件携带 `costUsd`），实时折算累计 `runs.spent_usd`；命中 `max_budget_usd`（或无价目表时命中 `--max-tokens`）立即经边 #7/#3 切入 `PAUSED`；
  - 若用户传了 `--budget <usd>` 但当前环境无单价表，启动时在首条回执明确标注 `cost_pricing_unavailable` 并自动降级为默认 Token 预算软告警（不静默假装已控费）。

### 3. 多窗口会话隔离、防绕过与 HMR 保活（`bridges/*`）

- 会话身份优先级：优先取 `agent.session.id`（同进程最权威），CLI/外部回退 `process.env.DSH_SESSION_ID`。
- `firewall-post-exec.ts`：`tools/pre-execute({ prepend: true })` 返回 `{ kind: 'deny', reason, info }`（禁用 `cancel`）+ 纯同步 `agent.ctx.tools.guard()`；写后在 `tools/post-execute` 执行临时索引 Git 对账（缺失时降级至 `tools/result` 同步栈帧 + 写前惰性对账）。
- `stop-gate.ts`：拦截 `update_goal(action='complete')` 未过全量不变量即 `deny`；仅在主会话模型跳过 `berry_step(close)` 口头结项时于 `agent/turn-stopping` 内做受控 `agent.inject()`（`maxInterventions = 2`，忽略 `subagent`，检测到新人类输入立即让位）。
- `hmr-retainer.ts`：监听 `internal/plugin` 区分 `'replacement'`（经 `Symbol.for('berrycode.dsh.retention.v1')` 保活 `AbortController`、Worktree 槽位句柄与 `childId -> policy` 表）与 `'removal'`（彻底释放资源）。

## 验收标准

- [ ] 3 个 Zod 工具单测覆盖全部子动作合法/非法入参、`when` 单向锁存与错误码返回
- [ ] `DshHostCapabilities` 在缺 `settings`/`goals`/`connection`/`sessionProjections` 的精简 Mock 宿主中零抛错激活并正确走降级路径
- [ ] 费用探针单测覆盖主控 + 子代理 Token 聚合、有价目表按 USD 熔断、无价目表显式标注并按 Token 降级
- [ ] Real-Host 集成测试验证 `tools/pre-execute` 返回 `deny`、`update_goal(complete)` 被硬阻断、以及 HMR `'replacement'` 不丢失在途子代理状态

## 适用边界

本层仅适配 DSH `>=0.2.0-rc.2` Cordis 插件契约（参考本机 DSH `0.2.2-rc.5` 实证 API）；若宿主未来变更私有事件名，通过 `capabilities.ts` 集中探测隔离影响面。
