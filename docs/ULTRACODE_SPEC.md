# 《`UltraCode` 全自动旗舰模式协议规范（v1.1）》

Type: standard
Status: current
Updated: 2026-11-28
Version: 1.1.0

> **所属体系**：`dsh-berrycode` 旗舰自治档位（**T3: UltraCode Mode**）  
> **入口命令**：`/berry ultracode <目标> [--budget <usd>] [--hours <n>]`（短别名 `/ultracode <目标>`，兼容别名 `/berry marathon <目标>`）  
> **设计前提**：不增加状态机状态数（沿用 5 态 14 边）、不增加 SQLite 表数（沿用 6+1 表）、不增加模型工具数（沿用 ≤ 3 锁存工具）、不突破 `≤ 4` Skill 上限（合并进 `berry-scope` 与 `berry-review`），直接深度绑定 DSH 原生 **`workflow` 工具** 与 **`ask_user_question`**，实现物理不可绕过的「先深度研究再一次性澄清 → 100% 极致全自动研发 → 每次评估进度强制走 Workflow」。

---

## 一、UltraCode 四大铁律

1. **先深研、再提问、只问一次（Deep Workflow First, Single-Shot Clarification）**  
   进入 `ultracode` 后，禁止向用户抛浅层追问，也禁止带着关键歧义盲目开工。必须先跑 **`Pre-Flight Discovery Workflow`** 吃透代码库与边界；凡代码库或行业惯例能唯一推导的，一律自主决策不打扰用户；仅把真正需要人类拍板的阻塞级分叉收敛为**唯一一次结构化提问**。若无阻塞歧义，**0 提问直接锁盘开工**。
2. **一经澄清锁定，全自动跑到极致 100%（Zero-Compromise 100% Closure）**  
   用户一次性答复（或跳过采用默认推荐）后，所有需求（`REQ`）、边界（`EDGE`）、非目标（`NG`）与澄清拍板（`CLAR`）原子写入 SQLite 并锁定哈希链 `chain_digest`。此后进入无人值守全自动研发——除非触发 4 条物理硬红线或 R3 熔断，绝不中途碎碎念打断人类。
3. **每次进度评估必须使用 `workflow` 模式（Mandatory Workflow Assessment）**  
   杜绝“执行者自评进度 = 球员兼裁判”的自我催眠。在 `ultracode` 模式下，每一次进度评估（周期检查、Slice 收口、修订影响评估、崩溃恢复后评估、人类主动 `/berry assess`、以及最终 100% 结项评估）**必须通过 DSH 原生 `workflow` 工具并发多视角只读评估**，产出的结构化结论必须可机器审计。
4. **宿主物理防绕过（Host-Verified Workflow Receipt）**  
   插件通过 `tools/post-execute` 被动监听原生 `workflow` 工具的真实调用与结构化返回，由宿主独占写入 `runs.last_assess_workflow_id`、`runs.last_assess_epoch` 与 `events(kind='assessment')`。任何试图跳过 `workflow` 评估直接口头汇报进度或强行结项的行为，均会被 `berry_step(close)` 与 `tools/pre-execute`（拦截 `update_goal(complete)`）**物理阻断**。

---

## 二、全生命周期四阶段协议

```text
[/berry ultracode "<开发目标>"]
        │
        ▼ (锁存 3 工具 + 启动 ctx.goals + 进入 SCOPING)
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 0: Pre-Flight Discovery Workflow (强制 DSH workflow 并发深研)      │
│   ├─ Agent A (Codebase & Arch Mapper): 测绘模块、契约、依赖、测试基线     │
│   ├─ Agent B (Spec & Edge Decomposer): 拆 REQ / EDGE / NG 与破坏面风险   │
│   └─ Agent C (Ambiguity Triager):      分离「可自主推导」vs「必须人类拍板」│
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
                  ┌─────────────────┴─────────────────┐
                  │ blockingQuestions.length === 0    │ blockingQuestions.length > 0
                  ▼                                   ▼
         [零打扰直通锁盘]               ┌───────────────────────────────────┐
                  │                    │ Stage 1: Single-Shot Clarification│
                  │                    │  · 优先原生 ask_user_question     │
                  │                    │    一次性卡片（每题附事实+推荐项）  │
                  │                    │  · 回答/跳过 → 写入 CLAR-* 锁定    │
                  └─────────┬──────────┴─────────────────┬─────────────────┘
                            └──────────────┬─────────────┘
                                           ▼ (ultracode_clarified = 1, plan_locked)
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 2: 100% 全自动极致研发闭环 (EXECUTING ⇄ VERIFYING)                 │
│   · Wave 0 共享契约前置 + Fresh Subagent Per Task (O(1) 主控)            │
│   · 4 条写前硬红线 + Post-Bash Git 真理对账 + 不可变裁判树 + V8 覆盖率    │
│   · 6-Rung 防屎山守卫 + Single-Writer 整合门 + 3 阶梯修复 + DAG 级联保护 │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ 触发任一评估检查点（Slice/周期/修订/恢复/终审）
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 3: Mandatory Progress Assessment Workflow (强制 DSH workflow 评估) │
│   ├─ Auditor 1 (需求与澄清 100% 逐项对账官): 核验每条 REQ/EDGE/CLAR 状态  │
│   ├─ Auditor 2 (证据与反屎山真伪核查官):     核验 Oracle/覆盖率/假测试/异味│
│   └─ Auditor 3 (架构健康与剩余前沿规划官):   核验架构熵增与下步决策路由    │
│   ──► 宿主 tools/post-execute 自动记账 (last_assess_workflow_id / epoch) │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ 未达 100% / 存在 PARTIAL|MISSING │ 全部 VERIFIED_100 &
                    │ 或 critical/important 缺口       │ verdict = READY_FOR_100PCT_CLOSEOUT
                    ▼                                 ▼
         [自动回写缺口为新任务/修复单]         [物理放行 outcome = 'completed']
         [继续 EXECUTING 直到极致 100%]        [输出 100% 证据闭环结项报告]
```

---

## 三、两个核心强制 Workflow 的精确规格

### 3.1 `ultracode-preflight-discovery`（前置深度调研 Workflow）

进入 `SCOPING` 且 `runs.ultracode_clarified === 0` 时自动触发，使用 DSH 原生 `workflow` 工具并发运行 3 路只读分析 + 1 路汇总裁决：

1. **并发 Phase 1（3 路只读调研）**：
   - `codebase-mapper`：扫描目标相关源码、导出契约、配置、测试框架与 `arch-manifest.yaml` / `.berrycode/specs/` / `.agents/plans/*/design.md` / `docs/`；**原生遵循 Curia MD「读前先解析头块状态」协议**——命中带 `Type:`/`Status: superseded` 的文档必须沿 `Superseded-by:` 追至现行终点再读取，绝不把过时规范当现行规则执行；输出受影响文件拓扑与可复用原语；
   - `requirement-decomposer`：将原始目标拆解为候选 `REQ-*`、`EDGE-*`（边界/失败/并发/安全路径）、`NG-*`（非目标禁区），标注依赖关系与破坏性变更风险；
   - `ambiguity-triager`：逐条排查不确定点，严格按「**代码库/规范已有答案 → 自主推导（不问）；存在真实业务分叉/不可逆权衡/外部权限边界 → 阻塞澄清项（问）**」过滤，避免废话提问。
2. **汇总 Phase 2（Single-Shot 澄清包编译）**：
   - 将阻塞项去重、合并（硬上限 **≤ 8 题**，每题必须提供推荐默认项 `*(Recommended)*` 与一句话权衡说明）。
   - 严格 JSON Schema 输出：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["codebaseSummary", "candidateRequirements", "autoResolvedDecisions", "blockingQuestions"],
  "properties": {
    "codebaseSummary": { "type": "string" },
    "candidateRequirements": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "kind", "statement", "source"],
        "properties": {
          "id": { "type": "string" },
          "kind": { "type": "string", "enum": ["REQ", "EDGE", "NG"] },
          "statement": { "type": "string" },
          "source": { "type": "string" }
        }
      }
    },
    "autoResolvedDecisions": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["topic", "decision", "evidence"],
        "properties": {
          "topic": { "type": "string" },
          "decision": { "type": "string" },
          "evidence": { "type": "string" }
        }
      }
    },
    "blockingQuestions": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "header", "question", "options", "multiSelect"],
        "properties": {
          "id": { "type": "string" },
          "header": { "type": "string" },
          "question": { "type": "string" },
          "multiSelect": { "type": "boolean" },
          "options": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["label", "description"],
              "properties": {
                "label": { "type": "string" },
                "description": { "type": "string" }
              }
            }
          }
        }
      }
    }
  }
}
```

3. **一次性澄清交付契约**：
   - 若 `blockingQuestions.length === 0`：自动将 `autoResolvedDecisions` 写入 `ledger_notes(kind='ruling_precedent')`，置 `ultracode_clarified = 1`，直接锁盘开工；
   - 若 `blockingQuestions.length > 0`：优先调用 DSH/HAPI 原生 `ask_user_question` 一次性批量呈递选项卡片（无卡片能力时降级为单次编号选项文本）；用户回答或跳过后，每一条答复（或默认推荐项）原子落库为 `requirements(kind='CLAR', status='active')`，刷新 `chain_digest` 并置 `ultracode_clarified = 1`。**此后再无第二轮需求澄清。**

---

### 3.2 `ultracode-progress-assessment`（强制进度评估 Workflow）

#### 强制触发时机（6 类评估检查点）

| 触发编号 | 检查点名称 | 触发条件 | 缺失回执时的宿主行为 |
| --- | --- | --- | --- |
| **A1** | `slice_closeout_assess` | 当前 Slice 全部原子任务完成，准备收口进入下一 Slice 前 | 阻塞 Slice 标记 `done` 与下一 Sketch 细化 |
| **A2** | `periodic_assess` | 连续完成 `N` 个原子任务（默认 `N = 4`，由 `runs.units_done_since_assess` 持久化计数，评估通过后清零）未执行过评估 | 下一次 `berry_step` 提醒并强制要求先跑评估 Workflow |
| **A3** | `amendment_impact_assess` | `/berry amend` 执行 `reconcileAmendment` 后 | 阻塞恢复 `EXECUTING`，先核验修订波及面与剩余计划 |
| **A4** | `recovery_assess` | 进程崩溃重启或 `PAUSED → resume` 后 | 确认 Git 现场与 SQLite 账本一致性后再派发新单元 |
| **A5** | `manual_assess` | 人类主动执行 `/berry assess`（`/berry status` 恒为 0 LLM Token 瞬查，不带评估副作用） | 立即派发评估 Workflow 并返回结构化进度大盘 |
| **A6** | `final_100pct_assess` | 准备宣称 100% 完工关闭 Run（`outcome = 'completed'`）前 | **硬门禁阻断**：无最新 `workflow` 评估回执且结论全绿，物理禁止关单 |

#### 三视角独立只读并发结构

每次进度评估强制通过 DSH 原生 `workflow` 工具并发运行 3 个**完全只读、与实现者上下文隔离**的审计 Agent，再汇总得出不可抵赖的定量进度 verdict：

1. **Auditor 1 — `requirement-100pct-auditor`（需求与澄清 100% 逐项对账官）**：
   - 输入：原始目标 + SQLite 全量 `REQ / EDGE / NG / CLAR` + 当前 `git diff --stat` 与关键改动文件列表；
   - 职责：逐条核对真实代码实现（而非听信任务摘要），给每条需求打标 `VERIFIED_100 | PARTIAL | MISSING | DRIFTED`，给出精确 `file:line` 证据与缺口说明。
2. **Auditor 2 — `evidence-antislop-auditor`（证据与反屎山真伪核查官）**：
   - 输入：SQLite `oracles` 表（状态、`proven_epoch`、`v8_diff_coverage`、`red_receipt_sha`）+ Diff Guard & 原生静态分析报告 + 测试文件变更；
   - 职责：核查是否存在过时证据（`stale_by_ripple`）、**0 用例空集假绿**、假测试/空断言/过度 Mock、吞错/后门/安全红线退化、未清理的退役死代码，以及只读进度/模块设计投影中的**反黑洞双戳一致性**（禁向已盖戳节塞入裸 `- [ ]`）。
3. **Auditor 3 — `architecture-frontier-auditor`（架构健康与前沿规划官）**：
   - 输入：模块依赖变更、`arch-manifest.yaml`（若有）、`work_units` 剩余图、失败/重试记录与预算消耗；
   - 职责：评估架构熵增趋势与可维护性、识别隐藏耦合风险、给出精确的下一阶段路由决策与补救任务清单。

#### 强制评估返回 Schema

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": [
    "checkpoint",
    "evaluatedTreeEpoch",
    "completionPct",
    "verdict",
    "requirementAudit",
    "evidenceAudit",
    "architectureHealth",
    "remediationTasks"
  ],
  "properties": {
    "checkpoint": {
      "type": "string",
      "enum": ["slice_closeout", "periodic", "amendment", "recovery", "manual", "final_100pct"]
    },
    "evaluatedTreeEpoch": { "type": "number" },
    "completionPct": { "type": "number" },
    "verdict": {
      "type": "string",
      "enum": ["CONTINUE", "REFINE_NEXT_SLICE", "REMEDIATION_REQUIRED", "READY_FOR_100PCT_CLOSEOUT", "PAUSE_FOR_HUMAN"]
    },
    "requirementAudit": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["reqId", "status", "evidenceRef", "gap"],
        "properties": {
          "reqId": { "type": "string" },
          "status": { "type": "string", "enum": ["VERIFIED_100", "PARTIAL", "MISSING", "DRIFTED"] },
          "evidenceRef": { "type": "string" },
          "gap": { "type": "string" }
        }
      }
    },
    "evidenceAudit": {
      "type": "object",
      "additionalProperties": false,
      "required": ["allOraclesProvenAndFresh", "antiSlopClean", "blockingFindings"],
      "properties": {
        "allOraclesProvenAndFresh": { "type": "boolean" },
        "antiSlopClean": { "type": "boolean" },
        "blockingFindings": { "type": "array", "items": { "type": "string" } }
      }
    },
    "architectureHealth": {
      "type": "object",
      "additionalProperties": false,
      "required": ["status", "entropyRisks", "specSyncNeeded"],
      "properties": {
        "status": { "type": "string", "enum": ["CLEAN", "WATCH", "DEGRADED"] },
        "entropyRisks": { "type": "array", "items": { "type": "string" } },
        "specSyncNeeded": { "type": "array", "items": { "type": "string" } }
      }
    },
    "remediationTasks": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "reason", "reqIds", "priority"],
        "properties": {
          "title": { "type": "string" },
          "reason": { "type": "string" },
          "reqIds": { "type": "array", "items": { "type": "string" } },
          "priority": { "type": "string", "enum": ["P0", "P1"] }
        }
      }
    }
  }
}
```

---

## 四、宿主物理防绕过机制与 DSH 能力降级

### 4.1 不可伪造的 Workflow 评估回执账本

为了彻底杜绝模型在长跑中偷懒用一段文字假装“我已经评估完进度了”，宿主在 Layer 2 (`packages/dsh-host/src/bridges/workflow-assess-gate.ts`) 执行**确定性被动记账**：

1. **被动捕获（支持前台与后台 `workflow`）**：在 `tools/post-execute` 监听 `toolName === 'workflow'` 的同步返回；若以 `run_in_background: true` 启动，记录 `job_id → workflow_meta` 映射并在 `toolName === 'job_output'` 返回终态结果时提取同一返回体完成记账：
   - 校验 `meta.name` 匹配 `ultracode-preflight-discovery` 或 `ultracode-progress-assessment`；
   - 校验执行成功且返回体通过对应 Zod Schema 校验；
   - 若为 `ultracode-progress-assessment`，宿主在 `BEGIN IMMEDIATE` 事务中原子写入：
     - `runs.last_assess_workflow_id = <executionId>`
     - `runs.last_assess_epoch = runs.workspace_tree_epoch`（当前真实工作树代次）
     - `runs.last_assess_verdict = result.verdict`
     - `runs.units_done_since_assess = 0`（周期计数清零）
     - `events(kind = 'assessment', payload_json = result)`
2. **最终 100% 关单物理充要条件（UltraCode 模式专属加强）**：
   在原有五大不变量基础上，额外叠加 **3 条物理硬条件**：
   - `runs.ultracode_clarified === 1`；
   - `runs.last_assess_epoch >= runs.workspace_tree_epoch`（评估后未再发生任何未经复评的代码改动）；
   - `runs.last_assess_verdict === 'READY_FOR_100PCT_CLOSEOUT'` 且所有 `requirementAudit[*].status === 'VERIFIED_100'`、`evidenceAudit.allOraclesProvenAndFresh === true`、`evidenceAudit.antiSlopClean === true`、`architectureHealth.status !== 'DEGRADED'`、`remediationTasks.length === 0`。
   - **任一不满足**：`berry_step(action='close')` 返回 `isError` + 精确欠账清单；`tools/pre-execute` 对 `update_goal(action='complete')` 返回 `{ kind: 'deny', code: 'ULTRACODE_ASSESSMENT_REQUIRED' }`。
3. **自动返工闭环与防死循环熔断**：
   - 当进度评估返回 `REMEDIATION_REQUIRED` 且 `remediationTasks.length > 0` 时，宿主递增 `runs.remediation_rounds` 并将 `remediationTasks` 注入 `work_units` 队列，状态机继续留在 `EXECUTING`；
   - **跨轮防死循环熔断**：若 `runs.remediation_rounds >= maxRemediationRounds`（默认 `3`），或连续两轮评估产出完全相同的未闭合 `(reqId, gap)` 结构化签名，立即终止自动返工并经边 #10 切入 `PAUSED`（`verdict = PAUSE_FOR_HUMAN`），交由人类裁决；若评估通过（`CONTINUE`/`REFINE_NEXT_SLICE`），`remediation_rounds` 归零。
4. **检测器自检覆盖（`berrycode selftest`）**：
   - `workflow-assess-gate` 纳入 `berrycode selftest` 合成坏样例矩阵：构造「存在代码变更但 `last_assess_epoch < workspace_tree_epoch`」「跳过 `workflow` 直接调用 `berry_step(close)` / `update_goal(complete)`」「评估结果含 `PARTIAL` 项」三类反例，验证必须 100% 物理拦截，防止防绕过门禁在重构中静默变哑。

### 4.2 DSH 能力探测与优雅降级

通过 `DshHostCapabilities` 探测当前 DSH Profile 是否可用原生 `workflow` 与 `ask_user_question`：

| 依赖能力 | 标准 DSH 路径（默认） | 精简/旧版 Profile 优雅降级 |
| --- | --- | --- |
| **原生 `workflow` 工具** | 强制校验 `toolName === 'workflow'` 的真实回执 | 若当前 Profile 未加载 `dsh-tool-workflow`，记录显式降级标识并自动改由宿主并发拉起 3 个只读隔离 `ctx.subagents.startActivation` 签发等效评估回执（**绝不退化为主控自评**） |
| **原生 `ask_user_question`** | 将 `blockingQuestions` 一次性转为交互式选项卡片 | 缺失时由宿主渲染单次结构化编号选择题文本，等待用户单次回复后锁盘 |
| **原生 `ctx.goals`** | 唯一由 `ctx.goals` 驱动跨轮全自动推进直到 100% 闭环 | 缺失时启用内置轻量 `agent.followup` 续跑器 |

---

## 五、对主架构预算的影响核算

- **状态机**：保持 **5 态 14 边**（`SCOPING` 内含 Stage 0/1，`VERIFYING` 内含 Stage 3，由边 #3 与边 #9 覆盖预研暂停与 Slice 评估后直接细化）；
- **SQLite 表**：保持 **6 + 1 表**（全部列定义唯一归属 [ARCHITECTURE.md](./ARCHITECTURE.md) §5.1，本文不双写 DDL）；
- **模型工具与技能**：保持 **≤ 3 个单向锁存工具**（复用 DSH 原生 `workflow` 与 `ask_user_question`）与 **≤ 4 个按需 Skill**（UltraCode 预研/澄清协议并入 `berry-scope`，3 路进度评估协议并入 `berry-review`）；
- **新增代码体量**：~400 LOC（`workflow-assess-gate.ts` + 两个 Workflow 模板与 Schema 校验器），计入 M2 预算（2,400 LOC），总核心生产代码仍严格 **≤ 7,500 LOC**。
