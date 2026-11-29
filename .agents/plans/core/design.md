# core（纯领域微内核）总体设计

Type: spec
Status: active
Updated: 2026-11-29
Version: 1.1.0

一句话说明：定义 Layer 0（`@berrycode/core`，≤ 1,900 LOC）零 I/O、零外部依赖的全部领域值对象、5 态 14 边状态机、覆盖图与真相校验、风险分级模型路由、R1–R4 防火墙及 3 桶 Flaky 故障归约器。

## 背景

`packages/core` 是领域值对象与纯函数算法的唯一权威归属（跨层 Outbound Ports 与上位架构见 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §3.3）。v1.1.0 吸收二轮对抗审计升级：新增 `RecoveryBriefing`、`FailureCategory`、`model-router.ts`、`verifyAssessmentTruth`、`events.event_hash` 链计算与人类 `amend` 令牌守卫，删去硬编码模型名子串表与独立 Red Receipt 动作。

## 范围

- 包含：`types.ts`、`fsm.ts`、`coverage-graph.ts`、`classifier.ts`、`model-router.ts`、`firewall.ts`、`ports.ts`（含 `index.ts` 统一导出；`ports.ts` 定义与 `AbortSignal` 结构化兼容的纯 ES2023 `CancelSignal` `{ readonly aborted: boolean }`）。
- 不包含：SQLite/Git I/O（归属 [engines](../engines/design.md)）与 DSH Cordis 适配（归属 [dsh-host](../dsh-host/design.md)）。

## 契约

### 1. 完整领域值对象（`types.ts`）

```ts
export type RunTier = 0 | 1 | 2 | 3;
export type RunState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type RunOutcome = 'completed' | 'cancelled' | 'aborted' | null;
export type ReqKind = 'REQ' | 'EDGE' | 'NG' | 'AMD' | 'CLAR';
export type LedgerNoteKind = 'decision' | 'debt' | 'ruling_precedent' | 'shared_primitive';
export type OracleProofStatus = 'unverified' | 'proven' | 'stale_by_ripple' | 'failed' | 'retired';
export type AssessVerdict =
  | 'CONTINUE'
  | 'REFINE_NEXT_SLICE'
  | 'REMEDIATION_REQUIRED'
  | 'READY_FOR_100PCT_CLOSEOUT'
  | 'PAUSE_FOR_HUMAN';

export type FailureCategory =
  | 'ENV_INFRA'
  | 'DETERMINISTIC_CODE_DEFECT'
  | 'SUSPECTED_FLAKE'
  | 'FLAKY_REGRESSION';

export interface RecoveryBriefing {
  readonly runId: string;
  readonly state: RunState;
  readonly activeUnitId: string | null;
  readonly crashRef: string | null;
  readonly restoredPaths: readonly string[];
  readonly preservedWipPaths: readonly string[];
  readonly lastEventsSummary: readonly string[];
  readonly redactedLogTail: string; // 已脱敏，总序列化体硬上限 ≤ 1,536 B
}

export interface PrewarmContextPack {
  readonly reuseCatalog: string;     // ≤ 1,200 B，冻结进 L1 前缀
  readonly neighborExports: string;
  readonly coChangeHints: readonly string[];
  readonly relevantNotes: readonly string[];
  readonly curiaActivePointers: readonly string[];
  readonly totalBytes: number;       // 预热包硬上限 ≤ 2,200 B
}

export interface ModelRouteDecision {
  readonly role: 'architect' | 'auditor' | 'implementer_high' | 'implementer_std' | 'implementer_eco';
  readonly selection: 'frontier' | 'standard' | 'fast' | 'inherit';
  readonly preferOrthogonalFamily: boolean; // R2 救火或对抗评估时为 true
  readonly reason: string;
}

export interface LedgerNote {
  readonly noteId: string;
  readonly kind: LedgerNoteKind;
  readonly scopePath: string;
  readonly title: string;
  readonly summary: string; // ≤ 400 chars
  readonly ceiling?: string | null;
  readonly dueAt?: number | null;
  readonly maxFileLoc?: number | null;
  readonly upgradePlan?: string | null;
  readonly status: 'active' | 'upgrade_due' | 'retired';
}
```

### 2. 5 态 14 边 FSM、覆盖图真相校验与事件哈希链（`fsm.ts`、`coverage-graph.ts`）

- `transitionRun(snapshot, event)` 穷举实现 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §5.2 全部 14 边；关键守卫包括：
  - `lock_plan`（`lockPlanGaps`）：空活跃需求集报 `NO_ACTIVE_REQUIREMENTS` 禁止锁盘；非纯文档/配置类活跃 `REQ`/`EDGE`/`AMD`/`CLAR` 必绑 ≥ 1 单元与 ≥ 1 行为型 Oracle（`unit`/`integration`）；存活的非纯文档/配置 `task` 代码单元若未绑定任何活跃受审需求即报 `DETACHED_CODE_UNIT`；同时拦 T3 未澄清、当前 Sketch Slice 未细化、细化丢需求与依赖成环；
  - `amend`：必须持有 `humanAmendAuthorized === true`（由宿主人类独占一次性内存令牌证明）；
  - `unit_ready`：无在途写型后台任务；
  - `pause_or_stop` / `breaker_or_redline`：显式承接 `CONTROL_PLANE_TAMPERED`、`UNCLOSED_RUN_STALL`、`FLAKY_STORM_EXCEEDED`。
- `computeInvariants(snapshot)`（`I1`）：要求活跃受审需求非空、无 `DETACHED_CODE_UNIT`、无未清修订，且全部必需 Oracle——含绑定活跃需求的 Oracle 以及全部存活 `nongoal_guard` 与 `cross_exam` Oracle——均处于 `proven` 且满足 `provenEpoch >= dirtyEpoch`。
- `verifyAssessmentTruth(activeReqs, oracles, auditReport)`（供四重物理证明 P3 调用）：校验活跃需求集与 `requirementAudit` 均非空、`requirementAudit` 100% 覆盖 SQLite 活跃 `REQ`/`EDGE`/`AMD`/`CLAR` 且全为 `VERIFIED_100`、全部必需 Oracle（含存活 `nongoal_guard` 与 `cross_exam`）均处于 `proven` 且 `provenEpoch >= dirtyEpoch`、`evidenceAudit.allOraclesProvenAndFresh !== false`、`evidenceAudit.antiSlopClean !== false`、`evidenceAudit.blockingFindings` 为空、`architectureHealth.status !== 'DEGRADED'`、无 `planMandatedDefects` 与 `remediationTasks`；任一不满足即强制将非 `PAUSE_FOR_HUMAN` 结论覆写为 `verdict = 'REMEDIATION_REQUIRED'`。
- `computeEventHash(prevHash, kind, payloadJson)`：纯 SHA-256 不可变事件链计算（替代原 `runs.chain_digest`）。

### 3. 四档微胶囊编译与风险分级模型路由（`classifier.ts`、`model-router.ts`）

- 四档触发矩阵与常驻字节预算见 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §5.3、§7.1；`classifyTier(signal)` 在 `hasActiveRun === true` 时经 `TierSignal.activeRunTier`（`2 | 3`）单向锁定当前 Run 档位，不因后续轮次局部意图回退降档。
- 微胶囊默认全模型统一 **≤ 260 B 纯数据态**（不再维护易过时的模型名子串表；配置开启 `verboseCapsule` 时允许 ≤ 420 B 附 1 句动作指针）：`[BERRY T<tier>|<state>|r<rev>|e<epoch>|u=<unitId>|req=<proven>/<total>|stale=<n>|assess=<ok|due>]`。
- `routeModelForTask(input)` 确定性风险分级路由：
  - **锁死 `frontier`**：`SCOPING`、Slice 评估/终审、Wave 0 共享契约、触及高危路径（`isHighRiskPath` 归一化路径分隔符并按 camelCase 边界拆分标识符后匹配 `auth|crypto|payments?|migrations?|firewall|fsm|sqlite`）以及 `R2` 救火（多家族环境置 `preferOrthogonalFamily = true`）；
  - **默认 `standard`**：常规 Wave 1+ 机械任务（配置 `economyMechanical: true` 时可下放 `fast`）；
  - **单模型环境**：零报错降级返回 `selection: 'inherit'`。

### 4. R1–R4 防火墙、3 桶 Flaky 故障分诊与被动 Red Receipt（`firewall.ts`）

- 写前 4 条零误报红线（`evaluateWrite`）：先将 `~` 与 `~/` 按 `homeDir` 展开并规范化路径，经线性时间 DP `globMatches` 匹配（免疫回溯型 ReDoS），再校验 R1（仓外 `$DSH_HOME/berrycode/**` + 敏感凭据禁区 `~/.ssh/**`、`~/.aws/**`、`~/.oppo-agent/**`、`*USER-TOKEN.txt`、`**/.env*`）、R2（Non-Goal 与租约边界）、R3（不可逆数据销毁、高信噪比混淆管道如 `base64 -d | sh` 与本地新建危险脚本）、R4（传递式测试底座闭包与 POSIX 硬链接 `nlink !== 1`）。
- Shell 命令深度解析（`evaluateShell`）：递归剥离最多 16 层包装器（`env`/`sudo`/`command`/`nohup`/`timeout`/`exec`/`nice`、前导环境变量赋值与 `env -S`/`--split-string` 参数拆解）并提取嵌套 `sh`/`bash`/`zsh`/`dash`/`pwsh` `-c` 脚本分段校验；管道到 Shell 识别由单遍线性扫描器 `hasPipeToShell` 执行（闭合 POSIX 管道与 `O(N^2)` 边缘）；硬阻断 `git update-index --skip-worktree` 与 `--assume-unchanged` 隐匿工作区变更（`R1_CONTROL_PLANE`，`requiresConfirmation: false`），并拦截 `rm -rf ~`/`$HOME`/越出 `repoRoot`、磁盘/SQL 销毁、混淆管道与危险本地脚本。
- 3 桶前置故障分诊（`classifyFailure` + `reduceFailureRung`）：
  1. `ENV_INFRA`（`EADDRINUSE`、`OOM 137`、容器/依赖拉取超时）：自动环境恢复 ≤ 2 次，**不消耗 `retry_rung`**，超限报 `INFRA_UNHEALTHY` 切 `PAUSED`；
  2. `DETERMINISTIC_CODE_DEFECT`：正常沿 `R1 → R2 → R3` 推进并按结构化签名去重，R3 熔断并将 DAG 下游标 `blocked_by_upstream`；
  3. `SUSPECTED_FLAKE`：交引擎跑 2 探针鉴伪——若波动用例触及本次改动面定性为 `FLAKY_REGRESSION` 报 R1 修并发竞态；若属无关历史抖动则隔离记债（单 Run 硬帽 ≤ 3 次，超限报 `FLAKY_STORM_EXCEEDED` 切 `PAUSED`）。
- 被动 Red Receipt 规则：新建行为型 Oracle 首次运行非语法错误失败时，由引擎被动记录 `red_receipt_sha`，不暴露独立工具动作；纯静态/配置/重构/Wave 0 类型前置任务显式豁免。

## 验收标准

- [x] `packages/core` 依赖方向 CI 门禁验证严格零 Node I/O、零 `@deepseek-ai/*`、零第三方依赖
- [x] `fsm.ts` 单元测试覆盖全部 14 条迁移边、`humanAmendAuthorized` 守卫、`CONTROL_PLANE_TAMPERED` 与 `UNCLOSED_RUN_STALL`
- [x] `coverage-graph.ts` 单测覆盖 `NO_ACTIVE_REQUIREMENTS`、`DETACHED_CODE_UNIT`、`nongoal_guard`/`cross_exam` 新鲜度、`verifyAssessmentTruth`（含 `antiSlopClean`/`architectureHealth` 强制覆写）与 `event_hash` 链
- [x] `classifier.ts` 与 `model-router.ts` 单测覆盖 T0/T1 0 B、`activeRunTier` 单向锁定、默认 ≤ 260 B 微胶囊、camelCase 高危路径拆分/R2 锁 `frontier` 及单模型 `inherit`
- [x] `firewall.ts` 单测覆盖 R1 凭据禁区、`~` 展开、Shell 包装器递归剥离（含 `env -S`）、`git update-index --skip-worktree` 阻断、R4 传递闭包/硬链接与 3 桶 Flaky 分诊硬帽

> Verified: 2026-11-29 · f6fc275 · 5/5 · tests 587
> Quality reviewed: lead agent 于提交 f6fc275 复审 packages/core/src/*（1,639 LOC ≤ 1,900 LOC，自 Wave 26 起零核心增量稳定收敛；承接 Wave 15/27 二次零缺陷收敛认证 certifiedClean: true，统一单遍线性 O(N) scan(pre) 扫描、线性时间 DP globMatches 与 POSIX sh 双括号/反引号双语方言闸门闭合全部审计绕过项，严格通过 AST 边界门禁与 587 条离线单测）· 2026-11-29

## 适用边界

本模块只执行纯内存确定性计算；持久化事务、Git 进程与 DSH 事件桥接见 [engines/design.md](../engines/design.md) 与 [dsh-host/design.md](../dsh-host/design.md)。
