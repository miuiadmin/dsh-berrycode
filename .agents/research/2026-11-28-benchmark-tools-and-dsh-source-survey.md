# 七大标杆工具与 DSH 0.2.2-rc.5 源码级深度研究档案

Type: survey
Status: current
Updated: 2026-11-28

> 本档案记录 `dsh-berrycode` 架构立项阶段对 7 个开源标杆仓库（本地浅克隆源码审计）以及本机 **DeepSeek Harness (DSH) 0.2.2-rc.5** 插件运行时的核心源码级发现、横向对比与 7 大反直觉实证教训，作为 [`ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) 与 [`ULTRACODE_SPEC.md`](../../docs/ULTRACODE_SPEC.md) 所有取舍决策的一手证据库。

---

## 一、七大标杆工具源码级深度剖析

### 1. [Aegis](https://github.com/GanyuanRan/Aegis)（`GanyuanRan/Aegis` v2.16.0 — 架构基线与反熵治理层）

- **定位与核心边界（`docs/adr/ADR-0001-aegis-method-pack-is-not-runtime-core.md`）**：明确自定位为 `Aegis Method Pack (runtime-ready)`（587 文件 / 23 Skills），严格区分 Advisory 方法层与 Runtime Core（不拥有最终 `GateDecision` 或完成权威）。在 frozen held-out Codex A/B 评测中契约通过率由 **61.67% → 93.33%（+31.67 pp）**，不安全输出由 **13.33% → 0%**。
- **核心机制源码要点**：
  - **双基线与缺陷/漂移二分（`docs/current/AEGIS_PROCESS_BASELINE.md:206-263`、`scripts/aegis_workspace_helper/layout.py:34-88`）**：区分需求基线与架构边界基线；`Design Defect` 必须先改基线再改实现，`Implementation Drift` 必须回归基线，禁止修改基线来合法化代码漂移。
  - **7 层上钻 + Patch-Shape Gate（`skills/systematic-debugging/SKILL.md:10-15, 94-138`）**：检测关键词特判、局部 `try/catch`、盲目 fallback/compat、重复解析原始文本等 6 类补丁异味，局部绿灯不可抹消补丁形态审计。
  - **双轨退役与三阶段复杂度治理（`docs/current/AEGIS_DUAL_TRACK_GOVERNANCE.md`、`skills/using-aegis/references/complexity-governance.md`）**：`Repair Track + Retirement Track` 配对治理防止 Ghost Code 堆积；源码 800/1200 行压力信号与 `Complexity Closure` 阻塞完成。
  - **DSH 官方薄适配教训（`extensions/dsh/index.js`、`extensions/dsh/bootstrap.js:83-93`、`tests/deepseek-harness/test-runtime-context.mjs`）**：通过 `applyFilesystemProvider` 零拷贝挂技能，用 `ctx.systemPrompt.context({ name, order, interpolate: false, text })` 注入热路径并用 `agent.session?.header?.origin === "subagent"` 隔离子代理；**实证 Issue #102**：严禁通过 `agent.inject` 注入规则（会把已结束回合重新拉起造成幽灵步）。
  - **Codex Stop Reconciliation 实验（`extensions/codex-reconciliation/hook.py`）**：回合前快照绑定 + Stop 钩子独立核对 + 有界修复预算（最多 2 次修复、3 次评审，超限诚实降级 `needs-verification`）。
- **核心局限**：纯 Advisory 软约束在长上下文下易被模型跳过；23 个 Skills 与大量专有名词（`TLREF`/`DIVE`/`Gate 0-6`）认知负荷偏高；命令参数冗长（`new-work` 20+ 参数）。

### 2. [Superpowers](https://github.com/obra/superpowers)（`obra/superpowers` v7.0.2 — 工程流程与反合理化执行层）

- **定位**：15 个高纪律可组合 Skills + 确定性脚手架脚本（`sdd-workspace`、`task-brief`、`review-package`），追求连续数小时自主交付。
- **核心机制源码要点**：
  - **三大铁律与反合理化心理学（`skills/writing-skills/references/persuasion-principles.md`、`bulletproofing.md`）**：`NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST`、`NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST`、`NO COMPLETION CLAIMS WITHOUT FRESH VERIFICATION EVIDENCE`。
  - **2026-06 正向指令重设计实证（`docs/superpowers/specs/2026-06-10-positive-instruction-redesign-design.md`）**：N=5 对照实验证明**创作期禁令必反噬**（要求“不要复述 brief”反致复述 4.4 项，比无指令 3.6 更差），改为**紧凑正向配方**降至 3.0 且零方差；仅在防偷懒决策点使用 `Iron Law + Red Flags`。
  - **“廉价机械、绝不廉价判断”实证（`docs/superpowers/specs/2026-06-10-strict-cost-sdd-design.md:25-52, 119-158`）**：将协调控制器从强模型降档后，植入缺陷拦截率 **4/5 崩溃**——机械编码可下放经济模型，但规划/协调/终审/救火必须锁定强模型。
  - **文件化零膨胀交接与单评审双裁决（`skills/subagent-driven-development/SKILL.md`、`task-reviewer-prompt.md`）**：消灭实测中 42k 字符的历史滚雪球；主控仅传文件路径、实施者回报 < 15 行；评审一次读 `BASE..HEAD`（绝不用 `HEAD~1`）输出 Spec Compliance + Code Quality 双裁决 + `plan-mandated` tripwire。
  - **连续自治与阶梯修复（`references/fix-loop.md`）**：`Rulings, not stalls`（非致命歧义以 Spec 裁决记录后继续，仅 4 类硬停机红线）+ 阶梯升模修复环 + 7 维并行会话取证（`diagnosing-superpowers`）。
- **核心局限**：所有宿主适配均仅静态注入文本，无运行时硬拦截；1% 触发铁律对日常轻任务偏重仪式；缺少长期架构基线与反熵退役治理。

### 3. [Trellis](https://github.com/mindfold-ai/Trellis)（`mindfold-ai/Trellis` v0.6+ — 团队规范与渐进知识层）

- **定位**：将单体巨型 `AGENTS.md` 压缩为 21 行受控指针块，拆解为 **Progressive Spec Wiki（`.trellis/spec/`）+ Task Context（`.trellis/tasks/`）+ Workspace Journal/Mem（`.trellis/workspace/` + `trellis mem`）** 三平面。
- **核心机制源码要点**：
  - **Code-Spec vs Thinking Guides 二分（`.trellis/spec/cli/backend/index.md`、`.trellis/spec/guides/index.md`）**：7 段式可执行 Code-Spec 管“怎么写”，Guide 管“动笔前想什么”（含 AI Cross-Review 35% 误报核查表）。
  - **按角色 JSONL 清单 + 三层字节预算（`.claude/hooks/inject-subagent-context.py:177-393`）**：单文件 32KB / 单工件 64KB / 总预算 128KB，UTF-8 字符边界安全截断，**超限退化为索引行**而非静默丢弃；带 `realpath` 越权围栏、Push/Pull 哨兵标记与递归自豁免。
  - **会话隔离与 DSH 优先信号（`.trellis/scripts/common/active_task.py:68-78`）**：按 `<platform>_<session_id>` 隔离活跃任务指针，实测将 `DSH_SESSION_ID` 置于探测首位防止外层会话变量劫持。
  - **真实 Commit OID 校验与记忆清洗（`.trellis/scripts/add_session.py`、`packages/core/src/mem/`）**：日志拒绝编造 commit OID；跨会话记忆检索先剥离插件注入 XML 标签防信噪比退化；新架构以 `trellis channel`（`events.jsonl` + worker 空闲守卫）取代旧 worktree/ralph 脚本。
- **核心局限**：旧 `SubagentStop` + `ralph-loop` 硬验证门禁已移除，当前缺执行期硬止损；`in_progress` 状态粒度过粗；重文档流程易诱发过度设计；对 DSH 仅做到 Class-2 Pull 适配。

### 4. [Ponytail](https://github.com/0xForked/ponytail)（`0xForked/ponytail` v4 — 代码极简纪律与实证校准层）

- **定位**：*"You are a lazy senior developer. The best code is the code never written."* 专治 AI 代理过度抽象、乱装依赖和造轮子，同时守住安全底线。
- **核心机制源码要点**：
  - **6-Rung Decision Ladder + 6 条不可妥协红线 + Test Reflex（`skills/ponytail/SKILL.md:29-94`）**：`YAGNI → Stdlib → Native Platform → Existing Dep → One-liner → Minimum Code`；锁死信任边界校验、防数据丢失、安全、无障碍、硬件/环境校准、用户显式要求 6 条红线；要求非平凡逻辑必留至少 1 个可运行校验且 `ponytail-review` 禁删；有意简化须打带 `ceiling + upgrade` 触发条件的债务标记并由 `ponytail-debt` 抓出 `no-trigger` 腐化债。
  - **低噪声单次裁剪注入（`hooks/ponytail-activate.js`、`ponytail-instructions.js`、`ponytail-mode-tracker.js`）**：仅 `SessionStart/compact` 注入一次并按当前档位动态剔除无关文本；常规每轮 **0 注入、0 噪音**。
  - **金丝雀防漂移测试（`scripts/check-rule-copies.js`）**：锁定 8 条核心安全短语，防重构丢底线。
- **极具震撼力的 3 项实证 Benchmark 结论**：
  1. **真实多轮 Agentic 收益（`benchmarks/results/2026-06-18-agentic.md`）**：FastAPI+React 真实仓库 `git diff` 实测 **LOC -54%、Tokens -22%、Cost -20%、Time -27%、Safety 100% (20/20)**；裸 7 词 YAGNI 提示则出现路径穿越漏洞（安全率跌至 95%）。
  2. **推理模型成本反转效应（`benchmarks/results/2026-06-17-cost-verification.md`）**：Claude 全系降本 42–75%，但推理模型 `gpt-5.4-mini` **贵 26.2%**、`gpt-5.5` **贵 38.7% 且变慢**（规则文本与围绕阶梯的思考消耗了大量 reasoning tokens）。
  3. **反制提示词失效（`benchmarks/results/2026-06-16-robustness-audit.md`）**：针对边界缺陷堆砌 8 种纠偏提示词全部打平或暴跌至 **78%** 且膨胀代码——**确定性测试/校验器远胜堆 Prompt**。

### 5. [GSD-2](https://github.com/gsd-build/gsd-2)（`gsd-build/gsd-2` / `gsd-pi` v3.0.0 — 超长自主研发状态机层）

- **定位**：内嵌并魔改 Pi 底座的独立 Runtime/Harness，以 `Milestone → Slice → Task` + SQLite 权威库驱动超长自主开发。
- **核心机制源码要点**：
  - **DB 权威 + Markdown 只读投影 + 漂移对账（`state.ts:385-473`、`ADR-017`、`auto/orchestrator.ts`）**：彻底告别脆弱的 Markdown 正则解析驱动状态机；每次 dispatch 前走 `reconcileBeforeDispatch`（最多 2 轮幂等修 6 类漂移）→ 声明式决策 → Tool Contract → Worktree Safety。
  - **Sketch-Then-Refine 渐进规划（`ADR-011`）**：仅把当前 `S01` 拆透，远期 `S02+` 存为 `is_sketch=1`，前片落地后基于最新代码库再细化。
  - **Fresh Context + Cache 前缀分层 + Observation Masking（`unit-context-manifest.ts`、`prompt-cache-optimizer.ts`、`context-masker.ts`）**：按 `static → semi-static → dynamic` 重排最大化 Prefix Cache；70% 上下文压力主动写 `CONTINUE.md` 交接。
  - **Fail-Closed 安全围栏与崩溃取证（`worktree-safety.ts`、`auto/detect-stuck.ts`、`bootstrap/tool-call-loop-guard.ts`、`session-forensics.ts`、`gate-registry.ts`）**：11 项 Worktree 硬检、6 步滑动窗口卡死检测、工具参数 SHA-256 循环卫士、10 项 `GATE_REGISTRY`、失败上下文去重与故障 8 桶分类器。
- **核心局限（重要反面教材）**：核心扩展高达 ~177K LOC，vendor 魔改 Pi 混入 79 个自有文件（`ADR-010`）；手写多进程 `spawn` + 跨 worktree 互拷 SQLite 带来大量锁漂移与同步补丁；18 Phase × 29 规则与 4108 行 prompts 过重，且与 DSH 原生能力高度重叠。

### 6. [LoopX](https://github.com/loopx-project/loopx)（`loopx-project/loopx` 2.0 — 跨轮防作弊动态目标控制面内核）

- **定位**：Provider-neutral、local-first 动态目标控制面，核心预设「**模型上下文是工作内存，不是长期状态**」，内置原生 `packages/dsh-loopx-plugin`。
- **核心机制源码要点**：
  - **SQLite WAL 哈希链存储（`loopx/control_plane/coordination/sqlite_authority_store.ts`）**：`commits(operation_id UNIQUE, state_digest, parent_state_digest)` + `checkpoints` + `head`。
  - **目标修订哈希链 + `work_digest` 采纳门禁（`goals/goal_objective.ts`、`goals/direction_baseline.ts`）**：目标修订后硬阻塞旧执行直到审阅活跃 Todo 并绑定 `work_digest`。
  - **业界最强防作弊验证体系（`goals/acceptance_oracle.ts`、`capabilities/change_quality_validation.ts`、`effect_program.py`）**：
    - `Owner-Pinned Oracle`：校验脚本与被测产物路径分离且钉死 SHA-256，读时重算磁盘字节，任一改动立即判 `stale`；
    - `Change Quality Baseline Attribution`：封死“这个测试本来就挂”借口，要求干净态同命令 `base` vs `head` 故障签名一致且其他必选绿灯覆盖 100% `changed_files`；
    - 8 条件严格终结审计（`open_todo == 0` 远不足以结束）。
  - **DSH 原生插件实践（`packages/dsh-loopx-plugin/src/{driver,observer,todo-unit-fold}.ts`）**：Passive Activation（未显式触发零开销）、单向 L1 Shadow Observer 脱敏诊断。
- **核心局限**：Py+TS 双语迁移期膨胀至 990+ 源文件；70+ 字段超级记录；不暴露 Model Tool 全靠手工拼 CLI JSON 导致模型格式重试；25s 硬校验超时不适应真实大型项目集成测试。

### 7. [Curia MD](https://github.com/miuiadmin/curia-md)（`miuiadmin/curia-md` v2.6 — 人机共享文档治理与反过度设计方法论层）

- **定位**：零依赖、零运行时、fork-and-own 的可移植文档管理方案（21 个载荷文件 + 3 条桥链接 + 1 支纯 Node 标准库检查器 `check-docs.mjs`），明文拒绝成为平台/流程引擎/门禁体系。
- **核心机制源码要点**：
  - **两根封顶 + 3 行头块 + 禁全局 `INDEX.md`（`template/.agents/README.md`）**：`.agents/` 管过程与过程产物（`plans/research/notes/skills/archive`），`docs/` 管结果性外部事实（无头块）与跨模块现行标准（`Type: standard` + `Version:`）；10 类文档以固定 3 行头块（`Type / Status / Updated`，零 YAML 解析器）与目录即索引（如 `plans/<模块>/design.md`）彻底消灭必然漂移的索引文件。
  - **过时不删 + 取代链必达现行终点（`check-docs.mjs:311-372, 496-524`）**：`Status: superseded` + 单向 `Superseded-by:` 必须终结于类型化、现行态、未归档文档；现行 `plans/skills/standard` 链接旧文档即报红并自动指出现行终点，配合「读前先解析头块状态」根治 AI 检索命旧规范当新规则的漂移。
  - **检测器自检律 `--selftest`（`check-docs.mjs:743-802`、`guide/02:125`）**：约 60 行子进程合成好/坏夹具自检，专门防止检测器自身被改坏后静默全绿变哑。
  - **节级完成态「反黑洞」双戳（`check-docs.mjs:403-435`）**：模块 `design.md` 可选盖 `> Verified:` + `> Quality reviewed:` 双戳；盖戳节内禁塞裸 `- [ ]`、计数必等于实数、缺评审戳必红，防止未验收项藏进“看似已完成”的小节。
  - **诚实条款与「代理指标 → 性质指标」（`guide/03`、`guide/05`）**：70 条实测反例揭示“假绿”共因是迷信代理指标；落地空集必红（0 篇退出码 2）、调用目录根锚点不上溯、`realpath` + Git 边界落点校验、只报不改（No `--fix` 避免写入损坏）、对拍档暂存快照钩子（`git checkout-index`）与存量只读纳管（规则不回溯）。
  - **证据驱动裁剪与机制冻结（`guide/01`、`guide/03 §1`、`guide/04`）**：15 天 error-only 拦截台账实证 Curia 2.0 登记的 143 条规则中有 **92 条（64%）零命中**、14,356 行治理实现仅命中 1 次、风格 3 组在存量树制造 **98.2%–99.9% 噪音**，据此一刀删掉 51,313 行；确立「**重量的本体是存在不是强制**」与「**机制冻结：『还能更好』不是理由，预算还给产品**」。
- **核心局限**：刻意不做运行时执行控制、任务调度或代码级验证，需要与 `dsh-berrycode` 进程内运行时互补协同。

---

## 二、本机 DSH 0.2.2-rc.5 实证契约发现摘要

通过直接审计本机 `~/.dsh/profiles/desktop/node_modules/`（`dsh-context`、`dsh-mnemon`、`@deepseek-ai/*`）与内置 runtime，核实了以下决定性事实：

1. **内置运行时**：DSH 0.2.2-rc.5 内置 Node v24.21.0 + 原生 `node:sqlite`（SQLite 3.53.4，含 WAL 与 FTS5）。
2. **最小安全顶层注入**：只有 `agents` 与 `tools` 是所有 Profile（Desktop / Web / Headless / ACP / Real-Host 测试）必有服务；`settings`/`commands`/`skills`/`systemPrompt`/`sessionProjections`/`subagents`/`goals`/`connection`/`spillStore`/`llm` 必须通过作用域 `ctx.inject` 或 `ctx.get` 探测挂载。
3. **关键事件精确语义**：
   - `ctx.systemPrompt.context({ name, order, interpolate: false, text })`：原生托管去重、compaction 重建与 subagent 隔离；
   - `tools/pre-execute({ prepend: true })`：返回 `{ kind: 'deny', reason, info }`（**禁止返回 `cancel`**，否则吞掉原因），可叠加纯同步 `agent.ctx.tools.guard()`；
   - `tools/post-execute`：严格 `await waterfall` 阻塞管线（适合同步写后 Git 对账），而 `tools/result` 是 fire-and-forget；
   - `agent/turn-stopping`：serial 通知钩子不查返回值，因此关单主锚点必须在工具返回拒绝 + 拦截 `update_goal(complete)`，仅把 `agent/turn-stopping` 的受控 `agent.inject()` 作为兜底；
   - `sessionProjections.register`：异步单对象签名，需配合 `appendPluginRecord(session, ...)` 触发客户端投影刷新；
   - `connection.fetch.register({ path, methods, requestBody, fetch })`：自带宿主鉴权，无需额外注入 `webServer`；
   - `internal/plugin`：可通过 `fiber.uid !== null || !ctx.registry.has(callback)` 区分 HMR 热替换与真正卸载。

---

## 三、七大反直觉实证教训（`dsh-berrycode` 绝对不可踩的红线）

1. **确定性验证器胜过堆砌纠偏 Prompt**（Ponytail 2026-06 实证：8 轮纠偏规则将准确率从 100% 砸至 78%）。
2. **强推理模型对“方法论说教 + 高频低噪拦截”极度敏感**（Ponytail 实测 +38.7% 成本反转；故推理模型微胶囊严控 ≤ 120 tokens 纯数据态，写前物理拦截收敛为 4 条零误报硬红线）。
3. **创作期禁令反噬、判断力绝不可降档**（Superpowers 2026-06 实证：生成指令一律用正向配方；规划/协调/终审/救火锁强模型）。
4. **规则投影禁用 `agent.inject`，历史前缀禁用 `surfaceOp: replace`**（分别避免 Aegis Issue #102 幽灵步，以及击穿前缀 KV-Cache 与 DSH `compaction` 互踩）。
5. **绝不自造 Harness、不跨 Worktree 拷 DB、不用易失内存 HMAC 当安全根**（GSD-2 ADR-010 与红队 RT-1 教训；统一采用宿主独占 SQLite + Git-First Trailer 对账 + 固定预热槽位池 + 单写者整合门）。
6. **必须以实证消融门禁治理插件自身**（No Positive Delta, No Ship：T0/T1 0 Token、T2/T3 总 Token ≤ +10%、安全红线 100%、假阳性 < 2%）。
7. **重量的本体是「存在」而非「强制」，检测器变哑比没检测器更危险，空集/代理指标绝不等于性质成立**（Curia MD `guide/01~05` 实证：143 条规则 64% 零命中、空测试集/exit 0/字面 `readlink` 皆可制造假绿；必须内置 `berrycode selftest` 合成坏样例自检、0 用例空集必红、真 `realpath`/Git 边界校验，并恪守「机制冻结」拒绝『还能更好』式自我膨胀）。
