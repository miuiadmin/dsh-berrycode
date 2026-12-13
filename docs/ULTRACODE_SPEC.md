# 《`UltraCode` 全自动旗舰模式协议规范（v3.1）》

Type: standard
Status: current
Updated: 2026-12-11
Version: 3.1.0

> **所属体系**：`dsh-berrycode` 旗舰自治档位（**T3: UltraCode Mode**）  
> **权威归属**：本文是 UltraCode 协议、强制 Workflow 结构与四重物理证明的唯一权威标准（v2.0 新增：只读审计子代理一次性 `tools.restrict()` 物理裁剪、paired `{ provider, model }` 跨模型异构审计且强剥 `reasoningEffort`、P1 `parent` 隔离、P2 按人头校验与 `preflight-synthesizer` 豁免、P4 `VERIFIED_100` 非关键字字面量 `evidenceSymbol` 校验及 `BASE..HEAD` 精简 diffstat）；宿主代码实现与工具契约见 `dsh-host/design.md`，总体架构与数据库 DDL 见 [ARCHITECTURE.md](./ARCHITECTURE.md)。  
> **修订状态**：`v3.1.0` 为 **破坏性命令改名**（随插件 **v3.0.0** MAJOR 发布）：原 `maxcode`（不带放大）更名为 `ultracode`，原 `ultracode`（带上下文放大）更名为 `superctx`；`/berry marathon` 指向不带放大的 T3。持久化的 Run 模式标识符由迁移 `maxcode→ultracode`、`ultracode→superctx` 一次性重写，旧库打开时自动升级。`v3.0.1` 只做事实性对齐，无契约变化，故升 PATCH：§3.2 强制评估返回 Schema 与宿主 `reqSchema` / `evSchema` 对齐（`checkpoint` / `evaluatedTreeEpoch` 改为脚本回填的说明性字段、`requirementAudit` 逐条加 `evidenceSymbol`）；§五 预算归属把 `≤ 7,500 LOC` 标注为 v1.x 物理行数口径（v2.0.0 起由 §8.1 四维代码健康门禁取代）。
> **入口命令**：`/berry superctx <目标> [--budget <usd>] [--hours <n>]`（短别名 `/superctx <目标>`，兼容别名 `/berry superctx <目标>`）。
> **不带上下文放大的 T3**：`/berry ultracode <目标>` / `/ultracode <目标>` / `/berry marathon <目标>`；两者同为 T3 档位，差别只在是否走已验证的放大路由（v3.1.0 起 `maxcode` 更名为 `ultracode`、原 `ultracode` 更名为 `superctx`）。

---

## 一、UltraCode 四大铁律

1. **先深研，再按依赖有界澄清（Host-Owned Discovery & Bounded Clarification）**\
   `berry_plan(action='preflight')` 由宿主运行只读 `ultracode-preflight-discovery`，调用者不传问题。代码库或现行规范可推导的项自行解决；独立的阻塞决定合并在同一轮，只有已核验的答案解锁了新分歧才追问。默认 0 或 1 轮，每个目标修订最多 3 轮、合计发布 8 项。
2. **一经澄清锁定，全自动跑到极致 100%（Zero-Compromise 100% Closure）**  
   只有宿主核验的明确答复才能生成 `CLAR`；跳过、推荐项和无原生提问工具均不构成授权。当前目标修订的澄清关闭后才能锁盘。需求与验收绑定存于仓外 SQLite，澄清回执写入 `events.event_hash` 链。此后进入无人值守全自动研发——除非触发 R1–R4 硬红线、R3 熔断或跨轮返工熔断，绝不中途碎碎念打断人类。
3. **关键评估强制由宿主直调 `workflowEngine`（Host-Authoritative Workflow Assessment）**  
   彻底消除「执行者自评 = 球员兼裁判」与「模型传 3 行空壳/傀儡脚本绕过校验」两类顽疾。UltraCode 强制进度评估统一由 `berry_step(action='assess')` 在宿主工具体内**直接调用原生 `workflowEngine.start({ script: HOST_TEMPLATE, meta, args: sqliteTruth, parent: exec.agent })` 并同步 `await run.result`**——模型绝无机会传入自定义脚本，模型自行调用通用 `workflow` 工具永不计入 UltraCode 关单回执。
4. **检查点分层 + 四重物理证明（Tiered Checkpoints & Anti-Shell Attestation）**  
   兼顾 100% 精准与零流程税：合并原独立 Cross-Exam 与进度评估为单一原语；**A1（Slice 收口）/ A5（`/berry assess`）/ A6（100% 终审）** 强制运行同步前台 LLM Workflow（Layer 1 确定性证据预检 + 2 路正交只读 LLM）；**A2（周期）/ A3（修订）/ A4（崩溃恢复）** 默认运行 `<50ms` 0-Token 确定性 SQLite+Git 门（仅异常或连续 ≥ 12 单元未评时自动升档 LLM），将长跑评估 Token 税降低 ≥ 60% 并严守 `MTTR < 10s`。

---

## 二、全生命周期四阶段协议

```text
[/berry superctx "<开发目标>"]
        │
        ▼ (锁存 3 工具 + 进入 SCOPING)
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 0: Pre-Flight Discovery Workflow (宿主直调 workflowEngine.start)   │
│   ├─ Agent A (Codebase & Arch Mapper): 测绘模块、契约、测试基线与现行规范  │
│   ├─ Agent B (Spec & Edge Decomposer): 拆 REQ / EDGE / NG 与破坏面风险   │
│   └─ Agent C (Ambiguity Triager):      分离「可自主推导」vs「必须人类拍板」│
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 1: Bounded Clarification (SCOPING)                                │
│   · 无阻塞 → 不提问 → record_clarification 关闭                         │
│   · 有阻塞 → 原生卡或文本 → 核验回复 → 按依赖继续或关闭                   │
│   · 未答或超额 → 留在 SCOPING，不锁盘                                    │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼ (澄清关闭 → 锁盘成功 → 启动 T3 续跑驱动)
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 2: 100% 全自动极致研发闭环 (EXECUTING ⇄ VERIFYING)                 │
│   · Wave 0 共享契约前置 + Fresh Subagent (预热包 ≤2.2KB + 复用目录 ≤1.2KB)│
│   · R1-R4 写前红线 + 全非只读工具 O(dirty) 对账 + 加固 Git 控制面        │
│   · 5-Rung 证伪 (传递测试闭包 + 机器报告 0 用例必红 + V8/LCOV + 3 桶 Flaky)│
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ 触发评估检查点 (A1/A5/A6 走 LLM; A2/A3/A4 先走 0-Token 门)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 3: Host-Authoritative Assessment (berry_step(assess) 同步直调)     │
│   ├─ Layer 1 确定性预检: 打包 SQLite REQ/Oracle 真相 + Diff Guard 摘要   │
│   ├─ Auditor 1 (需求与澄清 100% 逐项代码对账官): 核验每条 REQ/EDGE/CLAR   │
│   └─ Auditor 2 (证据真伪/反屎山/架构健康与对抗质询官): 合并 Cross-Exam   │
│   ──► 宿主校验 AttestationEnvelope (四重物理证明) 并原子落库回执          │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ 未达 100% / 存在 PARTIAL|MISSING │ 全部 VERIFIED_100 &
                    │ 或 critical/important 缺口       │ verdict = READY_FOR_100PCT_CLOSEOUT
                    ▼                                 ▼
         [自动注入补救任务并计 remediation_rounds]     [物理放行 outcome = 'completed']
         [达上限或重复指纹 → PAUSED 交人类裁决]       [导出仓外黑匣子战报]
```

> **崩溃恢复与锁清理契约**：陈旧锁按三分契约清理——带 pid 且属主已死立即清，无主锁仅 mtime 年龄 ≥ 60s 才清，活 PID 与未过龄无主锁保留且绝不探 PID 0；崩溃快照 ref 形状固定为 `refs/berrycode/crash/<run>/<ms>`，同毫秒碰撞退避为 `<ms>-<pid>`。
> R1 的宿主侧执行细则（shell 词法展开后再匹配、argv 提取失败失败关闭、只读工具不得命名 R1 祖先目录、审计载荷按不可信围栏注入）以 [ARCHITECTURE.md](./ARCHITECTURE.md) §4.2 为唯一权威，本节不重复。

---

## 三、两个宿主权威 Workflow 的精确规格

### 3.1 `ultracode-preflight-discovery`（前置深度调研模板）

当前目标修订尚无预研回执时，`berry_plan(action='preflight')` 在宿主侧直接调用 `workflowEngine.start()`，运行 3 路只读分析和 1 路汇总（全部子代理受只读工具约束）：

1. **并发 Phase 1（3 路只读调研）**：
   - `codebase-mapper`：扫描目标相关源码、导出契约、测试框架、现有公共原语与现行文档（遵循 Curia 读前解析头块与 `Superseded-by:` 取代链规则，见 `.agents/README.md`）；
   - `requirement-decomposer`：将原始目标拆解为候选 `REQ-*`、`EDGE-*`、`NG-*`，标注依赖关系与破坏性变更风险；
   - `ambiguity-triager`：严格按「代码库/规范已有答案 → 自主推导（不问）；真实业务分叉/不可逆权衡/外部权限边界 → 阻塞澄清项（问）」过滤。
2. **汇总 Phase 2（澄清依赖图）**：
   - 去重但不截断；每个选项说明后果，每题以 `recommendedOptionId` 指定建议。可选 `dependsOn` 只在前置题选择指定选项时生效；宿主校验依赖无环，并排除不相容分支。
   - 下列为宿主预研的结构化输出，不是调用者的 `preflight` 参数或原生卡请求。每题单选（`multi_select: false`）：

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
        "required": ["id", "header", "question", "options", "multi_select", "recommendedOptionId"],
        "properties": {
          "id": { "type": "string" },
          "header": { "type": "string" },
          "question": { "type": "string" },
          "multi_select": { "type": "boolean", "enum": [false] },
          "recommendedOptionId": { "type": "string" },
          "dependsOn": {
            "type": "object",
            "additionalProperties": false,
            "required": ["questionId", "optionId"],
            "properties": {
              "questionId": { "type": "string" },
              "optionId": { "type": "string" }
            }
          },
          "options": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["id", "label", "description"],
              "properties": {
                "id": { "type": "string" },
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

3. **宿主回执与锁盘**：
   - 无阻塞问题时，预研可把 `autoResolvedDecisions` 写入 `ledger_notes(kind='ruling_precedent')`；仍须调用不带 `items` 的 `berry_plan(action='record_clarification')` 关闭澄清。收到已核验的答复后也用同一调用，由宿主发布下一轮或关闭。
   - 无可信答复时保持待答；到达 3 轮或 8 个已发布问题的上限、且仍有待发阻塞项时，不截断、不锁盘。见[分层澄清与锁盘](./ARCHITECTURE.md#54-分层澄清与锁盘)的状态、渠道和回执契约。

---

### 3.2 `ultracode-progress-assessment`（分层强制进度评估模板）

#### 六类检查点分层触发策略

| 编号 | 检查点 | 触发条件 | 默认执行模式 | 异常升档 / 宿主门禁行为 |
| --- | --- | --- | --- | --- |
| **A1** | `slice_closeout` | 当前 Slice 全部原子任务绿灯完成，准备收口或细化下一 Slice | **强制同步前台 LLM Workflow**（含对抗质询） | 阻塞 Slice 标 `done` 与下一 Sketch 细化 |
| **A2** | `periodic` | `runs.units_done_since_assess >= N`（默认 `4`） | **`<50ms` 0-Token 确定性 SQLite+Git 门** | 若存在 `stale_by_ripple` / 异常重试 / 连续 ≥ 12 单元未跑 LLM，自动升档同步 LLM Workflow |
| **A3** | `amendment` | 人类 `/berry amend` 执行 `reconcileAmendment` 后 | **`<50ms` 0-Token 确定性波及面门** | 若波及 ≥ 2 个 Slice 或核心公开契约，升档同步 LLM Workflow |
| **A4** | `recovery` | 进程崩溃重启或 `PAUSED → resume` 后 | **`<50ms` 0-Token 确定性对账门**（保 `MTTR < 10s`） | 若检测工作树漂移或恢复冲突，升档同步 LLM Workflow。`PAUSED(CONTROL_PLANE_TAMPERED)` 例外：`/berry resume` 一律拒绝（会话内仅放行 `/berry status\|abort`），只能离线 `berrycode status` / `berrycode rollback [runId] [--reanchor]` 处置后由人类恢复，见 [ARCHITECTURE.md](./ARCHITECTURE.md) §4.2 |
| **A5** | `manual` | 人类显式执行 `/berry assess`（`/berry status` 恒为 0-Token 瞬查） | **强制同步前台 LLM Workflow** | 返回定量进度大盘并落库回执 |
| **A6** | `final_100pct` | 准备宣称 100% 完工关闭 Run（`outcome = 'completed'`）前 | **强制同步前台 LLM Workflow** | **硬门禁阻断**：无最新四重物理证明回执且全绿，物理禁止关单 |

#### 合并后的双路正交只读并发结构（取代独立 Cross-Exam）

宿主先在 Layer 1 生成不可篡改的**确定性证据预检包**（SQLite 全量 `REQ/EDGE/NG/CLAR`、全部 `oracles` 状态/覆盖率、Diff Guard 结果、Living Reuse Catalog 与 `prior_rulings[]`），随后经 `workflowEngine.start()` 并发运行 **2 路完全只读、与实现者上下文隔离的正交审计 Agent**（多模型家族环境强制正交选型，单家族降级同家族隔离上下文）：

1. **Auditor 1 — `requirement-100pct-auditor`（需求与澄清 100% 逐项代码对账官）**：对照真实源码与测试，逐条给 `REQ/EDGE/CLAR` 打标 `VERIFIED_100 | PARTIAL | MISSING | DRIFTED`（严禁加百分号写成 `VERIFIED_100%`），并附真实磁盘 `file:line` 证据与精确缺口。
2. **Auditor 2 — `evidence-architecture-examiner`（证据真伪、反屎山与架构对抗质询官）**：合并原 Cross-Exam 与架构/证据审计——核查 0 用例空集、假测试/弱断言、补丁异味、安全红线退化、跨 Slice 重复造轮子（对照 Living Reuse Catalog）、`plan_mandated_defects` 与架构熵增；修复轮严格实行 **Scope Freeze**（仅核验既有阻断项闭合与无新回归，禁追加风格偏好）。

所有审计/预研提示词把不可信或 Agent 自撰载荷（`requirements` / `units` / `oracles.argv` / 目标文本）以**每次调用新生成的唯一 nonce（unique nonce）** 围栏并附显式「不可信数据」前言（untrusted-data preamble）注入，剥除控制字符；高危 RCE/MCP、持久化 PTY 与 shell 家族工具按**能力形状（capability-shaped，名称模式）**（如 `mcp__*` 中的 `js|eval|exec|shell|run_code|repl`，以及 `pty`/`terminal`/`tty` 与 `bash`/`sh`/`zsh`/`pwsh` 等名称模式）分类，不以精确名称白名单/黑名单作为唯一依据。上述实现边界唯一归属 `dsh-host/design.md` §4。([ARCHITECTURE.md](./ARCHITECTURE.md) §4.2 为上位不变量)

#### 强制评估返回 Schema

以下 JSON 是编排脚本侧对两个审计子代理返回体的整体描述，**以 [`packages/dsh-host/src/bridges/workflow-templates.ts`](../packages/dsh-host/src/bridges/workflow-templates.ts) 的 `reqSchema` / `evSchema` 为准**：`reqSchema`（`requirement-100pct-auditor`）要求 `completionPct`、`verdict`、`requirementAudit`，逐条审计项的 `required` 含 `evidenceSymbol`；`evSchema`（`evidence-architecture-examiner`）要求 `evidenceAudit`、`architectureHealth`、`planMandatedDefects`、`remediationTasks`。`checkpoint` 与 `evaluatedTreeEpoch` **不在**子代理 schema 内，是脚本回填的说明性字段（取编排入参 `args.checkpoint` / `args.workspaceTreeEpoch`），不受 `required` 约束。

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": [
    "completionPct",
    "verdict",
    "requirementAudit",
    "evidenceAudit",
    "architectureHealth",
    "planMandatedDefects",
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
        "required": ["reqId", "status", "evidenceRef", "evidenceSymbol", "gap"],
        "properties": {
          "reqId": { "type": "string" },
          "status": { "type": "string", "enum": ["VERIFIED_100", "PARTIAL", "MISSING", "DRIFTED"] },
          "evidenceRef": { "type": "string" },
          "evidenceSymbol": { "type": "string" },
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
      "required": ["status", "entropyRisks", "duplicatePrimitives"],
      "properties": {
        "status": { "type": "string", "enum": ["CLEAN", "WATCH", "DEGRADED"] },
        "entropyRisks": { "type": "array", "items": { "type": "string" } },
        "duplicatePrimitives": { "type": "array", "items": { "type": "string" } }
      }
    },
    "planMandatedDefects": { "type": "array", "items": { "type": "string" } },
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

## 四、Anti-Shell-Workflow 四重物理证明与熔断闭环

### 4.1 宿主四重物理证明（`AttestationEnvelope`）

`packages/dsh-host/src/bridges/workflow-assess-gate.ts` 对宿主直调 `workflowEngine.start()` 的返回体执行四道不可绕过的确定性核验，任一失配立即拒收并返回 `SHELL_WORKFLOW_REJECTED`：

1. **P1 真实只读子代理数证明**：宿主核验 `run.agentsStarted >= 2`（预研阶段 `>= 3`），且所有子代理全程受宿主自动继承的只读 `tools.guard` 约束、零写盘违规。
2. **P2 真实只读取证工具证明**：宿主从 `session/event` 轨迹核验各审计子代理真实调用过只读文件/检索工具（`read`/`grep`/`glob` 等）读取代码库，拒绝纯靠记忆口嗨的空壳返回。
3. **P3 SQLite 真相交叉覆写合成 `verdict`**：由 `@berrycode/core#verifyAssessmentTruth` 独立校验——`requirementAudit` 必须 100% 覆盖 SQLite 全部活跃 `REQ/EDGE/CLAR`（杜绝空数组真空通过）；凡 SQLite 中存在未 `proven` / 过期 `dirty_epoch > proven_epoch` Oracle，或任一条需求非 `VERIFIED_100`，或存在 `planMandatedDefects`/`remediationTasks`，**宿主无条件覆写 `verdict` 为 `REMEDIATION_REQUIRED`**，绝不盲信 LLM 输出的 `READY_FOR_100PCT_CLOSEOUT`。
4. **P4 磁盘 `file:line` 真实存在性核验**：宿主同步检查每条 `VERIFIED_100` 声明的 `evidenceRef`（`path:line`）对应文件在磁盘真实存在且行号在有效范围内，封杀幻觉路径（如 `src/ghost.ts:999`）。

### 4.2 最终 100% 关单硬条件、防死循环熔断与验收留痕

- **100% 关单硬条件**：`runs.ultracode_clarified === 1`、`runs.last_assess_epoch >= runs.workspace_tree_epoch`、`runs.last_assess_verdict === 'READY_FOR_100PCT_CLOSEOUT'`，且经四重物理证明全绿；否则 `berry_step(close)` 返回 `ULTRACODE_ASSESSMENT_REQUIRED`、`tools/pre-execute` 对 `update_goal(complete)` 返回 `deny`。
- **A2 周期计数与跨轮返工防死循环**：
  - 每次原子任务绿灯合入递增 `runs.units_done_since_assess`（评估通过后清零）；
  - 评估返回 `REMEDIATION_REQUIRED` 时计算规范化指纹 `gapSignature = sha256(sorted(reqId + ':' + status + ':' + normalizedGap))` 并递增 `runs.remediation_rounds`；若 `remediation_rounds >= maxRemediationRounds`（默认 `3`）或与上轮 `gapSignature` 完全相同，立即经 FSM 边 #10 切入 `PAUSED`（`PAUSE_FOR_HUMAN`）交由人类裁决；评估通过时 `remediation_rounds` 清零。
- **项目验收双戳惯例**：凡落盘模块 `design.md` 的验收记录，可选沿用项目验收双戳格式（`> Verified: yyyy-mm-dd · <commit> · N/N · tests M` 与 `> Quality reviewed: workflow:<runId> <摘要>`；Curia 2.7 默认检查器已移除节级双戳门禁，现行文档规范见 `.agents/README.md`）；仓外战报导出见 `engines/design.md`。

### 4.3 DSH 能力探测与优雅降级

- **Preset 作用域动态探测**：按当前会话 `agent` 依序探测 `agent?.ctx?.get('workflowEngine') ?? ctx.get('agentPresets')?.serviceFor(agent, 'workflowEngine') ?? ctx.get('workflowEngine')`（不依赖顶层无参缓存）；若精简 Profile 无 `workflowEngine`，自动降级为宿主并发拉起等价数量的只读隔离 `ctx.subagents.startActivation` 并执行同一四重物理证明，绝不退化为主控自评。
- **原生 `ask_user_question`**：有该能力时原样使用宿主返回的请求；无卡时显示结构化问题并结束本轮，不轮询或阻塞等待。见[渠道与回执契约](./ARCHITECTURE.md#54-分层澄清与锁盘)。
- **T3 续跑**：首次锁盘成功后才启动 `ctx.goals`；服务缺失时用 `agent.followup`。斜杠入口可触发一次规划回合，但等待澄清不消耗自动续跑轮次。

---

## 五、预算归属

UltraCode 全部宿主代码（`workflow-assess-gate.ts` + `workflow-templates.ts`）与结构预算（5 态 14 边 FSM、6+1 张 SQLite 表、≤ 3 锁存工具、≤ 4 按需 Skill；`≤ 7,500 LOC` 是 v1.x 物理行数红线，v2.0.0 起由 [code-health-budget.ts](../evals/helpers/code-health-budget.ts) 四维代码健康门禁取代，见 [ARCHITECTURE.md](./ARCHITECTURE.md) §8.1）统一归属 [ARCHITECTURE.md](./ARCHITECTURE.md) §5 与 §8，本文不再重复计账。
