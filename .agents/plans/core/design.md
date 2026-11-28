# core（纯领域微内核）总体设计

Type: spec
Status: active
Updated: 2026-11-28
Version: 1.0.0

一句话说明：定义 Layer 0（`@berrycode/core`）零 I/O、零外部依赖的完整领域类型、5 态 14 边状态机、四档分类与微胶囊编译、覆盖图修订规划及 Red Receipt 豁免契约。

## 背景

`packages/core` 是整个系统的纯函数核心（总预算 ≤ 1,800 LOC），不导入任何 `@deepseek-ai/*` 或 Node I/O 模块。上位架构见 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)，本规格补齐 M0 可直接编码的精确类型与算法边界（关闭审计项 P0-04、P0-05、P0-09）。

## 范围

- 包含：`types.ts`、`fsm.ts`、`coverage-graph.ts`、`classifier.ts`、`firewall.ts`、`ports.ts`。
- 不包含：SQLite 落盘、Git 子进程、DSH Cordis 钩子与网络/文件系统读取（分别归属 [engines](../engines/design.md) 与 [dsh-host](../dsh-host/design.md)）。

## 契约

### 1. 补全核心领域类型（`types.ts`）

```ts
export type RunTier = 0 | 1 | 2 | 3;
export type RunState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type RunOutcome = 'completed' | 'cancelled' | 'aborted' | null;
export type ReqKind = 'REQ' | 'EDGE' | 'NG' | 'AMD' | 'CLAR';
export type OracleProofStatus = 'unverified' | 'proven' | 'stale_by_ripple' | 'failed' | 'retired';
export type AssessVerdict =
  | 'CONTINUE'
  | 'REFINE_NEXT_SLICE'
  | 'REMEDIATION_REQUIRED'
  | 'READY_FOR_100PCT_CLOSEOUT'
  | 'PAUSE_FOR_HUMAN';

export interface TurnSignal {
  readonly hasActiveRun: boolean;
  readonly activeRunTier: 2 | 3 | null;
  readonly explicitCommand: 'berry' | 'ultracode' | 'marathon' | null;
  readonly intentKind: 'readonly' | 'local_edit';
}

export interface RunSnapshot {
  readonly runId: string;
  readonly tier: 2 | 3;
  readonly state: RunState;
  readonly outcome: RunOutcome;
  readonly objectiveRevision: number;
  readonly workspaceTreeEpoch: number;
  readonly ultracodeClarified: boolean;
  readonly unitsDoneSinceAssess: number;
  readonly remediationRounds: number;
  readonly lastAssessEpoch: number;
  readonly lastAssessVerdict: AssessVerdict | null;
  readonly activeUnitId: string | null;
  readonly allActiveReqsCovered: boolean;
  readonly allBoundOraclesProvenAndFresh: boolean;
  readonly hasPendingAmendments: boolean;
  readonly hasUnresolvedFirewallRevert: boolean;
  readonly hasNextPendingUnit: boolean;
  readonly nextSliceIsSketch: boolean;
  readonly currentUnitRetryRung: 0 | 1 | 2 | 3;
  readonly budgetExceeded: boolean;
}

export type DomainEvent =
  | { readonly type: 'start_run'; readonly tier: 2 | 3 }
  | { readonly type: 'cancel' }
  | { readonly type: 'pause_scoping'; readonly reason: string }
  | { readonly type: 'plan_locked' }
  | { readonly type: 'amend_or_refine'; readonly reason: 'amend' | 'next_sketch' }
  | { readonly type: 'unit_ready'; readonly unitId: string }
  | { readonly type: 'pause_or_stop'; readonly reason: string }
  | { readonly type: 'retry_or_advance'; readonly kind: 'retry' | 'next_unit' }
  | { readonly type: 'refine_next_slice' }
  | { readonly type: 'breaker_or_redline'; readonly reason: string }
  | { readonly type: 'all_invariants_closed' }
  | { readonly type: 'resume_exec' }
  | { readonly type: 'resume_replan' }
  | { readonly type: 'abort' };

export interface DomainEffect {
  readonly kind:
    | 'cancel_stale_subagents'
    | 'mark_downstream_blocked'
    | 'reset_assess_counter'
    | 'release_lease_and_goal'
    | 'record_event';
  readonly detail: Record<string, unknown>;
}

export interface WriteIntent {
  readonly toolName: string;
  readonly targetPaths: readonly string[]; // 已按 realpath 归一化为仓库相对路径
  readonly rawCommand?: string;
  readonly isDestructiveSqlOrFs: boolean;
}

export interface AmendmentReconcileInput {
  readonly runId: string;
  readonly newObjective: string;
  readonly supersededReqIds: readonly string[];
  readonly addedReqs: readonly { readonly reqId: string; readonly kind: ReqKind; readonly statement: string }[];
  readonly impactedUnitIds: readonly string[];
}

export interface AmendmentReconcileResult {
  readonly nextRevision: number;
  readonly nextChainDigest: string;
  readonly retiredUnitIds: readonly string[];
  readonly retiredOracleIds: readonly string[];
  readonly waivedLockedTestPaths: readonly string[];
  readonly resetUnitIds: readonly string[];
}
```

### 2. 四档分类、T0 到 T1 升档与微胶囊编译（`classifier.ts`）

- 分类规则：存在活跃 Run 时固定返回其 `activeRunTier`（单向锁存工具，Run 期间绝不抖动）；无活跃 Run 且收到 `/berry ultracode` 或 `/berry marathon` 返回 T3（锁存 3 工具）；收到 `/berry` 返回 T2（锁存 2 工具）；否则 `intentKind === 'local_edit'` 返回 T1（0 B / 0 工具，开启 R1 与 R3 底线），`readonly` 返回 T0（0 B / 0 工具）。
- 回合内 T0 到 T1 切换：同一回合无活跃 Run 时，首次调用 `write`/`edit` 由主机实时将当前回合标记为 T1，无需变更工具列表或系统提示，保持 0 B 开销。
- `ModelProfile` 映射规则：按小写模型名子串匹配家族与思考标志——含 `deepseek-r` / `reasoner` / `thinking` / `o1` / `o3` / `o4` / `gpt-5` / `gemini-2.5` / `gemini-4` 视为 `isReasoningModel = true`；其余默认 `false`（用户可在设置显式覆写）。
- 微胶囊精确文本格式（固定字段序，超字节上限直接裁剪 `note` 而不裁核心指针）：
  - 强推理模型（≤ 260 B）：`[BERRY T<tier>|<state>|r<rev>|e<epoch>|u=<unitId>|req=<proven>/<total>|stale=<n>|assess=<ok|due>]`（可选附一行 `CHANGED_DOC:<path>` 或 `DEBT_DUE:<path>`）；
  - 标准模型（≤ 420 B）：在纯数据行下追加 1 句≤ 120 B 的当前状态正向动作指针。

### 3. 5 态 14 边迁移守卫与 3 阶梯故障归约（`fsm.ts`、`firewall.ts`）

- `transitionRun(snapshot, event)` 穷举实现 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §5.2 全部 14 条合法边，任何未命中边返回 `{ ok: false, code: 'INVALID_TRANSITION' }`，守卫未满足返回 `{ ok: false, code: 'GUARD_BLOCKED', reason }`。
- 结构化故障签名：`StructuredFailureSig = { oracleId, ruleIds, touchedSymbols, errorClass }`；连续两轮签名等价或 `lastBlockingCount` 未严格下降时，由 `reduceFailureRung` 强制跳升至下一阶梯（`R1 → R2 → R3`），到 `R3` 发射 `mark_downstream_blocked` 效应并进入 `PAUSED`。

### 4. Red Receipt 豁免矩阵与合法红灯判据（`coverage-graph.ts`）

- 强制要求 `red_receipt_sha !== null`：`oracle.kind ∈ {'unit', 'integration'}` 且绑定新建 `REQ` / `EDGE` / `CLAR` 的行为型测试。
- 明确豁免（允许 `red_receipt_sha === null`）：① `oracle.kind ∈ {'static', 'nongoal_guard', 'cross_exam'}`；② 既有回归测试（修改前已通过基线）；③ Wave 0 纯类型/Schema 定义、纯重构（无新公开行为）与纯配置/文档任务。
- 编译期合法红灯判据：在 TS/Rust/Go 静态语言中，先写契约测试引用尚未导出的目标符号导致 `TS2305` / `TS2307` / `MODULE_NOT_FOUND` / Rust `E0425` / Go `undefined` 属于**合法 Red**；仅文件自身词法/语法解析错误（`SyntaxError` / `TS1005`）拒绝签发 Red Receipt。

## 验收标准

- [ ] `packages/core` 全部源文件的导入检查通过零 Node 内置模块、零 `@deepseek-ai/*`、零第三方依赖断言
- [ ] `fsm.ts` 单元测试覆盖全部 14 条合法迁移边、全部守卫拒绝分支与非法源状态矩阵
- [ ] `classifier.ts` 单元测试覆盖 T0/T1 严格 0 B、强推理模型微胶囊 ≤ 260 B、标准模型 ≤ 420 B 与 T0 到 T1 零工具抖动
- [ ] `coverage-graph.ts` 单元测试覆盖 `reconcileAmendment` 级联退役、Wave 0 无环校验、Sketch 超集校验与 Red Receipt 豁免矩阵
- [ ] `firewall.ts` 单元测试覆盖 4 条写前红线、结构化故障签名去重与 R1→R2→R3 下游阻塞效应

## 适用边界

本模块只做纯内存确定性计算，不保证底层文件系统或 Git 命令的原子执行；I/O 事务与进程崩溃恢复边界见 [engines/design.md](../engines/design.md)。
