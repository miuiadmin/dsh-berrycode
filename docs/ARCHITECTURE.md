# 《`dsh-berrycode` 终极架构白皮书（v1.1）》

Type: standard
Status: current
Updated: 2026-11-28
Version: 1.1.0

> **版本状态**：`v1.1.0`（在 v1.0.0 终审基线上闭合全部 19 项立项计划遗漏审计问题，经 Node 24 SQLite DDL 实测与 Curia 2.6 `--strict` 验收）  
> **系统定位**：面向 DeepSeek Harness（DSH）的**原生进程内工程自治控制面微内核**  
> **核心预算**：**5 态 14 边 FSM × 6+1 强类型 SQLite 表 × ≤ 3 按需工具（单向锁存）× ≤ 7,500 LOC 核心生产源码（100% TypeScript）× T0/T1 严格 0 B 隐身**  
> **适用边界**：从 10 秒日常问答（零感知）到 10 万+ LOC Monorepo、50+ 原子任务、20 小时+ 无人值守超长开发（**100% 不遗漏、不走偏、不屎山、架构优秀、可持续发展**，崩溃 < 10s 无损续跑）

---

## 一、核心理念与「博览众长 × 人无我有 × 人有我强」总览矩阵

### 1.1 终审确立的五大第一性原则

经过三路独立红队对抗（大仓超长跑高压红队、极简与推理成本审讯官、DSH 0.2.2-rc.5 宿主契约审计员）与本机源码逐行实证，`dsh-berrycode` 摒弃一切“以复杂换安全”的伪极简设计，确立五大不可动摇的架构铁律：

1. **真极简，非折叠式伪极简（True Minimalism over Disguised Maximalism）**  
   绝不靠把 25 个重引擎塞进 JSON 多态列来伪装成“小内核”。凡仓内成熟工具链（`tsc`/`oxlint`/`biome`/`eslint`/`ruff`/`cargo clippy`/`vitest --changed`）与 DSH 宿主原语（`ctx.goals`、`ctx.subagents`、`dsh-spill`、`compaction`、`Cordis`）已达工业级的部分，**一律薄适配复用，零重复造轮子**。内核的 ≤ 7,500 LOC 只花在不可替代的控制面骨架上：需求-证明闭环、Git 真理对账、崩溃一致性与零思考税状态编排。
2. **信任锚点必须物理不可绕过（Physics over Prompt & Fragile Heuristics）**  
   不迷信事前静态解析任意 `bash` 字符串路径，不迷信易失进程内存 HMAC 密钥，不迷信模型自报“测试通过”。唯一信任根 = **宿主独占写入的 SQLite（`.dsh/berrycode/**` 写禁区）+ 写后 Git 工作树真理对账 + 不可变裁判树隔离实跑 + Git-First 提交 Trailer**。
3. **零思考税是端到端成本指标，而非 Prompt 字节指标（End-to-End Cognitive Economics）**  
   强推理模型（DeepSeek-R / Claude Thinking / GPT-5 / Gemini Thinking）的隐性思考税主要来自**高频低信噪比工具拦截、脆弱协议税与盲审拉扯**。写前物理拦截收敛为 **4 条零误报硬红线**；其余质量/架构反馈聚合于验证阶段单次交付；常驻微胶囊对推理模型仅输出纯数据态（≤ 120 tokens），绝不灌输长篇方法论或复杂 JSON Patch 协议。
4. **先稳串行，整合门护航并行（Correctness First, Single-Writer Integration）**  
   T2 与 T3 默认「Wave 0 共享契约前置 + 原子小任务单线闭环提交」；启用多槽位并行时，强制经由 **固定预热 Worktree 槽位池（≤ 2）+ 单写者整合门（Single-Writer Integration Gate）** 执行 `rebase → 增量验证 → fast-forward`，从根源根除 Monorepo 依赖黑洞与无文本冲突的语义主干污染。
5. **正向无摩擦 DX，绝不绑架人类（Guard the Agent, Never Handcuff the Human）**  
   绝不强制篡改仓库 `.git/hooks/pre-commit` 绑架人类手动提交；Run 期间人类普通插话默认作为轻量 `steering` 热生效、不冻结状态机；`arch-manifest.yaml` 与 `.berrycode/specs/` 缺省零配置静默，存在即自动增强。

### 1.2 博览众长 × 人无我有 × 人有我强总览矩阵

| 标杆工具 | 我们【取什么】（高价值原语） | 我们【弃什么】（已被证伪的包袱） | 我们【超越什么】（人无我有 / 人有我强） |
| --- | --- | --- | --- |
| **[Aegis](https://github.com/GanyuanRan/Aegis)** (v2.16.0) | 写时权威边界理念、双轨退役（建新删旧配对）、Patch-Shape 反绕过嗅觉、Design Defect vs Implementation Drift 区分 | 10.6KB 常驻 Markdown 规则、23 个重型 Skill、`agent.inject` 注入规则引发 Issue #102 幽灵步、纯 Advisory 软约束 | **进程内物理拦截 + 写后 Git 真理对账**封杀 `bash` 侧信道；Patch-Shape/安全红线编译为 `<100ms` 确定性 Diff Guard，T0/T1 严格 0 B |
| **[Superpowers](https://github.com/obra/superpowers)** (v7.0.2) | Fresh Subagent Per Task 隔离防退化、先红后绿 TDD 纪律、对抗审阅中的 `plan_mandated_defects` 槽位、判断力护栏（不廉价化关键评审） | 15 个过程仪式感 Skill、纯对话驱动无状态账本、高人工确认摩擦、同源模型盲目多轮拉扯 | **Red-Green 契约先行职责分离 + 不可变裁判树隔离验证 + 跨家族/隔离上下文按需交叉质询**（附 `prior_rulings` + Scope Freeze 消灭 Ping-Pong） |
| **[Ponytail](https://github.com/0xForked/ponytail)** (v4) | 6 阶梯安全/质量底线、**推理模型思考税实证方法论**、安全红线防删防退化检查、端到端消融评测（No Positive Delta, No Ship） | 无跨任务长期规划/恢复能力、无大仓超长自治调度与需求覆盖图 | 将 Ponytail 消融升级为 **CI 全链路 Token + 安全红线 + 假阳性率硬门禁**，在零思考税前提下把单次防线扩展为 20h+ 工程自治控制面 |
| **[Trellis](https://github.com/mindfold-ai/Trellis)** (v0.6+) | 简洁 Code-Spec 思路、面向规范与代码对齐的复利沉淀意识、DSH 会话标识优先意识 | 38.5KB 常驻指令 + 94KB 外部脚本 hooks、强制冷启动配置税、高频率提交期 Spec 强阻断、过粗的 `in_progress` 状态 | **零配置冷启动 + 轻量公共契约同步门（仅在 Slice 收口触发）+ 带可执行触发谓词的活体技术债台账（`ledger_notes` + FTS5）** |
| **[GSD-2](https://github.com/gsd-build/gsd-2)** (v3.0.0) | 渐进式规划（Sketch-Then-Refine）、Worktree 隔离思想、Session Forensics 崩溃取证、成本/预算护栏与防退化意识 | 177K+ LOC 巨石体量、18 Phase × 29 dispatch 规则、自造独立 Harness、跨 Worktree 互拷 SQLite 同步债 | **< 4% 代码体量（≤ 7.5K LOC）**直插 DSH 进程内，复用 `ctx.goals`/`ctx.subagents`/`dsh-spill`；用**固定预热 Worktree 槽位池 + 单写者整合门**解决大仓依赖与语义合并污染 |
| **[LoopX](https://github.com/loopx-project/loopx)** (2.0) | 确定性边界保护、Owner-Pinned Oracle 思想、失败去重与卡死检测思路、长跑过程可观测与断点接续 | 990+ 源文件（Py+TS 双语镜像债）、70+ 字段大宽表、25s 验证硬超时、自建双层折叠协议、高仪式 CLI 拼 JSON | **100% 单语言原生 TS 微内核**；用**宿主独占 SQLite + Git-First Trailer 对账 + `reconcileAmendment` 世代原子图事务**根除跨进程/跨语言漂移与 SIGKILL 脑裂 |
| **[Curia MD](https://github.com/miuiadmin/curia-md)** (v2.6) | 两根文档治理、`Superseded-by` 取代链必达现行终点、`--selftest` 检测器自检律、反黑洞节级双戳、空集必红与 `realpath`/Git 性质判据、Error-Only 规则命中台账与机制冻结纪律 | 纯静态文档范畴（不提供代码运行态控制、任务编排或测试裁判树） | **将 Curia 诚实判据升维到代码自治内核**：内置 `berrycode selftest` 防守卫变哑、0 用例空集必红、原生识别 Curia 取代链与 `.agents/tools/check-docs.mjs`，人机共享零漂移文档与代码真相 |

---

## 二、红队裁决与架构收敛记录（Red-Team Disposition Table）

本表完整记录 Phase 3 三路红队（**RT-1 大仓超长跑高压红队**、**RT-2 极简与推理成本审讯官**、**RT-3 DSH 宿主契约审计员**）提出的全部 P0/P1/P2 缺陷与裁剪建议，逐条给出终审裁决与定版方案：

| 编号 | 来源 | 级别 | 原始问题 / 裁剪建议 | 终审裁决 | 定版架构落地动作 |
| --- | --- | --- | --- | --- | --- |
| **D-01** | RT-1 | **P0** | `bash` 侧信道可绕过事前静态路径防火墙，生产代码可埋 `if (process.env.VITEST)` 后门 | **全额采纳** | 放弃猜测 shell 写路径：写前仅对 `write/edit` 做快检；任意 `bash` 执行前后由宿主做 Git `write-tree` / `diff-index` 真理对账，越界即物理回滚并强制递增 `workspace_tree_epoch`；`VERIFYING` 用「基线提交 + 已批变更 + 生产 diff」不可变裁判树跑测试；Diff 扫描拦截生产代码新增测试环境分支后门。 |
| **D-02** | RT-1 / RT-2 | **P0** | 进程内存 HMAC 密钥在 `SIGKILL` 后蒸发锁死重启，且安全边界选错层 | **全额砍除** | **彻底删除进程内存 HMAC 阅读回执与一次性工单签名体系**。以「防火墙禁写 `.dsh/berrycode/**` + 宿主独占 SQLite 写权限」为唯一信任根；参考文档发生外部变更时仅在微胶囊注入 1 行 `CHANGED_DOC:<path>`，零密钥丢失、零强制全量重读税。 |
| **D-03** | RT-1 | **P0** | 10 万行 Monorepo 动态建 Worktree 导致依赖黑洞/`ENOSPC`；并发微变异引发端口冲突/`ENOMEM`；单文件自研 AST 产生死代码假阳性风暴 | **全额采纳** | ① T2/T3 默认单工作树串行；T3 启用隔离时改用**固定容量预热 Worktree 槽位池（≤ 2）**；② 彻底砍掉重型集成测试微变异，核心防假测试改用「Red-Green 契约先行 + V8 Diff 覆盖率 + 断言弱化审计」，微变异降级为仅面向 `fast_30s` 单测的可选 Verifier 扩展；③ 彻底砍掉自研跨语言词法/死代码/克隆引擎，复用仓内 `tsc`/`oxlint`/`biome`/`ruff`/`clippy`。 |
| **D-04** | RT-1 | **P0** | 共享类型/Barrel 争用使并行 DAG 退化，并行直写主干引发 Journal 卡死或无文本冲突的语义编译污染 | **全额采纳** | 确立「**Wave 0 共享契约前置 + 默认原子串行提交**」为主路径；若挂载可选并行调度插件，所有产物必须经过 **Single-Writer Integration Gate**（`rebase onto HEAD → 增量编译与受影响测试 → fast-forward`），Rebase/集成失败建模为正常回退 `EXECUTING` 而非直接 `PAUSED`。 |
| **D-05** | RT-1 / RT-2 | **P0** | 中途推翻核心假设引发覆盖图僵尸、护栏自锁与在途子代理分裂脑；同时普通随口插话冻结状态机摩擦过大 | **融合裁决** | 区分两类人类输入：① 普通插话/追问/小调默认走轻量 `steering`（零冻结，直接下轮热生效）；② 显式 `/berry amend` 或检测到架构/需求冲突时，执行一等原子图事务 `reconcileAmendment(tx)` + 世代 `AbortController(objective_revision)`——即时取消旧世代在途子代理、级联退役被推翻 REQ/Oracle/Unit、自动签发合法删测/API 变更白名单、重置受波及 `done` 单元并刷新比对基线。 |
| **D-06** | RT-1 / RT-2 / RT-3 | **P0** | SQLite/Git/Session 三方存储无原子提交；自研 `TodoUnitFold`（`surfaceOp: replace`）破坏前缀 KV-Cache 且与 DSH `compaction` 互踩 | **全额采纳** | ① 建立 **Git-First 确定性 Trailer 对账协议**（`Berrycode-Run/Unit/Epoch`）：重启先清死 PID 的 `.git/*.lock`，以 Git 提交记录为外部效果真相前滚 SQLite 或干净 reset 脏工作区；② **彻底砍掉 `TodoUnitFold`（`surfaceOp: replace`）与 8KB 7 分区 `TurnEnvelope` / 32 层 `Delta v1` 补丁树**！T3 由 Fresh Subagent 天然隔离，主控仅收 ≤ 1KB 回执，长跑上下文完全复用 DSH 原生 `compaction` + `dsh-spill` + 70% 主动交接。 |
| **D-07** | RT-2 | **P0** | 密集写前拦截 + 协议税将在强推理模型上引爆 200%+ 隐性思考税；7 表 12K LOC 实为 JSON 垃圾桶与 4× 工程量低估 | **全额采纳并校准** | ① 写前拦截收敛为 **4 条零误报硬红线**（禁写 `.dsh/berrycode/**`、禁越 Non-Goal/租约边界、禁不可逆数据销毁、禁未授权篡改锁定测试），其余质量检查聚合至验证期一次性反馈；② 取消 JSON 垃圾桶压缩，采用 **6+1 张强类型单职责表**；③ 真砍冗余引擎，将核心生产代码预算实打实压至 **≤ 7,500 LOC**；④ 升级 Ponytail 端到端全链路消融门禁（总 Token 增幅 ≤ +10%、假阳性 < 2%、启动仪式 < 3s）。 |
| **D-08** | RT-3 | **P0** | `agent/turn-stopping` 是 serial 通知钩子不查返回值，与「禁用 `agent.inject()`」冲突 | **全额采纳** | 修正原则为「规则/状态投影严禁 inject（统一 `systemPrompt.context`），硬门禁续步允许受控 inject」；关单主锚点在 `berry_step` 返回错误与拦截 `update_goal(complete)`；仅在模型跳过关单口头收尾时于 `agent/turn-stopping` 内做受控 `agent.inject()`（`maxInterventions=2` + 忽略 `subagent` + 人类输入优先让位 + 能力探测）。 |
| **D-09** | RT-3 | **P0** | `tools/pre-execute` 的 `cancel` 会吞掉防火墙错误；`tools/result` 是 fire-and-forget 导致回执/失效竞态；`tools.guard` 必须纯同步 | **全额采纳** | ① 写前防火墙一律返回 `{ kind: 'deny', reason, info: { name: 'FirewallBlockError', code } }`，禁用 `cancel`，并叠加纯同步 `tools.guard()`；② 写后 Git 对账与波纹失效全部迁移至 `await waterfall` 的 `tools/post-execute`（或在同步 `DatabaseSync` 栈帧原子完成），缺失时退化到写前惰性对账。 |
| **D-10** | RT-3 | **P0** | 硬编码 `tools.restrict` 在缺工具/Preset Profile 下必抛异常；`startActivation` 不支持传 `toolFilter` | **全额采纳** | 防子代理递归嵌套优先采用 DSH 原生 `maxDepth`（`delegationDepth`）；只读审阅与兜底用 `childId -> policy` 注册表 + `agent/created` 挂载纯同步 `agent.ctx.tools.guard()`；仅在先与 `view(agent).restrictableNames` 求非空交集且 try/catch 保护下才可选调用 `restrict`。 |
| **D-11** | RT-3 | **P0** | 顶层强注入 `settings` 在无 `profileContext` 宿主或单测 Real-Host 下死锁 | **全额采纳** | 顶层导出收紧为 `export const inject = ['agents', 'tools']`；`settings`/`commands`/`skills`/`systemPrompt`/`sessionProjections`/`subagents`/`goals`/`connection`/`spillStore`/`llm` 全部改为作用域 `ctx.inject` 或 `ctx.get` 探测。 |
| **D-12** | RT-3 | **P0** | `sessionProjections.register` 签名错（单对象异步），且未写 `appendPluginRecord` 则 UI 永不更新 | **全额采纳** | 改为 `await ctx.sessionProjections.register({ key: 'berrycodeState', stateVersion: 1, stateSchema, init, apply, wire })`；状态跃迁时通过 `appendPluginRecord(session, 'plugin:dsh-berrycode:summary', fullSummary)` 推送轻量全量摘要，重明细走认证 `/api/berrycode.v1` RPC。 |
| **D-13** | RT-1 / RT-2 | **P1** | 全文失败哈希漂移失灵、异构盲审 Ping-Pong 振荡、R5 Parked 下游预算雪崩 | **融合采纳** | ① 失败签名改用结构化元组 `(oracleId, ruleIds[], touchedSymbols[], errorClass)` + 进度单调性守卫；② 修复环收束为 **3 阶梯（R1 原上下文修 → R2 Fresh 换思路/升档修 → R3 熔断暂停/交还人类）**；③ 异构审阅降级为按需/T3 关口触发，注入精简背景 + `prior_rulings[]` + 修复轮 **Scope Freeze**；④ DAG 下游强制 `blocked_by_upstream` 防雪崩。 |
| **D-14** | RT-3 | **P1** | T3 与内置 `dsh-goal-round-driver` 双驱动冲突，且模型可调 `update_goal(complete)` 绕过关单门禁 | **全额采纳** | 确立 `ctx.goals` 为 T3 唯一原生续跑驱动，同时在 `tools/pre-execute` 拦截 `update_goal(action='complete')` 未过五大不变量即 `deny`；仅在无 `ctx.goals` 的精简宿主启用轻量降级续跑器。 |
| **D-15** | RT-3 | **P1** | 异构质询在单模型环境失败；RPC 签名与 `webServer` 冗余；`@deepseek-ai/dsh-client-ui-slots` 不存在 | **全额采纳** | ① 探测 `ctx.get('llm')` 可用模型族，单家族自动降级为「同家族全新隔离上下文 + 强制 Schema 对抗审阅」；② RPC 仅 `ctx.inject(['connection'])` 并调用 `connection.fetch.register({ path: '/api/berrycode.v1', methods: ['POST'], requestBody: 'buffered', fetch })`（降级 `connection.rpc.handle`）；③ Client 移除不存在包，改用 `dsh.client.inject` 声明真实前端包并逐 Slot 容错挂载。 |
| **D-16** | RT-2 | **P1** | 强制 `.git/hooks/pre-commit` 绑架人工提交；强配 `arch-manifest.yaml` / 7 段 Spec 冷启动税过高；二阶 `BerrycodeServiceMesh` 套娃 | **全额采纳** | ① 取消强制安装 `pre-commit`（提供 opt-in CLI `berrycode check`）；② `arch-manifest.yaml` 与 `.berrycode/specs/` 缺省静默零配置，存在则自动启用；③ 砍掉自研能力图求解套娃，用 ~150 LOC 基于 Cordis 原生 Service（`provide = ['berrycode']` + `ctx.effect`）提供轻量可扩展注册口。 |
| **D-17** | RT-2 | **P1** | 建议把 FSM 压成 4 态、4 表、全面放弃需求矩阵与架构适应度 | **部分采纳 / 架构保留** | 吸收瘦身精神（7 态 → **5 态**，4 工具 → **≤ 3 工具**，12K → **≤ 7.5K LOC**，重型驾驶舱延后至可选扩展），但**保留 `PAUSED` 独立态、`requirements` 矩阵表、`dep_index` 倒排表与可选 `arch-manifest` 守卫**——这是实现 I1–I5 机器级闭环的最小正交基，绝不退化为无护栏的普通 Todo Runner。 |
| **D-18** | RT-3 | **P2** | 动态增删工具击穿 KV-Cache；自定义大输出落盘与 `dsh-spill` 叠床架屋；旧系统 Node CLI 缺 `node:sqlite`；`parentSession` 递归多余 | **全额采纳** | ① 工具用 `tools.register(defineTool({ ..., output: { schema, render } }), { when })` 按 Run 单向锁存，中途绝不增删；② 复用 `ctx.get('spillStore')` 并跳过原生已 prune/spill 结果；③ 子代理 cwd 优先读 `agent.session.header.cwd`；④ CLI 延迟 `await import('node:sqlite')`，缺失时降级无库静态模式。 |

---

## 三、优雅微内核与四层严格解耦架构

### 3.1 四层六边形微内核拓扑

```text
┌───────────────────────────────────────────────────────────────────────────────────────┐
│        Layer 3: Progressive DX Surface (skills/ ≤4 | client/ | opt-in CLI)            │
│  [skills/ ≤4 按需技能]     [client/ 极简 Dock + 侧边栏视图]     [bin/berrycode CLI]     │
│  ★ 仅读 SessionProjection + /api/berrycode.v1 RPC；零业务逻辑真相；Headless 零加载 ★     │
└──────────────────────────────────────────┬────────────────────────────────────────────┘
                                           │
┌──────────────────────────────────────────▼────────────────────────────────────────────┐
│             Layer 2: DSH Cordis Host Adapter (dsh-berrycode, ≤ 2,000 LOC)             │
│  ★ 唯一允许 import @deepseek-ai/* 与 Cordis 的层；顶层仅 inject=['agents','tools'] ★    │
│  ┌───────────────────────┐  ┌───────────────────────────┐  ┌───────────────────────┐  │
│  │ DshHostCapabilities   │  │ Runtime Bridges           │  │ Projection / RPC /    │  │
│  │ (启动/运行期能力探测   │  │ - systemPrompt.context    │  │ Cordis Extension API  │  │
│  │  与确定性降级门面)     │  │ - tools/pre-execute(deny) │  │ - provide=['berrycode']│ │
│  │                       │  │   & sync tools.guard      │  │ - sessionProjections  │  │
│  │                       │  │ - tools/post-execute 对账  │  │ - appendPluginRecord  │  │
│  │                       │  │ - agent/turn-stopping 兜底 │  │ - connection.fetch    │  │
│  │                       │  │ - ctx.goals & subagents   │  │   /api/berrycode.v1   │  │
│  │                       │  │ - HMR replacement retainer│  │                       │  │
│  └───────────┬───────────┘  └─────────────┬─────────────┘  └───────────┬───────────┘  │
└──────────────┼────────────────────────────┼────────────────────────────┼──────────────┘
               │ 注入具体适配器 & 探测能力    │ 翻译宿主事件 ↔ 领域命令      │ 挂载可选扩展
               ▼                            ▼                            ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│         Layer 1: Deterministic Engines & Adapters (@berrycode/engines, ≤ 2,500 LOC)   │
│  ★ 零 @deepseek-ai/* 依赖；Node 22+ 原生 (CLI 动态探测 node:sqlite 降级) ★             │
│  ┌──────────────────┐ ┌─────────────────────────┐ ┌────────────────────────────────┐  │
│  │ SqliteSpineStore │ │ GitFirstWorkspaceEngine │ │ Verification & Fitness Bridge  │  │
│  │ - 6+1 强类型表   │ │ - Git Plumbing 快照/回滚 │ │ - OracleRunner (不可变裁判树)   │  │
│  │ - WAL + IMMEDIATE│ │ - Post-Bash 真理对账    │ │ - V8 Diff Coverage + Red-Green │  │
│  │ - FTS5 知识债台账│ │ - 预热 Worktree 槽位池  │ │ - Diff-Hunk Patch-Shape & 后门  │  │
│  │ - 只读 MD 投影   │ │ - Single-Writer 整合门  │ │ - External Analyzer Port       │  │
│  │                  │ │ - Trailer 崩溃对账恢复   │ │   (tsc/oxlint/biome/ruff/...)  │  │
│  └────────┬─────────┘ └────────────┬────────────┘ └───────────────┬────────────────┘  │
└───────────┼────────────────────────┼──────────────────────────────┼───────────────────┘
            │ 实现 Outbound Ports     │ 零宿主耦合，独立可测          │
            ▼                        ▼                              ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│              Layer 0: Pure Domain Kernel (@berrycode/core, ≤ 2,000 LOC)               │
│  ★ 零 @deepseek-ai/*、零 Node I/O、零 SQLite、零外部依赖；100% 离线毫秒单测 ★           │
│  - 5-State Pure FSM (10 条穷举迁移边) & Transition Guards                              │
│  - Requirement-to-Proof Coverage Graph + reconcileAmendment 原子规划                   │
│  - 4-Gear Tier Classifier (T0-T3) & Model-Adaptive Micro-Capsule Compiler (≤420B)     │
│  - Firewall Policy Evaluator (4 条零误报硬红线) & Structured Failure/Stuck Reducers    │
│  - Ports (Inbound / Outbound) & Extension Descriptor Contracts                        │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 依赖方向铁律（CI 静态阻断）

- **`Layer 0 (core) → ∅`**：禁止 import 任何 `@deepseek-ai/*`、Node 内置 I/O 模块（`node:fs`/`node:child_process`/`node:sqlite`/`node:worker_threads`）或第三方包。全部为纯函数与不可变值对象。
- **`Layer 1 (engines) → Layer 0`**：禁止 import `@deepseek-ai/*` 或 Cordis；零重型外部依赖，充分利用 Node 24/22 内置 `node:sqlite` + `git` plumbing + 仓内原生工具链。可脱离 DSH 在纯 CLI 中独立运行。
- **`Layer 2 (dsh-host) → Layer 0, Layer 1, @deepseek-ai/*`**：严禁将状态机推导、覆盖图逻辑或 Diff 规则写进 Cordis 回调；仅做事件/指令翻译、能力探测、权限锁存与扩展托管。
- **`Layer 3 (client / skills / cli)`**：
  - `client/` 严格遵守 DSH 浏览器构建白名单，零 Node 内置依赖，通过 `dsh.client.inject` 探测真实前端服务；
  - `skills/` 硬上限 ≤ 4 个按需 Skill（每份 ≤ 120 行，禁止常驻元技能）；
  - `bin/berrycode` 仅调用 Layer 1，永不自动篡改用户 `.git/hooks/`。

### 3.3 Port / Adapter 契约与关键 TypeScript 接口

```ts
// ==================== Layer 0: Core Domain Types & FSM ====================
export type RunTier = 0 | 1 | 2 | 3;
export type RunState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type RunOutcome = 'completed' | 'cancelled' | 'aborted' | null;

export interface ModelProfile {
  readonly family: 'deepseek' | 'claude' | 'openai' | 'gemini' | 'local' | 'unknown';
  readonly isReasoningModel: boolean; // true -> 仅输出纯数据态微胶囊 (≤120 tokens)
  readonly tier: 'fast' | 'standard' | 'frontier';
  readonly contextWindowTokens: number;
}

export interface MicroCapsule {
  readonly text: string;           // T0/T1 === ""; 推理模型 ≤260 B; 标准模型 ≤420 B
  readonly tokenEstimate: number;  // ≤180 tokens
  readonly epoch: number;
}

export interface StructuredFailureSig {
  readonly oracleId: string;
  readonly ruleIds: readonly string[];
  readonly touchedSymbols: readonly string[];
  readonly errorClass: string;     // 归一化错误类，不受时间戳/行号偏移影响
}

export function classifyTier(signal: TurnSignal): {
  readonly tier: RunTier;
  readonly exposedTools: readonly ('berry_plan' | 'berry_step' | 'berry_recall')[];
  readonly showDock: boolean;
};

export function transitionRun(
  snapshot: Readonly<RunSnapshot>,
  event: DomainEvent,
): { ok: true; next: RunState; outcome?: RunOutcome; effects: readonly DomainEffect[] }
 | { ok: false; code: 'INVALID_TRANSITION' | 'GUARD_BLOCKED'; reason: string };

// ==================== Layer 0: Outbound Ports ====================
export interface StateStorePort {
  runInTx<T>(fn: (tx: StateTx) => T): T; // SQLite BEGIN IMMEDIATE 同步原子事务
  getActiveRun(workspaceRoot: string): RunRecord | null;
  reconcileAmendment(input: AmendmentReconcileInput): AmendmentReconcileResult;
  invalidateOraclesByPaths(runId: string, changedPaths: readonly string[]): readonly string[];
  searchLedgerNotes(query: string, limitBytes?: number): readonly LedgerNote[];
}

export interface WorkspaceGitPort {
  /** 零拷贝隐式快照：refs/berrycode/checkpoints/<run>/<seq> */
  snapshotTree(repoRoot: string, refName: string, message: string): Promise<string>;
  /** 事后 bash 真理对账：对比写前树与当前工作树，越界路径物理回滚 */
  reconcileAfterShell(input: {
    repoRoot: string;
    preTreeSha: string;
    forbiddenGlobs: readonly string[];
    allowedWriteGlobs?: readonly string[];
    protectedPaths: readonly string[]; // 恒含 .dsh/berrycode/** 与 locked_tests
  }): Promise<{ changedPaths: readonly string[]; revertedViolations: readonly string[] }>;
  /** 单写者整合门：rebase -> 回调增量验证 -> fast-forward + 写入 Berrycode Trailer */
  integrateToMain(input: {
    repoRoot: string;
    sourceWorktree: string;
    trailers: { runId: string; unitId: string; epoch: number };
    verifyOnRebasedTree: (worktreePath: string) => Promise<VerificationVerdict>;
  }): Promise<{ ok: true; commitSha: string } | { ok: false; kind: 'CONFLICT' | 'VERIFY_FAILED'; detail: string }>;
  /** 崩溃启动 Git-First 对账 + 清理死 PID .git/*.lock */
  recoverFromGitTrailers(repoRoot: string, runId: string): Promise<GitRecoveryPlan>;
}

export interface VerificationPort {
  /** Diff-Hunk 确定性守卫（<100ms）：Patch-Shape + 安全红线 + 生产环境后门 + 测试断言弱化 */
  runDiffGuard(input: {
    repoRoot: string;
    baseRef: string;
    changedPaths: readonly string[];
    waivedTests?: ReadonlySet<string>;
    manifestPath?: string; // 存在才启用边界与 Canonical Owner 规则
  }): Promise<DiffGuardReport>;
  /** 外部原生工具链适配（tsc/oxlint/biome/ruff/clippy 等），自动探测仓内配置 */
  runNativeAnalyzers(repoRoot: string, changedPaths: readonly string[], signal?: AbortSignal): Promise<AnalyzerReport>;
  /** 在「基线提交 + 已批变更 + 生产 diff」不可变裁判树中实跑 Oracle + 采集 V8 Diff 覆盖率 */
  runOracleInJudgeTree(input: {
    repoRoot: string;
    oracle: OracleRecord;
    baseRef: string;
    prodChangedPaths: readonly string[];
    collectV8Coverage?: boolean;
  }, signal?: AbortSignal): Promise<OracleExecutionReceipt>;
}

// ==================== Layer 2: 基于 Cordis 原生 Service 的轻量扩展契约 ====================
export interface BerrycodeGuardExt {
  readonly id: string;
  readonly priority?: number;
  /** 必须是纯同步函数（与 DSH tools.guard 契约对齐） */
  evaluateSync(intent: WriteIntent, state: Readonly<RunProjectionSummary>):
    { kind: 'allow' } | { kind: 'deny'; code: string; reason: string; fixHint: string };
}

export interface BerrycodeVerifierExt {
  readonly id: string;
  readonly stage: 'static_fitness' | 'oracle_proof' | 'cross_exam';
  run(ctx: VerifierContext, signal: AbortSignal): Promise<VerifierOutcome>;
}

export interface BerrycodeAnalyzerExt {
  readonly id: string;
  detect(repoRoot: string): Promise<boolean>;
  analyze(repoRoot: string, changedPaths: readonly string[], signal?: AbortSignal): Promise<Finding[]>;
}

/** 极薄 Cordis 原生服务（provide = ['berrycode']），依赖 ctx.effect 自动随子插件卸载回收 */
export interface BerrycodeService {
  registerGuard(ext: BerrycodeGuardExt): () => void;
  registerVerifier(ext: BerrycodeVerifierExt): () => void;
  registerAnalyzer(ext: BerrycodeAnalyzerExt): () => void;
  getActiveRunSummary(sessionId: string): Readonly<RunProjectionSummary> | null;
}
```

### 3.4 插件自身可插拔扩展机制（Cordis Native, Zero Re-Invention）

彻底废弃二阶 `BerrycodeServiceMesh` 与手写能力图求解器，直接拥抱 Cordis 原生服务体系：

- **主内核暴露单一服务**：`dsh-berrycode` 通过 `export const provide = ['berrycode']` 注册极薄 `BerrycodeService`（~150 LOC）。
- **三大正交扩展槽**：
  1. `registerGuard`：同步写前护栏（如企业私密合规路径禁区、自定义数据销毁红线）；
  2. `registerVerifier`：验证期扩展（如可选 `fast_30s` 单测微变异插件、跨模型家族对抗审阅插件、安全扫描插件）；
  3. `registerAnalyzer`：语言/生态增量静态工具适配器（内置 `tsc`/`oxlint`/`biome`/`eslint`/`ruff`/`clippy` 自动探测适配器，外部团队可按需挂接内部 Linter）。
- **自动生命周期隔离**：第三方或官方可选子插件（如 `dsh-berrycode-mutator`、`dsh-berrycode-cockpit`、`dsh-berrycode-parallel`）只需 `export const inject = ['berrycode']` 并在 `apply(ctx)` 中调用注册接口，通过 `ctx.effect(() => dispose)` 自动随 Cordis 插件启停或 HMR 热替换完成无漏回收。

---

## 四、五大终极工程不变量的机器级保障闭环

### 4.1 I1. 100% 不遗漏（Requirement-to-Proof Matrix + Mid-Run Amendment Atomics）

- **形式化闭环谓词**：

$$\forall r \in \text{ActiveReq}(\text{REQ} \cup \text{EDGE} \cup \text{AMD} \cup \text{CLAR}): \exists u \in \text{DoneUnits}: \text{Bound}(r,u) \land \exists o \in \text{Oracles}: \text{Bound}(r,o) \land o.\text{proof\_status}=\text{proven} \land o.\text{proven\_epoch} \ge o.\text{dirty\_epoch} \land \text{PendingAmendments} = \emptyset$$

- **机器保障链路**：
  1. **不可静默缩水矩阵**：`SCOPING` 将需求原子化为不可覆写 ID 的 `REQ-* / EDGE-* / NG-*` 存入 `requirements` 表。远期 Slice（`S02+`）采用渐进规划（`is_sketch = 1`），但静态锁定 `req_ids`，后续细化时机器校验 `RefinedReqs ⊇ SketchReqs`，杜绝细化悄悄砍需求。
  2. **双通道人类中途变更机制**：
     - 普通追问/微调默认走轻量 `steering`（零状态机冻结，作为高优先级指令带入下一步）；
     - 用户调用 `/berry amend <变更>` 或模型/宿主检测到与既定 REQ 冲突时，触发一等原子图事务 **`reconcileAmendment(tx)`**：① 递增 `runs.objective_revision` 并经 `AbortController` **瞬间取消旧世代在途子代理**（彻底根除分裂脑）；② 原子将推翻的旧 `REQ` 标为 `superseded`，级联把仅归属它们的 `oracles`/`work_units` 迁为 `retired` 并从 `dep_index` 物理删除其过期索引行，同时自动生成合法删测与 API 变更白名单；③ 将受新接口波及的 `done` 单元重置为 `pending` 并刷新基线快照，解除护栏自咬。
  3. **写后 $O(k)$ 精确波纹失效**：任意源码变更经 `tools/post-execute`（含 `bash` 后 Git 对账）提取 `changedPaths` → 递增 `workspace_tree_epoch` → 查 `dep_index(run_id, repo_path)` 倒排索引，将命中的 `proven` Oracle 原子降级为 `stale_by_ripple`（结合目标仓测试框架的 `--changed` 能力或文件级依赖图，不再盲目跨语言解析导致全量雪崩）。
  4. **三道关单物理门禁**：① `berry_step(action='close')` 纯代码遍历覆盖图，任一缺口即返回 `isError` + 精确缺口清单；② `tools/pre-execute` 拦截 DSH 内置 `update_goal(action='complete')`，未全绿直接 `deny`；③ `agent/turn-stopping` 兜底检查（若模型企图绕开 `berry_step` 直接口头结项，执行受控 `agent.inject()`，上限 2 次，遇新人类消息立即让位）。

### 4.2 I2. 100% 不走偏（Baseline + Objective Hash Chain + Write/Post-Bash Reconciliation）

- **形式化闭环谓词**：

$$\text{DiffFiles} \cap \bigcup_{ng \in \text{ActiveNG}} ng.\text{forbiddenGlobs} = \emptyset \land \text{UnauthorizedEdits}(\text{LockedTests} \cup \text{.dsh/berrycode}) = \emptyset \land \text{ObjectiveHashChainValid}$$

- **机器保障链路**：
  1. **不可篡改目标哈希链**：每次目标立项或经 `reconcileAmendment` 修订，`runs.chain_digest = sha256(prev_digest || current_objective || revision)` 推进并记录于 `events`；任何子代理派发都强制绑定当前 `objective_revision`。
  2. **写前 4 条零误报硬红线**（`tools/pre-execute({ prepend: true })` 返回 `{ kind: 'deny' }` + 纯同步 `tools.guard()` 双保险）：
     - **R1 保护控制面**：严禁 Agent 以任何工具写入 `.dsh/berrycode/**`（宿主独占 SQLite 真相源，彻底替代易失内存 HMAC）；
     - **R2 Non-Goal 与租约边界**：严禁 `write/edit` 触碰 `NG-*` 的 `forbidden_globs` 或超出活跃单元授权写域；**所有路径边界按「上溯最近存在祖先再 `realpath` + Git 仓库边界」做性质校验**（源自 Curia MD 教训），物理阻断符号链接逃逸仓外或误写入嵌套子模块；
     - **R3 不可逆数据销毁红线**：命中持久态破坏模式（`DROP TABLE`/`TRUNCATE`/`rm -rf` 工作区外路径/破坏性 DB 迁移）必须有明确人工确认；
     - **R4 锁定测试防篡改**：未经 `reconcileAmendment` 或人工审批进入豁免白名单，严禁 `write/edit` 修改处于锁定态的验收测试文件。
  3. **写后 `bash` 真理对账（彻底封杀 shell 侧信道）**：
     - 每次 `bash` 执行前，宿主使用独立临时 `GIT_INDEX_FILE` 快照当前完整工作树（不污染用户 `.git/index`，并捕获未暂存改动与未跟踪文件列表）得到 `preTreeSha`；目标仓初始化时自动把 `.dsh/berrycode/` 写入 `.git/info/exclude`，避免 SQLite WAL 被误判为 R1 越界；
     - 执行完成后，在 `await waterfall` 的 `tools/post-execute` 对比 `preTreeSha` 与当前工作树（详见 [engines/design.md](../.agents/plans/engines/design.md)）：① 若检出越界触碰 `.dsh/berrycode/**`、`NG-*` 禁区或未豁免的锁定测试，宿主**直接还原至本次 `bash` 前快照**（并删除越界新建的未跟踪文件）返回 `FirewallBlockError`；② 只要工作树有任何实际写入，无条件递增 `workspace_tree_epoch` 并同步更新命中 `oracles.dirty_epoch` 与 `proof_status = 'stale_by_ripple'`；后台 `bash`（`run_in_background: true`）在 Run 写锁期间禁止触碰受保护路径，且任务提交前强制再跑一次全工作树真理对账。
  4. **基线文档变更轻量感知**：宿主追踪运行期间被外部或前置任务修改的关键设计/基线文档；仅当文档 SHA 变更时在微胶囊注入 1 行 `CHANGED_DOC: <path>`，绝不强制全量重读浪费 Token。

### 4.3 I3. 100% 不屎山（6-Rung Ladder + Patch-Shape + Anti-Theater Proof + Delete-Pass）

- **形式化闭环谓词**：

$$\text{DiffGuardViolations} = \emptyset \land \text{NativeAnalyzerErrors} = \emptyset \land \text{RedGreenProofValid} \land \text{V8DiffCoverage} \ge \theta \land \text{RetiredResiduals} = \emptyset$$

- **机器保障链路**：
  1. **Rung 1（< 100ms Diff-Hunk Patch-Shape & 安全红线守卫）**：仅扫描 `git diff` 新增/修改块，确定性阻断：① 吞错空 `catch`；② 生产代码静默引入 `as any` / `@ts-ignore` / `@ts-expect-error` 无原因逃逸；③ **生产代码环境后门**（在非测试路径新增 `process.env.VITEST|JEST|NODE_ENV==='test'` 分支）；④ **安全红线防跌落**（在 `auth|validate|sql|path|fs|crypto|payment` 路径净删校验/权限守卫却无替代检查）；⑤ **测试断言弱化审计**（测试文件 diff 新增 `.skip`/`.only`、净删断言或强断言降级为 `toBeTruthy/toBeDefined`）。
  2. **Rung 2（仓内原生增量静态分析器）**：通过 `AnalyzerPort` 自动探测并调用目标仓既有工具链（`tsc --noEmit --incremental`、`oxlint`/`biome`/`eslint`、`ruff`、`cargo clippy`，以及仓内若存在 Curia MD 的 `.agents/tools/check-docs.mjs --strict` 亦零配置自动挂接），零假阳性、零自研玩具解析器。
  3. **Rung 3（Delete-Pass 与双轨退役核验）**：凡任务标记退役旧路径或引入 `compat/fallback`，验证阶段执行双轨检索——确保新增兼容路径配有对应旧代码删除或明确登记到 `ledger_notes`（带触发清理条件），并用仓内 `rg`/符号索引确认退役标识符在仓内残余引用归零。
  4. **Rung 4（Red-Green 契约先行 + 不可变裁判树实跑 + 空集必红）**：对 T2/T3 核心 `REQ/EDGE`，先由仅见接口契约与 AC 的阶段编写验收测试并记录 **Red Receipt**（证明测试在无实现时真实失败，且非语法错误）并锁定测试文件；再派发 Implementer 实现功能。`VERIFYING` 时主机基于「**基线提交 + 已批测试与变更 + 当前生产代码 Diff**」构造**不可变裁判树**实跑白名单 `argv` 命令，分级超时（`fast_30s` / `integration_300s` / `heavy_600s`），永不采信模型粘贴的控制台输出。**恪守「空集必红」铁律**（源自 Curia MD 诚实条款）：若测试执行器实际运行用例数为 `0`（如过滤器失配导致 0 tests ran 却退出码 0），一律判 `failed` 绝不放行。
  5. **Rung 5（Node V8 Diff 覆盖率门槛）**：对 JS/TS 节点零成本挂载 `NODE_V8_COVERAGE` 统计本次 `git diff` 新增生产代码行/分支覆盖率（默认阈值 ≥ 80%，豁免纯类型/声明文件），正面堵死“空心测试 + 过度 Mock 协作层”的绿地逃逸漏洞。
  6. **Rung 6（可选 `fast_30s` 关键守卫微变异扩展）**：以独立可选 `BerrycodeVerifierExt` 提供，仅针对 `fast_30s` 单测、单槽串行、严格早停（单变异上限 `min(2×基线, 15s)`），专门定向校验安全/边界守卫（`ErrorGuardRemoval`、`BoundaryShift`）是否被真正击杀，绝不触碰重型集成测试。

### 4.4 I4. 架构优秀（Module Boundaries + Canonical Owner + Integration Gate + Cross-Exam）

- **机器保障链路**：
  1. **渐进式零配置架构适应度（`.berrycode/arch-manifest.yaml` Opt-in）**：
     - 仓库**不存在** `arch-manifest.yaml` 时：默认零配置运行，仅开启通用防环/导入卫兵与原生 Linter，零冷启动摩擦；
     - 仓库**存在** `arch-manifest.yaml` 时：自动激活三大确定性架构约束——① **Layer 分层依赖矩阵**（阻断跨层违规导入与 `*/internal/*` 深导）；② **Canonical Owner 围栏**（声明如鉴权、协议解析、状态写入的唯一权威归属模块及 `forbid_outside_owner` 模式，在 Diff 阶段精确报出 `file:line + Canonical Owner`）；③ **Public API 契约守卫**（结合 `tsc` 声明输出或导出变更检测，未经声明破坏公开导出签名直接拦截）。
  2. **Single-Writer Integration Gate（护航大仓主干纯洁）**：
     - 跨模块共享类型/Schema/路由注册表在 `SCOPING` 阶段优先前置为串行 **Wave 0**；
     - 任何隔离槽位产物合入主干前，必须经过单写者整合门原子执行：`rebase onto HEAD → 增量编译 & 波纹受影响 Oracle 重验 → fast-forward 主干`，彻底消灭无文本冲突的语义编译污染。
  3. **轻量公共契约 Spec-Code 同步（仅在 Slice 收口触发）**：
     - 取消每步提交都锁死的重型 7 段 Spec 强阻断；当仓库存在 `.berrycode/specs/` 且当前 Slice 修改了已登记的公共契约导出符号时，仅在 **Slice 收口验证阶段** 提醒或要求同步更新对应契约说明并检查死文件引用，将文档摩擦降到最低。
  4. **按需异构/隔离对抗式交叉质询（Cross-Examination Verifier）**：
     - 触发时机：T2 手动 `/berry review` 或高风险收尾；T3 每个 Slice 收口前自动触发。
     - 能力自适应：通过 `ctx.get('llm')` 探测可用模型族——配置 ≥ 2 家族时强制正交选型（`reviewerFamily !== implementerFamily`）；单家族环境自动降级为**同家族全新隔离上下文**（剥离实现者自辩过程，但注入精简的**需求背景 + `prior_rulings[]` + 静态规则摘要**以杜绝盲审假阳性）。
     - 强制 Schema 输出：`{ verdict, findings: [{ severity: 'critical'|'important'|'minor', file, line, evidence }], plan_mandated_defects: [] }`。`Minor` 记入台账不进修复环；**修复轮实施 Scope Freeze**（R2 仅核验既有阻断项闭合与无新回归，禁止追加风格偏好），根除跨模型审美 Ping-Pong。

### 4.5 I5. 可持续发展（Compound Debt Ledger + Git-First Flight Recorder + Self-Benchmarking）

- **机器保障链路**：
  1. **活体技术债与架构决策台账（`ledger_notes` + FTS5）**：
     - 零外部向量库，通过 SQLite FTS5 在毫秒内按当前修改目录检索相关历史决策、Ruling 先例与到期债项（单次检索硬上限 ≤ 1.5KB）。
     - 仓内显式登记的 `@berry-debt` 或运行期归档的技术债记录 `(ceiling, upgrade_plan, trigger_predicate)`；每次 Slice 收口自动求值轻量谓词（如 `file_loc > 800`、`age_days > 30`、`callers > 3`），命中即跃迁为 `upgrade_due`，在下次触及该模块时仅注入 1 行微提示。**绝不因普通临时 `TODO` 阻断开发者提交**。
  2. **Git-First Flight Recorder 与崩溃无损续跑（MTTR < 10s）**：
     - 每次单元写盘前打 Git Plumbing 零拷贝快照（`refs/berrycode/checkpoints/<run>/<seq>`，零污染用户分支历史与 stash）；每次绿灯合入写入确定性 Git Trailer（`Berrycode-Run` / `Berrycode-Unit` / `Berrycode-Epoch`）。
     - 进程遭遇 `SIGKILL` 重启后，先清理已死 PID 持有的 `.git/*.lock`，扫描 Git Trailer 与 SQLite 对账：**Git 已合入则前滚 SQLite 状态，未合入则将脏工作区干净 `reset --hard` 至最近绿灯快照**；再结合常量内存尾部日志取证与 `git diff --stat` 合成 ≤ 1.5KB `RecoveryBriefing`，实现零重复工作无缝接续。
  3. **3 阶梯结构化防空转闭环与 DAG 级联保护**：
     - 故障分类（`C1 Transient` 指数退避、`C2 Policy` 0 重试、`C3 Integration Conflict` 回退定向整合、`C4 Stuck` 结构化签名 `(oracleId, ruleIds[], touchedSymbols[], errorClass)` 去重 + 单调进展检测、`C5 Deadlock` 硬停升级）。
     - 收敛为 **3 阶梯修复**：`R1`（原上下文定向修）→ `R2`（销毁原上下文，派发 Fresh Subagent 换根因/升一档模型修）→ `R3`（熔断进入 `PAUSED` 并输出 1 页精准现场简报给人类）。若熔断单元存在 DAG 下游依赖，**强制将整条下游子树标为 `blocked_by_upstream`**，杜绝下游连续空烧预算。
  4. **Ponytail 端到端自基准消融门禁 & Curia 检测器自检律 / 机制冻结（Self-Benchmarking & Self-Testing）**：
     - **检测器自检律（`berrycode selftest` / `/berry selftest`，源自 Curia 2.6）**：内置 ~100 LOC 合成好/坏夹具子进程自检（覆盖 `diff-guard`、`firewall`、`judge-runner` 0 用例拦截、`workflow-assess-gate` 防绕过）——**任一守卫变哑静默放行当场报红**，不读写活树、CI 与发版必跑。
     - **Error-Only 规则命中台账与机制冻结**：`events(kind='firewall_block'|'verification')` 仅记真正阻断的 ruleId，定期按数据复算裁剪零命中或高误报规则；严格遵循「只在漏检真问题或流程税过高时动机制，拒绝『还能更好』式膨胀」。
     - **反黑洞双戳可读投影**：本仓 `.agents/plans/<模块>/design.md` 严格遵循 Curia 2.6 原版双戳协议（`> Verified: <date> · <commit> · N/N · tests M` + `> Quality reviewed: workflow:<id> <明细>`，零修改原版 `check-docs.mjs`）；运行态只读导出物 `.berrycode/STATUS.md` 可附加 `> Assessed-by-workflow: <workflowId>`；盖戳节禁止塞入裸未完成项。
     - **端到端消融四项发版硬红线（No Positive Delta, No Ship）**：内置 `/berry ablate [on|off]` 与 10–20 个真实跨仓任务基准套件（含推理模型与标准模型）：
       1. T0/T1 额外 Token = **0**，热路径 P99 延迟 **< 1.0ms**；
       2. T2/T3 全链路（含拦截/重试/评审）总 Reasoning + Input Token 相对原生 DSH 增幅 **≤ +10%**；
       3. 任务一次通过率与安全红线通过率严格正向提升（安全红线 **100%**）；
       4. 写前/验证假阳性拦截率 **< 2%**，人类启动 T2 仪式耗时 **< 3 秒**。

---

## 五、精炼核心数据模型、极简状态机与上下文经济学

### 5.1 强类型 SQLite 核心模型（6 张单职责运行表 + 1 张 FTS5 复利台账表）

> **存储铁律**：`.dsh/berrycode/state.db`（WAL + `BEGIN IMMEDIATE` + 宿主独占写权限）是运行态唯一权威；Markdown 报告（如 `.berrycode/STATUS.md`）仅按需单向导出。彻底取消 JSON 多态垃圾桶，每张表职责单一、强类型建索引。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA user_version = 1;

-- 1. runs: 目标根、会话租约锁、不可变修订哈希链、5 态 FSM 指针、预算与 Git 基线
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,            -- 绑定 DSH_SESSION_ID 单仓单活跃 Run 锁
  owner_pid INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL,         -- 死进程自动接管租约时间戳 (ms)
  active_unit_id TEXT,                       -- 当前正在执行或验证的 unit_id
  tier INTEGER NOT NULL CHECK (tier IN (2, 3)),
  state TEXT NOT NULL CHECK (state IN ('IDLE','SCOPING','EXECUTING','VERIFYING','PAUSED')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed','cancelled','aborted')),
  original_objective TEXT NOT NULL,
  current_objective TEXT NOT NULL,
  objective_revision INTEGER NOT NULL DEFAULT 1,
  chain_digest TEXT NOT NULL,                -- SHA-256 目标哈希链
  base_commit_sha TEXT NOT NULL,
  active_checkpoint_ref TEXT,                -- 最近绿灯 refs/berrycode/checkpoints/<run>/<seq>
  workspace_tree_epoch INTEGER NOT NULL DEFAULT 0,
  ultracode_clarified INTEGER NOT NULL DEFAULT 0, -- T3 UltraCode 一次性澄清锁定态
  units_done_since_assess INTEGER NOT NULL DEFAULT 0, -- A2 周期评估持久化计数
  remediation_rounds INTEGER NOT NULL DEFAULT 0,      -- 跨轮评估返工防死循环计数
  last_assess_workflow_id TEXT,              -- 最近一次强制 Workflow 进度评估真实回执 ID
  last_assess_epoch INTEGER NOT NULL DEFAULT 0,       -- 最近一次 Workflow 评估覆盖的工作树代次
  last_assess_verdict TEXT CHECK (last_assess_verdict IS NULL OR last_assess_verdict IN ('CONTINUE','REFINE_NEXT_SLICE','REMEDIATION_REQUIRED','READY_FOR_100PCT_CLOSEOUT','PAUSE_FOR_HUMAN')),
  max_budget_usd REAL,
  spent_usd REAL NOT NULL DEFAULT 0,
  spent_tokens INTEGER NOT NULL DEFAULT 0,   -- 无价目表时退化为 Token 计量与软告警
  max_hours REAL,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_runs_workspace_state ON runs(workspace_root, state);

-- 2. requirements: 需求矩阵 + 一次性澄清拍板(CLAR) + Non-Goal 写禁区 + 修订血缘（只增不覆写）
CREATE TABLE requirements (
  req_id TEXT PRIMARY KEY,                   -- REQ-001 | EDGE-001 | NG-001 | AMD-001 | CLAR-001
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('REQ','EDGE','NG','AMD','CLAR')),
  statement TEXT NOT NULL,
  revision_introduced INTEGER NOT NULL,
  forbidden_globs_json TEXT NOT NULL DEFAULT '[]', -- 仅 NG 使用
  status TEXT NOT NULL CHECK (status IN ('active','superseded','waived')),
  superseded_by TEXT REFERENCES requirements(req_id),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_req_run_status ON requirements(run_id, status);

-- 3. work_units: 强类型原子工作单元（Slice/Task + 依赖 + 3 阶梯重试 + 阻塞级联）
CREATE TABLE work_units (
  unit_id TEXT PRIMARY KEY,                  -- S01 | S01-T01
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES work_units(unit_id),
  kind TEXT NOT NULL CHECK (kind IN ('slice','task')),
  seq INTEGER NOT NULL,
  wave INTEGER NOT NULL DEFAULT 1,           -- Wave 0 = 共享契约前置串行层
  is_sketch INTEGER NOT NULL DEFAULT 0,      -- 远期 Slice 延迟细化
  title TEXT NOT NULL,
  scope_summary TEXT NOT NULL,
  req_ids_json TEXT NOT NULL DEFAULT '[]',   -- 静态锁定 REQ 集合（Refine 只增不减）
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  allowed_write_globs_json TEXT NOT NULL DEFAULT '[]',
  revision_bound INTEGER NOT NULL,           -- 绑定 objective_revision 防分裂脑
  retry_rung INTEGER NOT NULL DEFAULT 0 CHECK (retry_rung BETWEEN 0 AND 3),
  last_failure_sig TEXT,                     -- 结构化故障签名 JSON
  last_blocking_count INTEGER,               -- 单调进展守卫
  status TEXT NOT NULL CHECK (status IN ('sketch','pending','in_progress','verifying','done','blocked_by_upstream','retired')),
  commit_sha TEXT,                           -- Git-First 对账锚点
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_units_run_status ON work_units(run_id, status, wave, seq);

-- 4. oracles: 可执行验收契约 + Red-Green 双回执 + 不可变裁判树证明态
CREATE TABLE oracles (
  oracle_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  req_ids_json TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('unit','integration','static','nongoal_guard','cross_exam')),
  argv_json TEXT NOT NULL,                   -- 严格 argv 数组，禁止 shell 拼串
  locked_test_paths_json TEXT NOT NULL DEFAULT '[]', -- 写防火墙锁定路径
  timeout_tier TEXT NOT NULL CHECK (timeout_tier IN ('fast_30s','integration_300s','heavy_600s')),
  red_receipt_sha TEXT,                      -- 契约先行红灯实证（豁免项为 NULL）
  proof_status TEXT NOT NULL CHECK (proof_status IN ('unverified','proven','stale_by_ripple','failed','retired')),
  v8_diff_coverage REAL,                     -- 新增生产代码覆盖率（非支持语言为 NULL）
  dirty_epoch INTEGER NOT NULL DEFAULT 0,    -- 最近一次受波及的工作树代次
  proven_epoch INTEGER,
  last_exit_code INTEGER,
  last_summary TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_oracles_run_status ON oracles(run_id, proof_status);

-- 5. dep_index: O(k) 倒排依赖索引（Oracle 受影响文件 & 可选 Spec 契约路径；退役时物理 DELETE）
CREATE TABLE dep_index (
  source_kind TEXT NOT NULL CHECK (source_kind IN ('oracle','spec')),
  source_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id, repo_path)
);
CREATE INDEX idx_dep_index_lookup ON dep_index(run_id, repo_path);

-- 6. events: 纯不可变飞行黑匣子审计日志（绝不承载可变业务状态或易失密钥）
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  unit_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('transition','amendment','checkpoint','firewall_block','verification','assessment','ruling','cost','recovery')),
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_events_run_seq ON events(run_id, seq);

-- 7. ledger_notes (+ FTS5 + 同步触发器): 跨会话架构决策、Ruling 先例与活体技术债台账
CREATE TABLE ledger_notes (
  note_id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision','debt','ruling_precedent')),
  scope_path TEXT NOT NULL,                  -- 'repo' | 目录/文件前缀
  title TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (length(summary) <= 400),
  ceiling TEXT,                              -- debt 上限说明，如 'max 800 LOC'
  trigger_predicate TEXT,                    -- debt 触发条件，如 'file_loc>800' / 'age_days>30'
  upgrade_plan TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','upgrade_due','retired')),
  updated_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE ledger_notes_fts USING fts5(
  title, scope_path, summary, content='ledger_notes', content_rowid='rowid'
);
CREATE TRIGGER ledger_notes_ai AFTER INSERT ON ledger_notes BEGIN
  INSERT INTO ledger_notes_fts(rowid, title, scope_path, summary)
  VALUES (new.rowid, new.title, new.scope_path, new.summary);
END;
CREATE TRIGGER ledger_notes_ad AFTER DELETE ON ledger_notes BEGIN
  INSERT INTO ledger_notes_fts(ledger_notes_fts, rowid, title, scope_path, summary)
  VALUES ('delete', old.rowid, old.title, old.scope_path, old.summary);
END;
CREATE TRIGGER ledger_notes_au AFTER UPDATE ON ledger_notes BEGIN
  INSERT INTO ledger_notes_fts(ledger_notes_fts, rowid, title, scope_path, summary)
  VALUES ('delete', old.rowid, old.title, old.scope_path, old.summary);
  INSERT INTO ledger_notes_fts(rowid, title, scope_path, summary)
  VALUES (new.rowid, new.title, new.scope_path, new.summary);
END;
```

### 5.2 极简 5 态有限状态机（5 States × 14 Exhaustive Transitions）

> 将 `CROSS_EXAMINING` 折叠为 `VERIFYING` 内的有序 Stage（`diff_guard → native_analyzers → judge_tree_oracles → optional_cross_exam → closeout_gate`），将 `CLOSED` 收敛为 `runs.outcome = 'completed'` 后归位 `IDLE`，死守 **5 态 14 条穷举迁移边**（零折叠、零死角）。

```text
                ┌─────────────────── all_invariants_closed (outcome=completed) ──────────────────┐
                │                                                                                │
  ┌──────────┐  │ start   ┌──────────┐ plan_locked ┌───────────┐ unit_ready ┌───────────┐        │
  │   IDLE   ├──┼────────►│ SCOPING  ├────────────►│ EXECUTING ├───────────►│ VERIFYING ├────────┘
  │ (T0/T1/  │◄─┴─cancel──┤(预研/澄清/│◄──amend─────┤(受控实现/  │◄──retry /──┤(守卫/裁判/ │
  │  已闭环)  │◄──abort─┐  │ 细化/修订)│◄──refine───┐│ 定向修复)  │   next_unit│ 评估/关单) │
  └──────────┘         │  └────┬─▲───┘            │└─────┬─▲───┘            └─────┬─────┘
                       │       │ │                │      │ │                      │
                       │  pause│ │resume_replan   └──────┼─┼──────────────────────┤ (refine_next_slice)
                       │       ▼ │                       │ │resume_exec           │
                       │  ┌──────┴───┐      pause_or_stop│ │     breaker_or_redline
                       └──┤  PAUSED  │◄──────────────────┘ │◄─────────────────────┘
                          │(安全急停/ ├─────────────────────┘
                          │ 人工裁决) │
                          └──────────┘
```

| # | 源状态 | 触发事件 | 目标状态 | 确定性机器守卫（Pure Guard） |
| --- | --- | --- | --- | --- |
| 1 | `IDLE` | `start_run` | `SCOPING` | `tier ∈ {2, 3}`，写入会话租约锁、`base_commit_sha` 与预算上限 |
| 2 | `SCOPING` | `cancel` | `IDLE` | 人类 `/berry cancel`，`outcome = 'cancelled'`，无未回滚脏变更 |
| 3 | `SCOPING` | `pause_scoping` | `PAUSED` | UltraCode 预研失败、澄清挂起超时、预算耗尽或 `/berry pause` |
| 4 | `SCOPING` | `plan_locked` | `EXECUTING` | 每个活跃 REQ/EDGE/CLAR 绑定 ≥ 1 Unit & ≥ 1 Oracle；T3 满足 `ultracode_clarified = 1`；当前 Slice `is_sketch = 0` 且覆盖 Sketch REQ 超集；Wave 0 无环 |
| 5 | `EXECUTING` | `amend_or_refine` | `SCOPING` | 收到 `/berry amend`（执行 `reconcileAmendment` 取消旧世代子代理）或下一 Slice `is_sketch = 1` |
| 6 | `EXECUTING` | `unit_ready` | `VERIFYING` | 当前单元有可验证 diff 或目标产物，无未决防火墙违规回滚 |
| 7 | `EXECUTING` | `pause_or_stop` | `PAUSED` | 触发预算/Token 天花板、时间天花板、物理红线或 `/berry pause` |
| 8 | `VERIFYING` | `retry_or_advance` | `EXECUTING` | ① 验证失败且 `retry_rung < 3`（记录结构化签名，递增至 R1/R2）；② 当前单元绿灯合入主干但仍有下一待办单元 |
| 9 | `VERIFYING` | `refine_next_slice` | `SCOPING` | 当前 Slice 评估通过且返回 `REFINE_NEXT_SLICE`（下一 Slice 为 `is_sketch = 1`） |
| 10 | `VERIFYING` | `breaker_or_redline` | `PAUSED` | R3 熔断（级联标记 DAG 下游为 `blocked_by_upstream`）、跨轮 `remediation_rounds` 达上限、`C5` 架构死锁或命中物理硬停红线 |
| 11 | `VERIFYING` | `all_invariants_closed` | `IDLE` | **五大不变量原子全绿**（T3 另须满足 `last_assess_epoch >= workspace_tree_epoch` 且 `last_assess_verdict = 'READY_FOR_100PCT_CLOSEOUT'`），置 `outcome = 'completed'` |
| 12 | `PAUSED` | `resume_exec` | `EXECUTING` | 人类输入裁决并执行 `/berry resume`，注入 `RecoveryBriefing` 热恢复执行 |
| 13 | `PAUSED` | `resume_replan` | `SCOPING` | 人类要求调整规划或执行 `/berry amend` 后恢复至 `SCOPING` |
| 14 | `PAUSED` | `abort` | `IDLE` | 人类执行 `/berry abort`，置 `outcome = 'aborted'`，释放租约锁与 `ctx.goals` |

### 5.3 上下文经济学：零思考税预算与 KV-Cache 友好法则

| 控制维度 | 刚性定版规则 | 为什么有效 |
| --- | --- | --- |
| **常驻 Prompt 预算** | - T0 / T1：**0 B**（`systemPrompt.context` 不注册内容）<br>- T2 / T3（强推理模型）：**≤ 120 tokens / 260 B** 纯数据态微胶囊（`run/rev/unit/req_progress/stale_or_due`）<br>- T2 / T3（标准模型）：**≤ 180 tokens / 420 B**（纯数据 + 1 句当前动作指针） | 彻底消灭 Ponytail 实证的 +38.7% 方法论说教思考税；按模型家族自动裁剪，零 JSON Patch 协议解析负担 |
| **工具面单向锁存** | T0/T1 = **0 工具**；进入 T2 锁存 **2 工具**（`berry_plan`, `berry_step`）；进入 T3 锁存 **3 工具**（增开 `berry_recall`），**Run 结束前绝不中途增删工具** | 规避 DSH `toolsChanged()` 写入新 `request/header` 导致上游 Prompt/Tools KV-Cache 全量击穿 |
| **KV-Cache 前缀保护** | **严禁使用 `surfaceOp: replace` 改写历史消息前缀**；不自造 `TodoUnitFold` 与 `Delta v1`。静态前缀 L0 + 当前 Slice 契约前缀 L1 跨同 Slice 的 Fresh Subagent 字节共享 | 消除与 DSH 原生 `compaction` 互相踩脚的风险；前缀 KV-Cache 命中率稳定 **≥ 85%** |
| **控制器 $O(1)$ 稳态** | T3 每个原子任务派发 **Fresh Subagent** 独立执行，仅向主控返回 ≤ 1KB 结构化结项回执；大输出直接复用 DSH 原生 `dsh-spill` / `tool-result-pruner`；上下文达 70% 或 `compaction/end` 后从 SQLite 毫秒重投影微胶囊 | 控制器上下文恒定低水位，第 100 轮与第 1 轮推理质量与响应延迟完全持平 |

---

## 六、DSH 原生集成契约（100% 实证校准版）

> 以下契约全部经本机 **DSH 0.2.2-rc.5**（内置 Node v24.21.0 / SQLite 3.53.4 + FTS5 + WAL）源码逐行核验，严格区分「已实证原生 API」与「能力探测/优雅降级路径」。

### 6.1 统一能力探测门面（`DshHostCapabilities`）

置于 `packages/dsh-host/src/capabilities.ts`，启动与运行期**严禁按版本号硬编码分支**，全部按特征探测：

| 能力领域 | 已实证 DSH 0.2.2-rc.5 原生 API | 探测方式 | 缺失/旧版/精简 Profile 优雅降级路径 |
| --- | --- | --- | --- |
| **核心必选底座** | `agents`、`tools`（`dsh-base` 全 Profile 必有） | 顶层 `export const inject = ['agents', 'tools']` | 无（DSH 最小公共子集，保障 Headless/ACP/CI/Real-Host 永不挂起死锁） |
| **Prompt 态势投影** | `ctx.systemPrompt.context({ name, order, interpolate: false, text })`（天然尊重 `suppressRuntimeContext`、自动排除 subagent、`compaction/end` 后重挂） | `ctx.inject(['systemPrompt'], ...)` | 若无 `systemPrompt` 服务，则通过 `berry_step` 返回值携带微胶囊状态行 |
| **写前物理防火墙** | `tools/pre-execute({ prepend: true })` 返回 `{ kind: 'deny', reason, info }` + 纯同步 `agent.ctx.tools.guard(exec => ...)` | 探测 `ctx.tools.guard` 是否为函数 | 缺 `tools.guard` 时仅保留 `tools/pre-execute({ prepend: true })` 返回 `{ kind: 'deny' }`（**严禁返回 `cancel`**） |
| **写后对账与波纹失效** | `tools/post-execute`（`await waterfall` 严格阻塞管线） | 探测管线事件支持；同步 `node:sqlite` `DatabaseSync` | 缺失 `tools/post-execute` 时，在 `tools/result` 同步栈帧内执行同步 Git 检查与 `DatabaseSync` 写库，并辅以写前惰性 Git 树对账 |
| **关单防绕过兜底** | `berry_step` 工具拒绝 + `tools/pre-execute` 拦截 `update_goal(complete)` + `agent/turn-stopping` 内受控 `agent.inject()` | `typeof agent.inject === 'function'` | 缺 `agent.inject` 时，仅依赖 `berry_step` 与 `update_goal` 拦截，并在下轮微胶囊标红未闭合缺口 |
| **动态工具锁存** | `tools.register(defineTool({ ..., output: { schema, render } }), { when })` | 实证必有 | 按 Run 档位单向锁存 `when` 谓词，Run 结束前不动态抖动 |
| **T3 长跑续跑驱动** | `ctx.goals`（`dsh-goal` + `dsh-goal-round-driver` 原生自动续轮） | `ctx.get('goals')` | 存在则**唯一复用 `ctx.goals`**（零双驱冲突）；缺失时降级启用内置轻量化 `agent.followup` 续跑驱动 |
| **子代理与防嵌套** | `ctx.subagents.startActivation({ ..., maxDepth, agentOptions: { provider, model } })` + `agent.session.header.cwd` | `ctx.inject(['subagents'], ...)`；探测 `provider.capabilities.depthLimit` | 优先用原生 `maxDepth` 封顶；只读审阅靠 `childId -> policy` 表 + `agent/created` 挂载同步 `tools.guard()`；调用 `restrict` 前必与 `view(agent).restrictableNames` 求非空交集；缺 `header.cwd` 时回退 `parentSession` 链 |
| **异构多模型探测** | `ctx.get('llm')` 查询已配置可用 provider/model 家族 | 探测已配置可用家族数 ≥ 2 且策略允许 | 单模型/单凭据环境自动降级为「同家族全新隔离上下文 + 强制对抗 Schema（含 `plan_mandated_defects`）」 |
| **Session 摘要投影** | `await ctx.sessionProjections.register({ key, stateVersion, stateSchema, init, apply, wire })` + `appendPluginRecord(session, 'plugin:dsh-berrycode:summary', snapshot)` | `ctx.inject(['sessionProjections'], ...)` | 缺失时跳过客户端实时摘要推送，完全退化为 `/berry status` 命令查询 SQLite |
| **前后端明细 RPC** | `ctx.inject(['connection'])` → `connection.fetch.register({ path: '/api/berrycode.v1', methods: ['POST'], requestBody: 'buffered', fetch })`（复用连接层自带 Host/Origin/Cookie 鉴权，**不强注 `webServer`**） | 探测 `connection.fetch?.register` | 降级至 `connection.rpc?.handle('/berrycode', ...)`；Headless 无 `connection` 时完全不挂载 RPC |
| **大输出落盘复用** | `ctx.get('spillStore')`（`saveText()`），兼容原生 `dsh-spill-policy`（12.5K tokens）与 `tool-result-pruner`（8K chars） | `ctx.get('spillStore')` | 识别已被原生 spill/pruner 处理的结果直接放行不二次改写；仅 Berrycode 自跑 Oracle 日志落盘 `.dsh/berrycode/logs/` |
| **Skills / Commands / Settings** | `ctx.inject(['skills'])`（唯一 `providerName: 'dsh-berrycode'`）；`ctx.inject(['commands'])`；`ctx.inject(['settings'])` | 全部作用域可选注入 | Headless / 无 `profileContext` 单测环境下不阻塞主插件激活，配置走默认值 |
| **费用与 Token 计量** | 订阅 `session/event` 的 LLM usage 事件（主控 + `subagents` 子会话用量聚合）并读取用户可选价目配置 | 探测 usage 事件字段及价格表是否就绪 | 无价格表时自动以 `runs.spent_tokens` 记账，将 `--budget <usd>` 降级为软提示或显式 `--max-tokens` 预算上限（详见 [dsh-host/design.md](../.agents/plans/dsh-host/design.md)） |
| **SQLite 运行时** | Node 24/22 内置 `await import('node:sqlite')`（`DatabaseSync` + `WAL` + `FTS5`） | 延迟动态导入 | DSH 进程内 100% 原生可用；独立外部 CLI 遇旧版系统 Node（<22.5）自动降级为无库纯静态检查模式 |

### 6.2 Cordis Bundle、UI Slot 装配与 HMR 保活规约

1. **多 Profile 渐进装配（`packages/dsh-host/src/index.ts`）**：
   - 顶层仅导出 `export const inject = ['agents', 'tools']` 与 `export const provide = ['berrycode']`。
   - 外围能力全用独立 `ctx.inject([...], subCtx => ...)` 块按 Profile 自动生效——Headless / ACP / 嵌入式单测毫秒激活、零 UI/Web 依赖加载。
2. **Client Bundle 真实依赖与容错 Slot 挂载**：
   - 在 `package.json` 的 `dsh.client.inject` 显式声明真实前端服务（`@deepseek-ai/dsh-client-connection`、`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-sidebar-right`、`@deepseek-ai/dsh-client-ui-layout`、`@deepseek-ai/dsh-client-ui-plugin-manager`）。
   - v1.0 挂载两个轻量高价值 Slot（均经 `ctx.get(...)` 探测，缺则跳过）：
     - `conversation.input.dock`：仅在 T2/T3 活跃时渲染单行紧凑胶囊（档位、REQ 覆盖进度、验证状态、一键暂停/回滚）；T0/T1 **严格零渲染**。
     - `sidebar.right.pane.tab`：轻量精简状态抽屉（需求覆盖矩阵、最近验证/审计记录、Checkpoint 回滚列表；重型多曲线四象限驾驶舱下沉为独立可选插件 `dsh-berrycode-cockpit`）。
   - Client 侧 CSS 注入在 `apply()` 中幂等执行，并于首行 `ctx.effect` 注册卸载清理；严禁复制 `insert` 块到 profile 级 `cordis.patch.yml`。
3. **HMR 热替换保活（`SessionLifecycleRetainer`）**：
   - 监听 `internal/plugin`，利用 `fiber.uid !== null || !ctx.registry.has(callback)` 区分 `'replacement'`（热重载）与 `'removal'`（真正卸载）。
   - `'replacement'` 期间通过 `globalThis[Symbol.for('berrycode.dsh.retention.v1')]` 保活在途子代理 `AbortController`、预热 Worktree 槽位句柄与 `childId -> policy` 映射；仅 `'removal'` 时中止在途任务并释放 SQLite 与槽位资源。

---

## 七、四档渐进开发体验（DX）与超长自主运行全链路流程

### 7.1 四档渐进执行矩阵（Four-Gear Zero-Ghost Progressive DX）

| 档位 | 典型场景 | 确定性触发条件 | 状态机与落盘 | 常驻 Prompt | 暴露工具（锁存） | 启用护栏与体验 |
| --- | --- | --- | --- | ---: | ---: | --- |
| **T0: Ghost Chat**<br>（真隐身问答） | 解释代码、架构讨论、代码阅读 | 无活跃 Run + 只读/问答意图 | `IDLE`；**不建 SQLite、不写盘** | **0 B** | **0** | 零拦截、零 Dock、零附加延迟（P99 **< 1.0ms**），与原生 DSH 完全一致 |
| **T1: Silent Fast-Path**<br>（局部小改） | 修小 Bug、改 1–3 文件（< 5m） | 无活跃 Run + 局部编辑 | `IDLE`；不建 Run、不建 Worktree | **0 B** | **0** | 仅启用 2 条零误报底线（禁写 `.dsh/berrycode/**` + 不可逆数据销毁确认）；写后若显式触发异常风险仅给单行提示，**零问卷、零弹窗仪式** |
| **T2: Deep-Track**<br>（受控功能闭环） | 跨多文件新功能、中大型重构（15m–2h） | `/berry <需求>` | 5 态 FSM + SQLite + Git 快照 | **≤ 260 B**（推理）<br>**≤ 420 B**（标准） | **2**<br>(`berry_plan`, `berry_step`) | 启用完整 I1–I5 核心闭环（需求-证明矩阵、4 条写前红线 + Post-Bash 对账、Diff Guard + 原生静态分析、Red-Green + 不可变裁判树 + V8 覆盖率、按需 `/berry review`）；Dock 显示单行状态条；启动仪式 **< 3 秒** |
| **T3: UltraCode Mode**<br>（旗舰 100% 全自动） | 10 万+ LOC 大型特性迁移、50+ 原子任务、零妥协 100% 交付 | `/berry ultracode <目标> [--budget <usd>] [--hours <n>]`<br>（别名 `/ultracode`、`/berry marathon`） | 5 态 FSM + `ctx.goals` + 原生 `workflow` 门禁 + Fresh Subagent + 预热槽位/整合门 | **≤ 260 B**（推理）<br>**≤ 420 B**（标准） | **3**<br>(增开 `berry_recall`) | 满血旗舰闭环：① 前置 `Pre-Flight Discovery Workflow` 深研 → 仅对阻塞歧义**一次性批量澄清**（零歧义直通）；② 100% 全自动研发（Wave 0 契约前置、Single-Writer 整合门、3 阶梯修复 + DAG 级联阻塞、崩溃 <10s 续跑）；③ **每次进度评估与最终关单强制经由原生 `workflow` 工具多视角独立评估**（宿主被动验回执，物理不可绕过）。详见 [`ULTRACODE_SPEC.md`](./ULTRACODE_SPEC.md) |

**人类单动词命令面（极简、零黑话）**：
- `/berry <需求>` → 启动 T2 Deep-Track
- `/berry ultracode <目标> [--budget <usd>] [--hours <n>]`（别名 `/ultracode`、`/berry marathon`）→ 启动 **T3 UltraCode 旗舰全自动模式**（深度 Workflow 分析 → 一次性澄清 → 100% 全自动研发 → 每次进度评估强制走 Workflow）
- `/berry assess` → 强制发起一次多视角只读 **Progress Assessment Workflow** 对当前真实进度做 100% 定量核验
- `/berry amend <新要求>` → 显式触发 `reconcileAmendment` 原子图修订（普通对话无需此命令，直接自然插话即可 `steering`）
- `/berry status` → 0 LLM Token、~50ms 瞬查 REQ 覆盖、预算、最近绿灯与债项
- `/berry review` → 独立运行 Diff Guard + 原生静态分析 + 隔离对抗质询
- `/berry pause | resume | cancel | abort | rollback [ref]` → 人工急停、热接续、取消规划、中止 Run 或毫秒级无痕回滚
- `/berry selftest` → 零活树读写合成夹具自检（检测器变哑即红）
- `/berry ablate [on|off]` → 一键消融开关（A/B 评测与 CI 回归专用）

### 7.2 UltraCode 20 小时无人值守大型项目全链路运转图

```text
  [人类输入 /berry ultracode "重构认证与计费模块" --budget 40 --hours 20]
                                    │
                                    ▼ (锁存 3 工具，创建 ctx.goals，进入 SCOPING)
┌───────────────────────────────────────────────────────────────────────────┐
│ Phase A: SCOPING (深度 Workflow 预研 → 一次性澄清 → 需求锁盘)                │
│  1. 强制运行 Pre-Flight Discovery Workflow (3 路并行：架构测绘/边界拆解/分诊) │
│  2. 若存在阻塞歧义 → 一次性 ask_user_question 批量澄清 → 写 CLAR-* 锁定     │
│     若零阻塞歧义   → 零打扰直接锁盘 (ultracode_clarified = 1)               │
│  3. S01 拆 Wave 0 (共享类型/接口契约) + Wave 1..k；S02+ Sketch；预置 Oracle  │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │ plan_locked
                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Phase B: EXECUTING (O(1) 主控 + Fresh Subagent 流水线)                     │
│  ┌─ 派发前：Git Plumbing 写隐式快照 refs/berrycode/checkpoints/<run>/<seq> │
│  ├─ 派发子代理：ctx.subagents.startActivation(maxDepth=parent+1)           │
│  │    · 共享 L0/L1 KV 前缀，绑定 objective_revision，禁止嵌套递归           │
│  ├─ 执行期物理防线：                                                        │
│  │    · write/edit → tools/pre-execute(deny) + sync tools.guard (4 条红线) │
│  │    · bash       → 写前记 preTreeSha → tools/post-execute Git 真理对账    │
│  │                    (越界物理回滚 + 递增 epoch + dep_index 波纹失效)      │
│  └─ 子代理返回 ≤1KB 结构化结项回执（大输出走原生 dsh-spill），主控保持 O(1)   │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │ unit_ready
                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Phase C: VERIFYING (6-Rung 逐级证伪 + 整合门 + 强制 Workflow 进度评估)      │
│  Rung 1: <100ms Diff-Hunk 守卫 (Patch-Shape/安全红线/环境后门/断言弱化)     │
│  Rung 2: 仓内原生增量分析 (tsc/oxlint/biome/ruff/clippy) + 可选边界契约      │
│  Rung 3: Delete-Pass 退役残余引用检查                                       │
│  Rung 4-5: 不可变裁判树实跑 Oracle (基线+已批测试+生产Diff) + V8 Diff 覆盖率 │
│  Integration Gate: rebase onto HEAD → 增量验证 → fast-forward + Git Trailer│
│  ★ Mandatory Workflow Assessment Gate (Slice/周期/修订/恢复/终审必经):      │
│    强制调原生 workflow 并发 3 路只读审计 (100%需求对账×证据真伪×架构健康)   │
│    宿主 tools/post-execute 被动记账 last_assess_epoch，缺回执物理禁关单      │
└───────┬───────────────────────────┬──────────────────────────┬────────────┘
        │ 失败或评估含缺口           │ 绿灯合入 & 仍有下个单元   │ 评估确认 100% 全绿
        ▼                           ▼                          ▼
  [回 EXECUTING / 注入补救任务]  [ctx.goals 驱动下一轮]      [outcome=completed]
  (R3 熔断 → PAUSED +        (达 70% 上下文 → 宿主重投影  (归位 IDLE +
   下游标 blocked_by_upstream) 微胶囊；全程无损续跑)        释放 ctx.goals)

═══════════════ 异常与人类介入异步通道（随时响应，永不脑裂） ═════════════════
  · 人类普通插话     ──► 默认轻量 steering 注入下一步（零冻结、零摩擦）
  · 人类 /berry amend──► reconcileAmendment 原子事务 + AbortController 取消旧世代子代理 + 强制影响评估 Workflow
  · 宿主机 SIGKILL   ──► 重启清死 PID .git/*.lock → Git-First Trailer 对账前滚/重置 (<10s) → 恢复评估 Workflow
  · 预算/物理红线    ──► ctx.goals.pause() + 进入 PAUSED + 输出 1 页精准现场决策简报
```

---

## 八、清晰工程目录结构与 4 阶段工程落地路线图

### 8.1 工程目录结构（Monorepo，100% TypeScript，总生产代码 ≤ 7,500 LOC）

```text
dsh-berrycode/
├── package.json                        # pnpm workspaces + 最小 peerDependencies (UI peers optional)
├── cordis.patch.yml                    # 极简 Cordis Bundle 声明（仅挂载主插件）
├── tsconfig.base.json
├── tsdown.config.ts / tsdown.client.config.ts
├── AGENTS.md                           # Curia 2.6 工作区规则（CLAUDE.md 为符号链接桥）
├── .agents/                            # Curia 过程文档根（plans / research / notes / skills / archive / tools）
│   └── research/2026-11-28-benchmark-tools-and-dsh-source-survey.md
├── docs/                               # Curia 现行标准与外部事实根
│   ├── ARCHITECTURE.md                 # 本架构白皮书（Type: standard, v1.1.0）
│   └── ULTRACODE_SPEC.md               # T3 UltraCode 模式与强制 Workflow 评估协议规范（Type: standard, v1.1.0）
├── packages/
│   ├── core/                           # 【Layer 0】@berrycode/core (≤ 1,800 LOC, 0 Node/DSH 依赖)
│   │   ├── src/types.ts                #   领域值对象、RunTier/RunState、ModelProfile、StructuredFailureSig
│   │   ├── src/fsm.ts                  #   5 态 14 边纯函数状态机 + 迁移守卫
│   │   ├── src/coverage-graph.ts       #   REQ/EDGE/NG -> Unit -> Oracle 覆盖图 + reconcileAmendment
│   │   ├── src/classifier.ts           #   T0-T3 分档 + 模型感知微胶囊编译器 (≤260/420B)
│   │   ├── src/firewall.ts             #   4 条零误报写前红线纯规则 + 3 阶梯故障归约器
│   │   └── src/ports.ts                #   StateStore / WorkspaceGit / Verification / Extension Ports
│   ├── engines/                        # 【Layer 1】@berrycode/engines (≤ 2,700 LOC, 0 DSH 依赖)
│   │   ├── src/sqlite-store.ts         #   6+1 强类型表 + FTS5 同步触发器 + 会话锁 (延迟 import node:sqlite)
│   │   ├── src/git-workspace.ts        #   Plumbing 快照 / 临时 GIT_INDEX_FILE Post-Bash 对账 / 预热槽位池 / 整合门 / Trailer 恢复
│   │   ├── src/diff-guard.ts           #   <100ms Diff-Hunk Patch-Shape / 安全红线 / 后门 / 断言弱化守卫
│   │   ├── src/native-analyzers.ts     #   仓内原生工具链适配 + Curia check-docs/取代链感知 + opt-in arch-manifest
│   │   ├── src/judge-runner.ts         #   不可变裁判树 Oracle 执行器 + 0 用例空集必红 + 覆盖率采集/降级
│   │   └── src/selftest.ts             #   合成好/坏夹具子进程自检器 (检测器变哑即红)
│   ├── dsh-host/                       # 【Layer 2】dsh-berrycode (≤ 2,000 LOC, 唯一触达 Cordis/DSH)
│   │   ├── src/index.ts                #   顶层 inject=['agents','tools'], provide=['berrycode'] + 作用域挂载
│   │   ├── src/capabilities.ts         #   DshHostCapabilities 统一能力探测与降级门面
│   │   ├── src/service.ts              #   ~150 LOC Cordis 原生扩展注册服务 (Guard/Verifier/Analyzer)
│   │   ├── src/tools.ts                #   ≤3 个单向锁存 Zod 工具 (berry_plan / berry_step / berry_recall)
│   │   ├── src/commands.ts             #   /berry 单动词命令面
│   │   ├── src/projection-rpc.ts       #   sessionProjections + appendPluginRecord + /api/berrycode.v1
│   │   └── src/bridges/
│   │       ├── prompt-context.ts       #   ctx.systemPrompt.context 抗压缩微胶囊投影 (排除 subagent)
│   │       ├── firewall-post-exec.ts   #   tools/pre-execute(deny) + sync tools.guard + tools/post-execute Git 对账
│   │       ├── stop-gate.ts            #   update_goal(complete) 拦截 + agent/turn-stopping 受控兜底
│   │       ├── workflow-assess-gate.ts #   UltraCode 强制 workflow 预研/评估回执记账与物理防绕过
│   │       ├── goal-subagent.ts        #   ctx.goals 唯一续跑 + Fresh Subagent (maxDepth + childId policy)
│   │       └── hmr-retainer.ts         #   internal/plugin replacement vs removal 资源保活
│   ├── client/                         # 【Layer 3a】纯浏览器极简前端 (≤ 600 LOC, 零 Node 依赖)
│   │   └── src/index.tsx               #   单行 Dock 胶囊 (T0/T1 零渲染) + 右侧栏精简状态抽屉
│   └── cli/                            # 【Layer 3b】opt-in CLI (≤ 400 LOC, 绝不自动改 git hooks)
│       └── src/bin.ts                  #   berrycode check / status / debt / rollback / selftest
├── skills/                             # 严格 ≤ 4 个按需正向配方 Skill (每份 ≤ 120 行, 零常驻元技能)
│   ├── berry-scope/SKILL.md            #   需求拆解、Wave 0 规划与 UltraCode 预研/一次性澄清协议
│   ├── berry-execute/SKILL.md          #   受控实现、6 级阶梯与 Red-Green 纪律
│   ├── berry-review/SKILL.md           #   双轨正交评审与 UltraCode 3 路强制进度评估协议
│   └── berry-debug/SKILL.md            #   7 层上钻、Patch-Shape 诊断与 3 阶梯自救
└── evals/                              # Ponytail 式端到端 A/B 消融基准套件 + 依赖方向/金丝雀 CI 门禁（不计入核心 7,500 LOC）
    ├── arch-boundaries.test.ts         #   CI 强制校验 Layer 0->∅, Layer 1->Layer 0, Client 零 Node import
    ├── invariants-canary.test.ts       #   金丝雀红线短语与 Prompt 字节预算硬门禁
    └── ablation-suite/                 #   10-20 跨仓真实任务 A/B 评测 (Token / 通过率 / 安全红线 / 假阳性)
```

### 8.2 四阶段工程落地路线图（核心生产源码严格 ≤ 7,500 LOC；`evals/` 与可选扩展包独立计账）

| 阶段 | 核心生产代码预算 | 核心交付物 | 硬性验收门禁（不绿不进入下一阶段） |
| --- | ---: | --- | --- |
| **M0：纯内核与契约骨架** | ~1,800 LOC | Monorepo 脚手架 + `@berrycode/core`（5 态 14 边 FSM、覆盖图、`reconcileAmendment`、T0–T3 分档与微胶囊编译、4 红线纯规则、3 阶梯故障归约、Outbound Ports）+ CI 依赖方向 AST 门禁 | 100% 离线毫秒单测覆盖全部 14 条迁移边与异常分支；Layer 0 严格零 Node I/O / 零 `@deepseek-ai/*` import |
| **M1：最小闭环引擎 + DSH MVP（T0–T2）** | ~2,700 LOC | `@berrycode/engines`（6+1 表 `sqlite-store` + FTS5 触发器 + 会话锁、临时 `GIT_INDEX_FILE` Post-Bash 真理对账、`diff-guard`、`native-analyzers` 含 Curia `check-docs`、`judge-runner` 不可变裁判树 + 0 用例必红 + 覆盖率降级、`selftest`）+ `dsh-host`（`DshHostCapabilities`、2 工具单向锁存、4 红线拦截、`/berry`、HMR 保活） | 实装本机 DSH 0.2.2-rc.5 隔离 Profile：`T0/T1` 严格 **0 B / P99 < 1.0ms**；真实拦下 `bash` 偷改锁定测试、`process.env.VITEST` 后门、0 用例假绿、`update_goal(complete)` 绕过；`selftest` 全绿 |
| **M2：UltraCode 旗舰全自动引擎（T3）** | ~2,400 LOC | `ctx.goals` 唯一续跑集成 + `Pre-Flight Discovery Workflow` & 一次性澄清门禁 + `workflow-assess-gate`（6 检查点强制原生 `workflow` 回执防绕过、A2 周期持久化、跨轮 `maxRemediationRounds` 熔断、后台 `workflow` 捕获、Curia 取代链感知）+ Fresh Subagent 调度（`maxDepth` + `childId -> policy` 同步 `tools.guard`）+ 固定预热 Worktree 槽位池（≤ 2）+ Single-Writer 整合门 + 3 阶梯修复 & DAG 级联 `blocked_by_upstream` + Git-First 崩溃恢复 + 跨家族/隔离对抗质询 + FTS5 活体台账 + 极简 Client Dock/侧边栏 | 实测 `/berry ultracode` 完整走通「深度 Workflow 调研 → 一次性澄清 → 15+ 原子任务 100% 闭环 → 周期/Slice/终审强制 Workflow 进度评估」；验证无最新 `workflow` 评估回执时物理禁止关单；中途模拟 `SIGKILL`、连续 `compaction` 与 `/berry amend` 均在 **< 10s** 内零丢状态无损续跑 |
| **M3：端到端消融基准与 CLI / 扩展生态** | ~600 LOC | `packages/cli`（`check / status / debt / rollback / selftest`）+ `/berry ablate` + 10–20 任务跨仓实测基准（覆盖 DeepSeek / Claude / Gemini 推理模型）+ 官方独立可选扩展包示范（`dsh-berrycode-mutator`、`dsh-berrycode-cockpit`、`dsh-berrycode-parallel`，独立计账不占核心 7,500 LOC） | 通过全部 4 条发版红线：T0/T1 额外 Token = **0**、T2/T3 总 Token 增幅 **≤ +10%**、安全红线 **100%**、假阳性 **< 2%**、启动仪式 **< 3s** |
