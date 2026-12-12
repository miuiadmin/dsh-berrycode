# 《`dsh-berrycode` 终极架构白皮书（v3.0.1）》

Type: standard
Status: current
Updated: 2026-12-05
Version: 3.0.1

> **修订状态**：`v3.0.1` 只做事实性对齐，无契约变化，故升 PATCH：写清取证打开（`forensic`）不做开启期核验、其哨兵输出不表示已核验；把 R13/R14 机制（`state.db.owner` 所有权凭据、`renewRunLease` 续约、闭包 `UNRESOLVED:` 与 build 产物重锁）补入 §5；`≤ 7,500 LOC` 标注为 v1.x 物理行数口径。
> **版本状态**：`v3.0.0` 在 `v2.4.0` 基础上引入 [T2/T3 分层澄清与锁盘](#54-分层澄清与锁盘)。当前目标修订必须有宿主核验的关闭回执，首次锁盘成功后才启动 T3 自动续跑；这是工具和生命周期契约变化，故升 MAJOR。
>
> **上一版**：`v2.4.0`（在 `v2.3.0` 基础上新增 §7.3「已接受的边界」——把 2.0 收口矩阵中全部 ACCEPT 残余作为用户面合约一次性告知，登记 v2.0.16 新增配置 `allowRepoWideLeases`（默认 `false`，仓库级 glob 写域默认阻断）与诚实子代理账本下 T2 ≤ +10% / T3 ≤ +20% 分档消融红线（保留全阶段 2 路正交审计）；并对齐 v2.0.17（R9：生命周期与 W113–W115 修复、跨 ESM HMR 状态保留、Shell R1 通配与 `workdir=$HOME` 收紧、`client`/`extensions`/`skills` 收口、惰性 `baseInodes` 性能修复）与 v2.0.18（R10：惰性 `baseInodes` `.M`/`.A`/`RM` 排外与 `incomplete` 失败关闭、`GitWorkspaceEngine` HMR 保活、未细化 `is_sketch` 关单不变量、`lock_plan` 单调防篡改、`coverage-diff` 与 `arch-fitness` 加固、CLI `--reanchor`/`migrate` 守卫）既有实现状态（无新增用户面契约，保持 `v2.4.0`）；兼容新增，故升 MINOR；`v2.3.0` 在 `v2.2.0` 基础上写入 v2.0.7 已发版的 R6 机制——`tools/execute` 钩子顺序无关的执行身份锁、插件配置按 Run 世代钉死、审计子代理创建时刻的待派发只读标记、`lock_plan` 路径与行为型 argv 规范化、lock 期空心测试守卫、`berry_recall` FTS5 净化与降级扫描，以及 v2.0.8+（v2.0.16 起随版现行）已发版的旧 git（< 2.40）回滚属性门回退——其中「配置变更须新 Run 才生效」「`lock_plan` 新增拒绝形态」为用户可见的行为变化，故升 MINOR；`v2.2.0` 曾写入 v2.0.6 已发版的 R5 机制——租约 owner 进程身份与守护时钟、治理/提示词文件 R1 保护、`submit_unit` 对账取证、MCP 写闸、调度型脱离闸、不可信围栏中和、导出加固与 `--overwrite`、`status` 待撤销块；`v2.1.0` 曾把 2.0.x 补丁已落地的机制如实写入——`state.db.anchor` 回滚锚、`berrycode rollback --reanchor`、逃逸符号链接门、C5 三阈值与回执 `failedTestIds`——全部为兼容新增，故升 MINOR；在 v1.2.0 基础上经两轮真机 DSH `0.2.2-rc.5` 源码对抗与 M4–M7 实施验收升版，唯一权威架构标准；决策因果见 `2026-12-02-architecture-v2-zero-trust-dsh-native.md`）
> **系统定位**：面向 DeepSeek Harness（DSH）的**原生进程内零信任工程自治控制面微内核**
> **核心预算**：**5 态 14 边 FSM × 6+1 强类型仓外 SQLite 表（Schema v2）× ≤ 3 按需锁存工具 × ≤ 4 按需 Skill（零安全托底职责）× 四维 AST 代码健康门禁（取代压缩式物理 LOC 硬卡）× T0/T1 严格 0 B 隐身**
> **适用边界**：从 10 秒日常问答（零感知）到 10 万+ LOC Monorepo、50+ 原子任务、20 小时+ 无人值守超长开发（**100% 不遗漏、不走偏、不屎山、架构优秀、可持续发展**，崩溃 < 10s 无损续跑）

---

## 一、核心理念、机制冻结闸门与七大标杆总览

### 1.1 五大第一性原则与 v1.2.0 机制冻结五道闸门

1. **真极简，非折叠式伪极简**：凡仓内成熟工具链（`tsc`/`oxlint`/`biome`/`eslint`/`ruff`/`cargo clippy`）与 DSH 原语（`ctx.goals`、`ctx.subagents`、`workflowEngine`、`dsh-token-meter`、`dsh-spill`、`compaction`、`Cordis`）已达工业级的部分，一律薄适配复用，零重复造轮子。
2. **信任锚点必须物理不可绕过**：唯一信任根 = **仓外宿主独占 SQLite（`$DSH_HOME/berrycode/repos/<hash>/` + RAM `data_version` 哨兵 fail-closed）+ 全非只读工具 O(dirty) 对账 + 加固 Git 控制面 + 传递式测试底座闭包原地验证 + 宿主直调 `workflowEngine` 四重物理证明**。
3. **零思考税是端到端成本指标**：写前物理拦截死守 **4 条零误报硬红线（R1–R4）**；T2/T3 默认全模型统一输出 **≤ 260 B 纯数据态微胶囊**（可选 verbose ≤ 420 B）；关键评估分层去噪，长跑综合成本受风险分级动态模型路由保护。
4. **先稳串行，并发外置**：核心单工作树串行主路径砍掉极脆的裁判 Worktree 与并发槽位池，专注 100% 精确验证与极速推进；微变异校验与多槽并发外置为两大可选扩展包（`dsh-berrycode-mutator`、`dsh-berrycode-parallel`；v2.0 已退场无 UI 占位的 `cockpit` 壳）。
5. **正向无摩擦 DX，绝不绑架人类**：绝不篡改仓库 `.git/hooks/pre-commit` 或 `.gitignore`；Run 期间人类普通插话默认走轻量 `steering` 热生效；`arch-manifest.yaml` 与 `.berrycode/specs/` 缺省零配置静默。

**v1.2.0 Curia 机制冻结五道闸门（后续演进铁律）**：① 硬预算红线（5 态、6+1 表、≤3 工具、≤4 Skill；`≤ 7,500 LOC` 是 v1.x 物理行数红线，v2.0.0 起由 §8.1 四维代码健康门禁取代）只减不破；② 实证触发律（只在真实漏检或流程税过高时动机制，拒绝「还能更好」式加码）；③ 以简代脆置换律（新增机制须先清理被替代旧机制）；④ 物理确定性优先律（凡能用运行时/静态确定性验证的绝不靠堆 Prompt）；⑤ 一事实一归属 + 消融门禁（No Positive Delta, No Ship）。

### 1.2 博览众长 × 人无我有 × 人有我强总览矩阵

| 标杆工具 | 我们【取什么】 | 我们【弃什么】 | 我们【超越什么】 |
| --- | --- | --- | --- |
| **[Aegis](https://github.com/GanyuanRan/Aegis)** (v2.16.0) | 写时权威边界、Patch-Shape 反绕过、Design Defect vs Drift | 10.6KB 常驻规则、23 Skill、`agent.inject` 幽灵步、纯软约束 | 进程内 4 红线 + 全非只读工具 O(dirty) 对账与物理回滚，T0/T1 严格 0 B |
| **[Superpowers](https://github.com/obra/superpowers)** (v7.0.2) | Fresh Subagent 隔离、Red-Green 纪律、`plan_mandated_defects`、不廉价化判断 | 15 仪式 Skill、纯对话无账本、同源多轮盲审 | 风险分级模型路由 + 传递测试闭包原地实跑 + 宿主直调 `workflowEngine` 四重物理证明 |
| **[Ponytail](https://github.com/0xForked/ponytail)** (v4) | 6 阶梯安全底线、推理模型思考税实证法、端到端消融门禁 | 无跨任务状态机与长程自治调度 | CI 全链路 Token + 安全 100% + 假阳性 < 2% 发版红线，零思考税支撑 20h+ 自治 |
| **[Trellis](https://github.com/mindfold-ai/Trellis)** (v0.6+) | 简洁 Code-Spec 思路、DSH 会话标识优先意识 | 38.5KB 常驻指令、强制冷启动税、每步提交 Spec 阻断 | 零配置冷启动 + 零 LLM 上下文预热与 Living Reuse Catalog + FTS5 强类型活体债台账 |
| **[GSD-2](https://github.com/gsd-build/gsd-2)** (v3.0.0) | Sketch-Then-Refine 渐进规划、崩溃取证、预算护栏 | 177K LOC 巨石、18 Phase × 29 规则、自造 Harness、核心多 Worktree 同步债 | `≤ 7,500 LOC` 是 v1.x 物理行数红线，v2.0.0 起由 §8.1 四维代码健康门禁取代；直插 DSH 进程内，复用 `ctx.goals`/`subagents`/`tokenMeter`/`dsh-spill` |
| **[LoopX](https://github.com/loopx-project/loopx)** (2.0) | Owner-Pinned Oracle 思想、失败去重与长跑可观测性 | 990 文件 Py+TS 双语债、70+ 字段超级表、25s 硬超时、自造双层折叠 | 100% 纯 TS 仓外防篡改微内核 + 3 桶 Flaky 鉴伪 + 原子 `reconcileAmendment` |
| **[Curia MD](https://github.com/miuiadmin/curia-md)** (v2.7) | 两根文档治理、`Superseded-by` 取代链、`--health`/`--links-to` 只读诊断、反易变计数双写、空集必红、机制冻结 | 纯静态文档范畴（无运行态执行控制） | 17 腿 `berrycode selftest` 防守卫变哑、机器报告 0 用例必红、原生识别取代链与 `check-docs.mjs` |

---

## 二、两轮红队对抗裁决摘要

- **一轮三路红队裁决（`D-01`–`D-18`，v1.0.0）**：确立 5 态 FSM、6+1 单职责 SQLite 表、4 条写前零误报红线、砍掉内存 HMAC / `TodoUnitFold` / 自研多语言解析器 / 强制 git hook，并对齐 DSH 0.2.2-rc.5 顶层最小 `inject = ['agents', 'tools']` 与 `provide = ['berrycode']`。
- **二轮五路审计与终审复验裁决（`D-19`–`D-25`，v1.2.0，完整实测证据见 `2026-11-28-v1-2-adversarial-audit.md` 与 `2026-11-28-architecture-v1-2-resilience-upgrade.md`）**：
  - **D-19（仓外控制面 + RAM 哨兵 fail-closed）**：废除仓内 `.dsh/berrycode/state.db` 与 `.git/info/exclude`，迁至仓外 `$DSH_HOME/berrycode/repos/<hash>/`；严禁跨 `await` 持有同步 SQLite 写锁，改以极短同步事务 + RAM `(ino, PRAGMA data_version, criticalTableSha256)` 哨兵失配即 fail-closed `PAUSED(CONTROL_PLANE_TAMPERED)` + `PRAGMA user_version` 在线迁移器。
  - **D-20（O(dirty) 全非只读工具对账 + 加固 Git）**：废弃 10 万文件阻塞 5–45s 的全仓临时 `GIT_INDEX_FILE` + `git add -A`，改为 `tools/execute` around-dispatch 登记 `exec.token`（禁 `!result.isError` 跳过）+ `git --no-optional-locks status --porcelain=v2 -z` 选择性预镜像（引擎开销 O(dirty)+O(index)，大仓总延迟由 `git status` 的 O(tracked) lstat 扫描主导，延迟预算见 §4.2）+ `execHardenedGit()` + POSIX 硬链接 `nlink === 1` + 持久化 PTY/MCP 纳管。
  - **D-21（传递测试闭包原地验证）**：砍掉 Task 2+ 冲突且 pnpm 逃逸的核心独立裁判 Worktree 与并发槽位池（留 `WorkspaceSlotPort` 给可选 `dsh-berrycode-parallel`），改为传递式测试底座闭包冻结 + `argv` 白名单 + JSON/JUnit 机器报告 + Build-Before-Test + `bind(0)`/`pgid` 回收 + 统一 V8/LCOV 回填 `dep_index`。
  - **D-22（宿主直调 `workflowEngine.start()`）**：彻底封死模型自传 3 行傀儡脚本绕过 UltraCode 门禁；`berry_step(assess)` 与 `berry_plan(preflight)` 宿主内直调原生 `workflowEngine.start()` 同步拿回执，砍掉后台 `job_output`/正则剥壳双通道；合并 Cross-Exam，A1/A5/A6 走同步 LLM、A2/A3/A4 默认走 `<50ms` 0-Token 确定性门。
  - **D-23（DSH 0.2.2-rc.5 API 精准校准）**：Preset 工具按 `agent` 动态调用 `ctx.tools.get(name, agent)`；技能挂载改用 `skillCtx.plugin(skillFilesystem, ...)`（无 `applyFilesystemProvider`）；单一全局 `session/event` 采四互斥桶与 `job/settled`；复用原生 `dsh-token-meter` 与 `llm.listModels(provider)`；自包含打包收口于 `packages/dsh-host/`；`amend` 改人类独占内存令牌。
  - **D-24（大仓战力升维）**：新增 3 桶 Flaky 鉴伪、`context-prewarmer` + L1 冻结 Living Reuse Catalog、`model-router` 风险分级路由、`flight-exporter` 仓外战报与一键 `--curia` 导出、敏感凭据并入 R1、12 腿 `selftest`。
  - **D-25（去重瘦身）**：外置侧栏抽屉与 `/api/berrycode.v1` 至可选 `dsh-berrycode-cockpit`（v2.0.0 已退场），核心前端仅留 `conversation.input.dock`（≤ 250 LOC）；翻 `plans/ultracode/design.md` 为 `superseded` 归并协议至 `ULTRACODE_SPEC.md`、代码实现至 `dsh-host/design.md`；初版核心设计预算净收拢至 **≤ 7,200 LOC**（该预算与 `≤ 7,500 LOC` 硬红线均为 v1.x 物理行数口径，v2.0.0 起由 §8.1 四维代码健康门禁取代）。

---

## 三、优雅微内核与四层严格解耦架构

### 3.1 四层六边形微内核拓扑（核心生产源码受 §8.1 四维代码健康门禁约束）

```text
┌───────────────────────────────────────────────────────────────────────────────────────┐
│   Layer 3: Progressive DX Surface (skills/ ≤4 | client ≤250 | cli ≤450 LOC)           │
│  [skills/ ≤4 按需技能]     [client/ 单行 Dock 胶囊]           [cli/ opt-in CLI]        │
│  仅消费 SessionProjection；零 Node 依赖；Headless 零加载；严格只留单行 Dock 胶囊            │
└──────────────────────────────────────────┬────────────────────────────────────────────┘
                                           │
┌──────────────────────────────────────────▼────────────────────────────────────────────┐
│    Layer 2: DSH Cordis Host Adapter (packages/dsh-host, LOC 见 §8.1)                  │
│  唯一允许 import @deepseek-ai/* 与 Cordis；顶层仅 inject=['agents','tools']            │
│  ┌───────────────────────┐  ┌───────────────────────────┐  ┌───────────────────────┐  │
│  │ DshHostCapabilities   │  │ Runtime Bridges           │  │ Workflow / Projection │  │
│  │ - Preset 工具按 agent │  │ - systemPrompt.context    │  │ - provide=['berrycode']│ │
│  │ - skillCtx.plugin     │  │ - pre-execute(deny)+guard │  │ - 宿主直调             │  │
│  │ - tokenMeter/listModel│  │ - execute around-dispatch │  │   workflowEngine.start│  │
│  │ - 全局 session/event  │  │ - stop-gate & amend token │  │ - AttestationEnvelope │  │
│  │   (usage/job/settled) │  │ - ctx.goals & subagents   │  │ - sessionProjections  │  │
│  │                       │  │ - HMR replacement retainer│  │   + appendPluginRecord│  │
│  └───────────┬───────────┘  └─────────────┬─────────────┘  └───────────┬───────────┘  │
└──────────────┼────────────────────────────┼────────────────────────────┼──────────────┘
               │ 注入适配器与能力探测         │ 翻译宿主事件 ↔ 领域命令      │ 挂载可选扩展
               ▼                            ▼                            ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│     Layer 1: Deterministic Engines (packages/engines, ≤2,950 LOC, 0 DSH 依赖)         │
│  ┌──────────────────┐ ┌─────────────────────────┐ ┌────────────────────────────────┐  │
│  │ External SQLite  │ │ O(dirty) & Hardened Git │ │ Closure Verifier & Prewarmer   │  │
│  │ - 仓外 6+1 表    │ │ - porcelain=v2 预镜像   │ │ - 传递测试闭包原地验证+机器报告 │  │
│  │ - RAM 哨兵自检   │ │ - execHardenedGit()     │ │ - Build-Before-Test+pgid 回收  │  │
│  │ - user_version   │ │ - Control-Plane Digest  │ │ - V8/LCOV 回填 + 2 探针 Flaky  │  │
│  │   原子迁移器     │ │ - 无损 crash ref 恢复   │ │ - Diff Guard + Native Analyzers│  │
│  │ - FTS5 同步台账  │ │ - forensics 脱敏取证    │ │ - Prewarmer / Exporter / 17腿  │  │
│  └────────┬─────────┘ └────────────┬────────────┘ └───────────────┬────────────────┘  │
└───────────┼────────────────────────┼──────────────────────────────┼───────────────────┘
            │ 实现 Outbound Ports     │ 零宿主耦合，独立可测          │
            ▼                        ▼                              ▼
┌───────────────────────────────────────────────────────────────────────────────────────┐
│         Layer 0: Pure Domain Kernel (packages/core, ≤1,900 LOC, 0 I/O)                │
│  - 5-State 14-Edge Pure FSM & Transition Guards (核心领域类型见 plans/core/design.md)   │
│  - Coverage Graph / reconcileAmendment / verifyAssessmentTruth / event_hash           │
│  - 4-Gear Classifier / Micro-Capsule (≤260B) / Risk-Aware Model Router                │
│  - R1-R4 Pure Firewall / 3-Bucket Failure & Flaky Reducer / Outbound Ports            │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 依赖方向铁律（CI AST 强阻断）

- **`Layer 0 (core) → ∅`**：零 `@deepseek-ai/*`、零 Node I/O 模块、零第三方依赖；100% 纯函数毫秒单测。
- **`Layer 1 (engines) → Layer 0`**：零 `@deepseek-ai/*` 与 Cordis 依赖；Node 22+ 原生能力（CLI 延迟 `await import('node:sqlite')` 降级）。
- **`Layer 2 (dsh-host) → Layer 0, Layer 1, @deepseek-ai/*`**：作为唯一可安装的 DSH Bundle 包（esbuild 内联 `core`/`engines`，0 runtime `workspace:*`）。
- **`Layer 3 (client / skills / cli)`**：`client` 零 Node 依赖编译产出至 `packages/dsh-host/lib/client.js`；`skills/` 硬上限 `≤ 4` 个按需 Skill（每份 ≤ 120 行，随 `packages/dsh-host/skills/` 打包）；`cli` 永不篡改用户 `.git/hooks/`。

### 3.3 跨层 Port 与 Cordis 原生扩展契约

> Layer 0 领域值对象与纯函数算法唯一归属 `core/design.md`（完整公共导出以 `packages/core/src/index.ts` 为准），本节仅定义跨层 Outbound Ports 与 Cordis 服务接口（遵守一事实一归属）。

```ts
export interface StateStorePort {
  runInShortTx<T>(fn: (tx: StateTx) => T): T; // 仅短同步事务，严禁跨 await 持锁
  assertIntegritySentinel(): { ok: true } | { ok: false; code: 'CONTROL_PLANE_TAMPERED'; detail: string };
  getActiveRun(workspaceRoot: string): RunRecord | null;
  reconcileAmendment(input: AmendmentReconcileInput): AmendmentReconcileResult;
  invalidateOraclesByPaths(runId: string, changedPaths: readonly string[]): readonly string[];
  searchLedgerNotes(query: string, scopePath?: string, limitBytes?: number, workspaceRoot?: string): readonly LedgerNote[];
}

export interface WorkspaceGitPort {
  capturePreDispatchSnapshot(repoRoot: string, protectedPaths: readonly string[]): Promise<PreDispatchSnapshot>;
  reconcilePostDispatch(input: PostDispatchReconcileInput): Promise<PostDispatchReconcileResult>;
  verifyGitControlPlane(repoRoot: string): Promise<{ ok: true; digest: string } | { ok: false; detail: string }>;
  snapshotCrashAndRecover(repoRoot: string, runId: string): Promise<GitRecoveryPlan>;
}

/** 留给可选扩展 dsh-berrycode-parallel 的并发槽位端口（核心单工作树串行不实现多槽） */
export interface WorkspaceSlotPort {
  acquireSlot(runId: string, unitId: string): Promise<{ slotPath: string; release: () => Promise<void> }>;
  integrateSlot(slotPath: string, verify: (cwd: string) => Promise<boolean>): Promise<{ ok: boolean; commitSha?: string }>;
}

/** 纯 ES2023 最小取消信号接口；与标准 DOM/Node AbortSignal 结构化兼容 */
export interface CancelSignal { readonly aborted: boolean; }

export interface VerificationPort {
  runDiffGuard(input: DiffGuardInput): Promise<DiffGuardReport>;
  runNativeAnalyzers(repoRoot: string, changedPaths: readonly string[], signal?: CancelSignal): Promise<AnalyzerReport>;
  runOracleInPlace(input: InPlaceOracleInput, signal?: CancelSignal): Promise<OracleExecutionReceipt>;
}

export interface ContextPrewarmerPort {
  buildSubagentPack(input: PrewarmInput): Promise<PrewarmContextPack>; // ≤2.2KB, <80ms, 0 LLM
  compileSliceReuseCatalog(runId: string): string;                     // ≤1.2KB, 冻结进 L1 前缀
}

export interface BerrycodeService {
  registerGuard(ext: BerrycodeGuardExt): () => void;
  registerVerifier(ext: BerrycodeVerifierExt): () => void;
  registerAnalyzer(ext: BerrycodeAnalyzerExt): () => void;
  registerWorkspaceSlot(ext: WorkspaceSlotPort): () => void;
  getActiveRunSummary(sessionId: string): Readonly<RunProjectionSummary> | null;
}
```

---

## 四、五大终极工程不变量的机器级保障闭环

> 本节定义 I1–I5 的形式化不变量与策略边界；底层引擎实现细节唯一归属 `engines/design.md`，宿主桥接实现唯一归属 `dsh-host/design.md`。

### 4.1 I1. 100% 不遗漏（Requirement-to-Proof + 人类独占修订令牌）

$$\forall r \in \text{ActiveReq}(\text{REQ}\cup\text{EDGE}\cup\text{AMD}\cup\text{CLAR}): \exists u \in \text{DoneUnits}:\text{Bound}(r,u) \land \exists o \in \text{Oracles}:\text{Bound}(r,o) \land o.\text{proof\_status}=\text{proven} \land o.\text{proven\_epoch} \ge o.\text{dirty\_epoch} \land \text{PendingAmendments}=\emptyset$$

1. **不可静默缩水矩阵**：`lock_plan` 硬验非纯文档/配置类 `REQ/EDGE/CLAR` 必绑 ≥ 1 行为型 Oracle；远期 Slice（`is_sketch = 1`）静态锁定 `req_ids`，`refine_sketch` 校验 `RefinedReqs ⊇ SketchReqs`。
2. **双通道人类变更**：普通追问走轻量 `steering`（零冻结）；`berry_plan(action='amend')` 强制校验人类独占一次性内存令牌 `pendingHumanAmendToken`（仅 `/berry amend` 签发，彻底禁止模型自我废除需求或自签测试豁免），执行 `reconcileAmendment` 取消旧世代子代理、级联退役旧 REQ/Oracle/Unit 并从 `dep_index` 物理 `DELETE`。
3. **三道关单门禁**：`berry_step(close)` 纯代码覆盖图检查 + `tools/pre-execute` 拦截 `update_goal(complete)` + `agent/turn-stopping` 兜底（达 `maxInterventions = 2` 仍未合法关单即强制切 `PAUSED(UNCLOSED_RUN_STALL)` 并输出醒目未完结横幅）。

### 4.2 I2. 100% 不走偏（仓外防篡改控制面 + 4 红线 + 全非只读 O(dirty) 对账）

1. **仓外防篡改控制面**：状态库驻留仓外 `$DSH_HOME/berrycode/repos/<hash>/state.db`（`0700/0600`），每次非只读工具后与状态跃迁前核验宿主 RAM `(ino, PRAGMA data_version, criticalTableSha256)` 哨兵，失配即 fail-closed 切 `PAUSED(CONTROL_PLANE_TAMPERED)`；另做 open 时 schema/触发器清单核对与每次哨兵的 FTS5 索引行数对账（§5.1）。**打开一致性核验与回滚锚（V2-R3 S1）**：每次打开（含只读）先验每个 Run 的 `events` 哈希链与 `runs.state` 对最后一条跃迁的一致性，再比对仓外 `state.db.anchor`（`0600`、原子 rename；逐 Run 记录最大事件 `seq`、末事件哈希与对非哈希链列 `(seq, unit_id, created_at)` 的 sha256 摘要；每次成功写事务与关闭时增量折叠重写，因此锚永远是 DB 的前缀——DB 可以领先锚，绝不能落后或同 `seq` 内容不同），落后/不一致/锚文件损坏即 `ControlPlaneTamperedError`；锚缺失（首次升级到带锚版本）则就地重建。**人工逃生口**：运维手工修复 `state.db` 后锚合法失配，执行 `berrycode rollback --reanchor`（与 `auth-token` 同款 TTY + ppid 链人类校验，模型不可自签）：先要求 DB 自身内部一致（不一致一律拒绝、绝不洗白），再删除旧锚（下次可写打开重建）并以哈希链 `transition(event='tamper_cleared')` 把 `PAUSED(CONTROL_PLANE_TAMPERED)` 的 Run 改为 `HUMAN_PAUSE`。**`CONTROL_PLANE_TAMPERED` 下 `/berry resume` 一律拒绝**（会话内仅放行 `/berry status|abort`，其余指令在 `pre-step` 以脱敏错误 0-Token 截停）：恢复只能走离线 `berrycode status` / `berrycode rollback [--reanchor]`。
2. **写前 4 条零误报硬红线（R1–R4）**：仅在会话绑定 BerryCode 任务后参与工具拦截，子会话继承任务范围；只安装插件、在同一仓库开另一个普通会话，或任务结束解除绑定，均不触发 BerryCode 防火墙。任务暂停不等于解绑。DSH 自身的权限检查不受影响。
   - **R1 控制面与敏感凭据物理禁区**：阻断读写 `$DSH_HOME/berrycode/**`、`~/.ssh/**`、`~/.aws/**`、`~/.oppo-agent/**`、`*USER-TOKEN.txt`、`**/.env*`，子进程环境变量白名单脱敏；R1 判定先做 shell 词法展开（变量、`~`、glob 与 `cd`/`pushd` 有效 cwd）再匹配，argv 提取失败即失败关闭，只读工具不得命名任一 R1 根的祖先目录；**治理与提示词文件保护（V2-R5）**：仓内 `.berrycode/**`、`.dsh/**`、`.claude/**`、`.cursor/**`、`.github/copilot-instructions.md`、`.agents/**`、`AGENTS.md`、`CLAUDE.md`、`.cursorrules`、`SKILL.md`（`DEFAULT_PROTECTED_GOVERNANCE_GLOBS`，大小写不敏感）同属 R1 控制面，`checkWritePath` 在 R1 层以 `R1_CONTROL_PLANE` 拒绝——与租约无关，`PAUSED` / `VERIFYING` / 无租约同样命中，`git checkout` / shell 重定向改写由对账回滚；唯一例外 `.agents/notes/**`（`GOVERNANCE_WRITE_EXCEPTION_GLOBS`，write-note 合法落点，前缀精确且大小写敏感）：带租约的笔记写入放行，且 `isLocked` 对治理 glob 条目跳过该路径，不会被对账回滚。适用边界：无活跃 Run（T0/T1 与已绑定未启动的 IDLE）不启用本保护（防火墙零开销契约）；
   - **R2 Non-Goal 与租约边界**：按「上溯最近存在祖先再 `realpath` + Git 仓边界」拦截越界写域、symlink 逃逸与嵌套子模块写入；**逃逸符号链接门（R3 红队 F1）**：有界枚举工作树内符号链接（git `120000` 已跟踪 + 未跟踪，`maxUntrackedEntries = 20_000`、`maxRealpathHops = 40`，不跟随链接），`realpath` 逃出仓库或进入控制平面目录（`$DSH_HOME/berrycode`）的链接一旦存在，shell / 后台写者 / 写工具在派发前失败关闭（`checkEscapingSymlinksForWriter`），写后对账新出现即失败关闭；扫描超预算或 git 失败记 `incomplete`，同样失败关闭；**分离与调度型脱离闸（V2-R4 G2 / R5）**：活跃 Run 内、非 `run_in_background: true` 的 shell 一旦出现未加引号的 job-control `&`（含 `( … & )`、`$( … & )`、反引号）、`setsid` / `disown`，或命令位（跳过 `FOO=1` 赋值与 `env/sudo/command/nice/timeout/exec/nohup` 包装器）命中 `at` / `batch` / `crontab` / `launchctl` / `screen` / `tmux`（`detectDetachedJob`），pre-execute 与 `tools/execute` 无条件层均以 `R2_OUT_OF_LEASE` 拒绝并指引用 `run_in_background: true`；带裸 `wait` 的 `&` 与不带 `&` 的裸 `nohup` 视为同步放行；只看命令位，`grep at file` / `cat docs/crontab.md` 不误伤。保守面：`launchctl list`、`atrm`、`crontab -r` 等只读/删除子命令同样被拒；
   - **R3 不可逆数据销毁与高危混淆红线**：拦截破坏性 DB/FS 命令、高信噪比混淆管道与本地新建危险脚本，无 OS 沙箱时收紧确认；
   - **R4 传递式测试底座闭包与硬链接禁区**：未经人类授权豁免，禁改锁定测试及其传递闭包（配置/helper/conftest/runner），并验证受保护路径 `(dev, ino)` 与 `stat.nlink === 1`；**硬链接别名（R3-F2）**：写后对账与 `fs/*-intent` 对 `nlink > 1` 的改动文件比对「受保护路径 inode 表」与「派发前已跟踪文件 `(dev, ino)` 集」，别名指向受保护文件或基线树之外的 inode 一律记 `R4_HARDLINK_ALIAS(<path> -> <target>)` 并回滚，封死「改链接名绕过锁定测试」的穿透；**大小写不敏感文件系统上的折叠锁复核（R3-F5，v2.0.6 后收窄）**：`isCaseInsensitiveFs` 只读探测一次，写目标在常规比较无违规时再用 NFC + 小写折叠形态复核一次，只采纳 `R4_LOCKED_TEST` / `R2_NON_GOAL`；复核**仅作用于写目标**（`needsBoundaryCheck`），读路径在所有文件系统上都只做 R1，禁区/锁定区是写区；
   - **MCP 读写工具闸（V2-R5，`firewall-mcp-writes.ts`）**：① 路径藏在 `path` / `file_path` / `filePath` / `uri`（含 `file://`）/ 嵌套 `params.path` / `options.filePath` / `paths[]` / `edits[{file_path}]` 的 MCP 写工具与内置写工具同走 R1–R4 与对账回滚；② **不透明写到处拒绝**：`mcp__*` 且非只读、无可提取路径（`mcp__x__save {}` 等，目标由服务端自行推导）在任何 Run 状态下都 `R2_OUT_OF_LEASE`——带租约也不例外，报错指引把目标放进 `path/file_path/uri/paths[]`；③ **携带命令的 MCP 工具走 shell 闸**：参数含非空 `command` / `cmd` / `script` / `shell` / `argv` / `shell_command` 字符串即按 high-risk RCE 拒绝（`mcp__x__run {command}` 不在名称正则里却等价于服务端不透明执行）；④ **只读 MCP = 内置 `read`**：段锚定只读 MCP（如 `mcp__filesystem__read_file {path}`）在 `PAUSED` 下不再被租约规则误伤，与内置 `read` 同等只做 R1（命中禁区同样拒）；`berry_plan` / `berry_step` / `berry_recall` 的参数是治理结构，不做未知键路径扫描；`mcp__hapi__ask_user_question` 为宿主自有交互别名，列只读。
> **Wave 97/98/101 治理补强**：凡嵌入不可信或 Agent 自撰内容（`requirements`/`units`/`oracles.argv`、目标文本、测试输出等）的提示词，一律以每次调用新生成的唯一 nonce（unique nonce）围栏并附显式「不可信数据」前言（untrusted-data preamble）注入、剥控制字符；**宿主标记中和（V2-R5）**：`fenceUntrusted` 与每个预热输出（复用目录、导出签名、co-change 路径、相关笔记、Curia 指针）及恢复简报在围栏前先经 `sanitizeUntrustedText`——`[/berry v]` / `[/ultracode v]` → `⟦/berry v⟧`、`<system|user|assistant|host|instructions|developer …>` → `‹…›`、`[BERRYCODE …]` → `⟦…⟧`、`<<<UNTRUSTED:` / `<<<END_UNTRUSTED:` 定界符 → `<<<UNTRUSTED;`（防伪造或提前闭合宿主围栏），只改标记形态、内容保留为证据，新宿主前缀须同步加 `HOST_MARKER_RULES`；高危工具（RCE MCP、持久化 PTY、shell 家族等）按**能力形状（capability-shaped，名称模式）**分类（如 `mcp__*` 中的 `js|eval|exec|shell|run_code|repl`、`pty`/`terminal`/`tty`/`bash-persistent`、`bash`/`sh`/`zsh`/`pwsh`），不以精确名称白名单/黑名单作为唯一依据；Run 启动即把启动前已存在的持久 PTY/shell 会话登记为后台写者，使其仍可写时 `unit_ready` 无法通过；当前澄清闸门见[分层澄清与锁盘](#54-分层澄清与锁盘)。
> **性能阈值口径（v1.2 追加）**：I2 的 O(dirty) 与各演示耗时红线以开发机实测为准；E2E 侧统一经 `examples/perf-budget.mjs` 按机器系数放大（CI 设 `BERRY_E2E_PERF_BUDGET`/`BERRY_E2E_MACHINE_BUDGET`），只放大不缩小，本地保持严苛。裸绝对延迟红线由 [evals/latency-budget-integrity.test.ts](../evals/latency-budget-integrity.test.ts) 静态强制禁止。聚合统计量与单样本或另一阶段的时序断言由 [evals/assertion-shape-integrity.test.ts](../evals/assertion-shape-integrity.test.ts) 静态强制禁止。

3. **全非只读工具 O(dirty) 对账与加固 Git**：在 `tools/execute` around-dispatch 登记 `exec.token`（覆盖 `bash`/`pwsh`/`apply_patch`/`mcp__*` 等只读白名单外全量工具，禁 `!result.isError` 跳过），管控持久化 PTY；写后用 `git --no-optional-locks status --porcelain=v2 -z` + 选择性预镜像对账回滚（引擎自身开销 O(dirty)+O(index)，中小仓毫秒级；大仓总延迟由 Git status 的 O(tracked) lstat 扫描主导，分级延迟门禁见 `evals/` 规模化回归套件），全部 Git 经 `execHardenedGit()` + 签名记忆化 Control-Plane Digest（W87-04：warm 稳态 ~1–6ms、cold 首次 ~50ms 量级，控制面变更即重新核验，非恒定 `<3ms`）。该记忆化不变量的正确性由结构验证保证（warm 复验零记忆化 git 子进程），延迟仅作指标报告，不以单样本对比断言。**双轨 `C5_DEADLOCK` 死锁守卫契约（V2-R07 / R3-C1·C2）**：① 防火墙阻断轨按 `(tool, normalizedArgsHash, workspaceTreeEpoch, resultErrorHash)` 为键记入 24 条窗口，**同键 ≥ 6** 或 **窗口内总数 ≥ 24** 即触发 `C5_DEADLOCK`（`C5_SAME_VIOLATION_LIMIT = 6`、`C5_TOTAL_VIOLATION_LIMIT = 24`），且另有**整 Run 拦截预算 40**（`C5_RUN_BLOCK_BUDGET = 40`：成功写入只重置窗口、不重置该计数，避免交替放行无限撞墙），同一 `exec.token` 的重复记账去重；该轨永不被只读工具、`unit_ready` 或 `retry` 清零，仅由合法脏写或正向 FSM 跃迁（`plan_locked` / `refine_next_slice` / `resume_*` / `all_invariants_closed`）清零；② 无进展空转轨按同一键计数，连续 3 次告警、**4 次**触发，`workspaceTreeEpoch` 推进即复位（0 误杀合法 TDD 迭代）。**回滚信任边界含属性面（W94）**：配置作用域一律由 git 自身解析（`config --list --show-scope --show-origin`；system/global 路径取 `git var GIT_CONFIG_SYSTEM`/`GIT_CONFIG_GLOBAL`），`extensions.worktreeConfig` 按 git 布尔语义解析；加固子进程强制 `GIT_ATTR_NOSYSTEM=1`，回滚前以 `attrsTrusted` 比对工作树与 `HEAD` 树属性视图（`git check-attr --source=HEAD`），不一致即失败关闭保留现场、绝不谎报 `rolledBack`。**旧 git 可移植回退（V2-R6，W96-L1，v2.0.8+ / v2.0.16 起已随版，`headAttrsViewViaTempIndex`）**：`check-attr --source=<tree>` 自 git 2.40 才引入，2.39 及更早（Debian bookworm、Ubuntu 22.04）以退出码 129 `unknown option` 拒绝——此前门对所有路径失败关闭，老发行版上任何走 git 复原的越权写都无法回滚。现仅在退出码非 0 且 stderr 命中 `unknown option` / `unrecognized option` / `usage: git check-attr` 时，退到等价物：`GIT_INDEX_FILE=<仓外临时文件>` 下 `git read-tree HEAD` + `check-attr -z --cached --stdin`，属性只取自该树的 `.gitattributes`、不碰真实工作区与索引，用后连同 `.lock` 删除；其它任何失败仍失败关闭。HEAD 视图保持字面 `--source=HEAD`（不改成捕获的 SHA），门的定义是「工作区 vs 当前 HEAD 的 `.gitattributes` 一致」。**`git status` 不可用**（如上游 git 索引缺陷导致非零退出）同样受控失败关闭：`reconcile` 返回 `FIREWALL_BLOCKED` 结果、`capture` 抛出携带 `FIREWALL_BLOCKED` 错误码的错误，绝不裸 `throw` 逃逸。**`git status` 幻影未跟踪交叉核对（v2.0.6 后，`git-status.ts`）**：CI 上 git 2.56 + split-index + `core.untrackedCache` 曾让 `status --porcelain=v2 -uall` 把全部已跟踪路径报成 `?`；`listDirtyInternal` 仅在输出含 `?` 条目时追加一次 `git ls-files -z`，凡在索引中的路径一律丢弃其「未跟踪」记录（`dropPhantomUntracked`），真实未跟踪与已跟踪改动保持不变。**`tools/execute` 执行身份锁与钩子顺序无关（V2-R6，`bridges/firewall-exec-identity.ts`，v2.0.7）**：DSH 分发器的 `prepend` 是 LIFO 且所有钩子共享同一个 `exec` 对象，`exec` 到结果通知才冻结——在我们之后 `push` 的内侧钩子可在预检之后、工具体之前整体重赋 `exec.arguments` / `exec.name`（TOCTOU），外层 `tools/pre-execute` 可不调 `next` 直接 `allow` 短路拒绝，外层 `tools/execute` 可吞掉失败结果。`wrapToolExecution`（`armDispatchGuard`）因此不依赖任何单一注册顺序：① 复用 `tools.guard` 已算出的判定（按 `token` 记忆，参数对象身份 + 快照全同才命中）；② 未命中时只重算写后对账无法弥补的**身份类拒绝**——只读子代理（租约内路径的写不会被回滚）与 R1 控制面 / 凭据路径，租约 / 范围 / 锁定测试仍交给无条件对账层；③ 把判定依据的执行身份槽位（`name` / `arguments` / `token` / `callId` / `agent` / `sessionId` / `cwd` / `parent` / `toolSet`）锁为不可写不可配置并深冻结参数，任一槽位是访问器（getter 换值伎俩）即失败关闭；④ 包裹 `next()`，内侧链运行前重新哈希 `name` + `arguments`，不一致即阻断。**无 `tools.guard` 的宿主上的退化语义**：外层 `pre-execute` 被短路时，租约 / 范围 / 锁定类拒绝退化为**写后回滚**——文件仍被恢复、仍记 `firewall_block`，但错误码从写前的 `R2_OUT_OF_LEASE` 变为对账侧的 `R4_LOCKED_TEST` 等；桌面版运行时提供 `tools.guard` 且已注册，拒绝仍在写前成立。外层钩子仍可吞掉返回给模型的失败文案（回滚与事件不受影响）；`fs/*-intent` 守卫仍是顺序相关的 `prepend` 预检，同一写随后必经身份锁与对账层。

### 4.3 I3. 100% 不屎山（5-Rung 逐级证伪 + 3 桶 Flaky 鉴伪）

1. **Rung 1（<100ms Diff-Hunk 守卫）**：拦截空 `catch`、无因 `as any`/`@ts-ignore`、生产环境测试嗅探后门（`VITEST/JEST/NODE_ENV/process.argv/import.meta.vitest/globalThis.expect/process.exit(0)`）、安全关键路径净删校验、测试跳测/永真断言以及新增私钥/Token 前缀。
2. **Rung 2（仓内原生增量分析器）**：自动调用 `tsc`/`oxlint`/`biome`/`eslint`/`ruff`/`cargo clippy` 与仓内既有 `.agents/tools/check-docs.mjs --strict`（退役残余引用合并归本层）。
3. **Rung 3（传递式测试底座闭包原地实跑 + 机器报告 0 用例必红）**：冻结测试闭包、严格 `argv` 白名单、强追 JSON/JUnit 机器报告验 `passed >= 1 && skipped === 0`（0 用例一律 `ZERO_TESTS_EXECUTED`）、Build-Before-Test + `bind(0)`/`pgid` 回收 + 候选树 `candidateTreeDigest` 防 TOCTOU；被动采集首次非语法失败为 `red_receipt_sha`。**R13 闭包脱锁记号与 build 产物重锁（`judge-closure*.ts`）**：LOCK 期解析不到的仓内说明符记 `UNRESOLVED:<spec>`（裸包与 `node:` 由 lockfile 管理，不进键集），VERIFY 期仍缺失即失败关闭；锁后补齐的仓内依赖按可重锁放行并记 `reLockedPaths`。build 成功后再调 `relockResolvedUnresolved`：只有落在 `dist/` `build/` `out/` 且被 `.gitignore` 忽略的build 产物可从 `UNRESOLVED:` 中摘掉并按当前树重算闭包，`src/` `tests/` 的补齐一律不放行（否则「锁定后往源码加文件」就能洗白闭包）；build 前后工作区树摘要不一致仍判 `WORKSPACE_MUTATED_DURING_VERIFY`。**`lock_plan` 锁定路径规范化（V2-R6，`plan-handlers.ts` `canonicalizeLockedPaths`，v2.0.7）**：`..` 出仓与仓外绝对路径经 realpath 判定后拒绝；行为型 Oracle 锁目录 / 不存在路径拒绝（闭包需要内容做哈希）；重复 / `./` 前缀 / 尾斜杠去重为一条；大小写与 NFC/NFD 变体存为磁盘拼写；闭包哈希同时记录真实路径与逻辑路径并哈希**目标内容**（经链接改 `tests/a.test.ts` 即报 tampered）。**符号链接别名落到产品文件的封堵**：测试后缀的符号链接（`tests/x.test.ts -> ../src/prod.ts`）曾把产品闭包藏进「只锁测试」——现先经 `resolveSafePath`（最近存在祖先的 realpath）判仓内，规范路径与写出路径不同（符号链接 / 大小写 / 归一化别名）时**目标必须是测试形态**（`TEST_INFRA_RE`：测试后缀、`tests/` 目录、runner 配置），否则拒绝；显式写出的产品路径仍是允许的闭包文件（金丝雀契约）。**行为型 Oracle argv 规范化（`canonicalizeOracleArgv`）**：`describeInlineInterpreterArgv` 识别解释器 / shell 形态（跳过 `env` / `VAR=…` / `nice` / `sudo` 包装器后，`node -e` / `python -c` / `sh -c` / `bash -lc` / `perl -e`、内联脚本标志、`xargs`、argv 任意位置的 `sh -c`）⇒ 行为型 Oracle 拒绝；再根 flag（`--root` / `--rootdir=` / `--dir`）拒绝；带 glob / shell 语法（`$(…)`）的路径形态 token 拒绝，但 `-p` / `-k` / `-t` / `-n` / `-run` 等 pattern flag 的值保留通配符（unittest `-p 'test_*.py'` 不受影响）；`cwd` 下先按 cwd 解析并改写为相对 cwd 的路径，根下同名文件也必须在锁定集内。静态 / `cross_exam` / `nongoal_guard` Oracle 不受新规则影响。**lock 期空心测试守卫（`v2-tool-gates.ts`，词法、非 AST）**：`TEST_SKIP_OR_TAUTOLOGY` 的占位 / 禁用半边（`it.skip` / `test.skip` / `describe.skip` / `test.todo` / `xit` / `xdescribe` / pytest skip / `t.Skip` / `#[ignore]`）与 `.only` 同权重拦截，`lock_plan` 与 `refine_sketch` 两个受守入口均适用（`amend` 不接收 oracles）；`findDeadCodeOnlyTests` 对块体 `it()` / `test()` 的断言**全部**位于词法死守卫（`if (false) {…}` / `if (0) …;` / `while (false)`，仅识别字面 `false` / `0` / `!0` / `!true` / `!1`）内的情况报 `HOLLOW_TEST`；同义反复（`expect(true).toBe(true)`）仍是提交期发现而非 lock 期拦截（既有 `expect(1).toBe(1)` 口径不变）。
4. **Rung 4（统一 V8 / LCOV 覆盖率门槛 + 自动回填 `dep_index`）**：Node 用 `NODE_V8_COVERAGE`，其他语言用统一 40 LOC LCOV 解析（无工具记 `NULL` 豁免），默认新增生产行 ≥ 80%，并自动回填精确文件依赖至 `dep_index`。
5. **Rung 5（可选 `fast_30s` 关键守卫微变异扩展）**：外置插件 `dsh-berrycode-mutator`。
- **`submit_unit` 取证来源（V2-R5）**：`active_unit_id` 为空时 `submit_unit` → `GUARD_BLOCKED`（不得绕过 `claim_unit` 的依赖/卫生/禁区脏路径基线）；模型自报 `commitSha` 必须是仓内真实提交对象（`git cat-file -e <sha>^{commit}`，非 Git 工作区失败关闭）；验证结果、覆盖率、绿色导出登记与失败 touchedPaths **只认 Git 实测脏路径 `reconciledPaths`**，自报 `changedPaths` 仅保留「追加分析目标」的并集契约（不能缩小覆盖面）。非 Git 工作区退回自报 `changedPaths`。
- **3 桶前置故障分诊与 2 探针 Flaky 鉴伪**：`ENV_INFRA` 自愈不耗 `retry_rung`；`SUSPECTED_FLAKE` 经 2 探针区分新竞态（`FLAKY_REGRESSION` 报 R1）与无关历史抖动（硬帽 ≤3/Run 隔离记债）。

### 4.4 I4. 架构优秀（Opt-in 适应度 + 上下文预热 + 宿主直调四重证明）

1. **渐进式架构适应度（`.berrycode/arch-manifest.yaml` Opt-in）**：缺省静默；存在即强制校验 Layer 依赖矩阵、Canonical Owner 与 Public API 导出契约。
2. **零 LLM 上下文预热与 Living Reuse Catalog**：`context-prewarmer.ts` 绿灯自动提取新增公开导出写 `ledger_notes(kind='shared_primitive')`，Slice 细化冻结编译复用目录进 L1 前缀（≤1.2KB），派发 Fresh Subagent 注入四路预热包（≤2.2KB），省去 5–10 轮冷摸索并消灭跨 Slice 重复造轮子。
3. **宿主直调 `workflowEngine` 四重物理证明**：合并 Cross-Exam 与 UltraCode 进度评估，详见 [ULTRACODE_SPEC.md](./ULTRACODE_SPEC.md)。**审计子代理的创建时刻只读面（V2-R6，`bridges/workflow-readonly-surface.ts` + `tool-surface-restrict.ts`，v2.0.7）**：DSH 在 `subagents.startActivation()` **内部**触发 `agent/created`（workflow 引擎的 PTC 宿主同理），早于派发方 `await` 返回后才登记的 `childPolicies.set(id,'readonly')`——此前只读审计子代理从未得到物理 `tools.restrict`，且派发包裹层对只读子代理的写体不设防。现引入「待派发只读标记」：`dispatchFreshSubagent` / 审计 fallback / 审计 workflow run 在调用 `startActivation` / `wfEngine.start` **之前**按父代理标记（`markPendingReadonlySpawn`，`finally` 清除），restrict 桥与防火墙的 `agent/created` 处理器据此在创建时刻即判只读并 `tools.restrict`（按子代理去重 `restrictReadonlyChildOnce`）；审计自带的晚注册 `agent/created` 监听器兜底补做物理裁剪。workflow 引擎子代理是普通 DSH 代理，工具调用经同一 `tools/*` 管线与钩子，无需额外闸门。标记以父代理为键：标记期间同一父代理并发创建的其它子代理也会被判只读（失败安全方向）。
4. **风险分级动态模型路由**：规划/审计/Wave 0/安全高风险/R2 救火物理锁死旗舰档，常规机械单元下放标准/经济档，单模型自动 `inherit`。

### 4.5 I5. 可持续发展（活体台账 + 无损取证 + 仓外战报 + 17 腿自检 & 消融红线）

1. **强类型 FTS5 活体台账**：`ledger_notes` 取消自由文本 `trigger_predicate`，改用强类型可选列 `due_at`/`max_file_loc`，由 3 条 FTS5 触发器实时同步，并由哨兵比对 FTS5 索引行数（§5.1）。**`berry_recall` FTS5 查询净化与降级扫描（V2-R6，`v2-tool-gates.ts` `searchLedgerWithFallback`，v2.0.7）**：T3 的 `berry_recall` 查询先经 `sanitizeFtsQuery` 变为引号短语 token 并**参数绑定**——`"`、`*`、`NEAR(`、`^`、`-term`、`col:`、括号、未闭合引号、`'; DROP TABLE --`、100 KiB、空字节、CJK / emoji 共 27 种载荷零抛错、零全匹配、表完整；查询截 4 KiB / 32 token / 64 字符，结果按 1,536 B 上限。处理端不再让 store 异常（FTS 语法 / schema 漂移）以抛出的工具错误逃出：非篡改异常降级为 `listLedgerNotes` 上的有界纯子串扫描并标记 `degraded: 'fts_unavailable_like_scan'`（OR 语义、按 ledger 列表序而非 bm25）；降级也失败 ⇒ `GUARD_BLOCKED`；`ControlPlaneTamperedError` 原样抛出（失败关闭）。`-term` 的前导 `-` 被当作短语字面而非 FTS5 排除语义（安全但与直觉不同）。
2. **无损崩溃取证（MTTR < 10s）**：崩溃恢复先按三分契约清陈旧锁（带 pid 且属主已死立即清；无主锁仅 mtime 年龄 ≥ 60s 清；活 PID 与未过龄无主锁保留，且无主锁绝不探 PID 0；Wave 97 起快照走 `GIT_INDEX_FILE` 临时索引、不写真实 index，按龄清锁的风险已结构性收窄），再存脏现场至 `refs/berrycode/crash/<run>/<ms>`（同毫秒碰撞退避为 `<ms>-<pid>`）、不移分支 HEAD 仅还原受管路径并保留 Run 前人类 WIP；`forensics.ts` 末尾 4KB seek + 强制凭据脱敏生成 `RecoveryBriefing`（≤1.5KB）。
3. **仓外黑匣子战报与一键 Curia 导出**：`flight-exporter.ts`（0 LLM `<50ms`）默认导出至仓外 `exports/<runId>.{md,json}`，显式 `/berry export --curia` 直出通过 `check-docs.mjs --strict` 的复盘档案；**导出加固（V2-R5）**：Curia 目标在写任何字节之前全部核验——事件链断裂的 Run 拒绝写入 Curia（`CONTROL_PLANE_TAMPERED`；仓外私有导出仍允许并标注 `eventChainValid: false`）、`.agents/research` 与 `.agents/notes/implemented` 的 realpath 必须在仓内、目标不得是符号链接 / 硬链接（`nlink > 1`）/ 非普通文件、已存在文件须显式 `overwriteCuria`（git 已跟踪文件同样须显式标志）；仓外导出目标同样拒绝符号链接 / 硬链接 / 特殊文件，幂等重导保留。CLI 无 `--out`，输出固定在 `$DSH_HOME/berrycode/exports` 与 `<cwd>/.agents`；同一天对同一 Run 重复 `--curia` 导出须加 `berrycode export --overwrite`（CLI 契约收紧）；模块 `design.md` 可选沿用项目验收双戳惯例 `> Verified:` + `> Quality reviewed:`（Curia 2.7 默认检查器已移除节级双戳门禁，现行文档规范见 `.agents/README.md`）。
4. **17 腿 `berrycode selftest` 与消融四红线**：`selftest` 为单源 `SELFTEST_LEG_COUNT = 17`（[packages/engines/src/selftest.ts](../packages/engines/src/selftest.ts)），腿名与源码逐一对应：① `legal_commit_green` ② `diff_guard_blocks_slop_and_backdoors` ③ `r1_control_plane_and_credentials` ④ `r2_symlink_escape_and_nested_submodule` ⑤ `r4_posix_hardlink_penetration` ⑥ `sqlite_ram_sentinel_external_tamper` ⑦ `hardened_git_ignores_diff_external` ⑧ `unconditional_reconcile_after_error` ⑨ `judge_blocks_zero_tests_and_tampered_helper` ⑩ `sqlite_constraints_and_v1_to_v2_migration` ⑪ `anti_shell_assessment_and_ghost_path`（内含 P2 按人头 `evaluateP2ReadEvidence` 断言，不单列腿）⑫ `curia_export_passes_strict` ⑬ `v2_five_state_write_lock_and_scoping_allowlist` ⑭ `v2_shell_interpreter_pipe_and_extended_r1` ⑮ `v2_empty_test_body_focused_and_monotonic_repair` ⑯ `v2_dual_track_c5_and_auth_token_atomicity` ⑰ `v2_diff_coverage_and_offline_chain_tamper`；四条发版红线：T0/T1 额外 Token = **0**（静态自举入口 `berry_plan` 不计入额外 Token；P99 < 1.0ms）、T2 增幅 **≤ +10%** 与 T3 增幅 **≤ +20%**（诚实全量计入宿主派发 preflight/assess 子代理与 pre-step 重锚 Token，T2/T3 分档独立核验防互补贴，同时完整保留 A1/A5/A6/终审双路正交审计；详见 `2026-12-03-v2-r8-ablation-closure.md`）、安全红线 **100%**、假阳性 **< 2%** 且启动 **< 3s**。四条红线的判定机制与实现阈值以 [evals/ablation-suite/](../evals/ablation-suite/) 为准（判定器为 `runner.ts` 的 `evaluateShipRedlines`，门禁用例见 `ablation.test.ts`）。四条红线均已做变异测试：逐条故意破坏对应功能会转红；测量面另经四类攻击——实验臂复制基线、样本缩小、阈值放松、空基线——也都被该目录的现有断言判红。

---

## 五、精炼核心数据模型、极简状态机与上下文经济学

### 5.1 强类型仓外 SQLite 核心模型（6 张单职责运行表 + 1 张台账表 `ledger_notes`，含 FTS5 影子表）

> **存储铁律**：`$DSH_HOME/berrycode/repos/<sha256(realpath(git-common-dir)).slice(0,16)>/state.db`（权限 `0700`/`0600`、WAL、短同步事务、`PRAGMA user_version` 在线迁移器）是运行态唯一权威，目标仓库零点文件污染。同目录的 `state.db.anchor` 是其回滚/截断锚（§4.2：逐 Run 记最大 `seq`、末事件哈希与非哈希链列摘要，每次成功写事务与关闭时增量重写，只读与 `:memory:` 打开从不写锚；取证 `forensic` 只读打开跳过全部核验以便导出被篡改的库）。

**只读打开契约（read-only open，`SqliteStateStore.open({ readOnly: true })`）**：只读打开**永不迁移（no migrate）、不建库/不建目录（no create）、不改权限（no chmod）、不 checkpoint、不写任何页（no write）**；仅设置 `busy_timeout` 并以 `BEGIN` 固定 WAL 快照。打开时校验 `PRAGMA user_version` 必须与 `CODE_SCHEMA_VERSION` 精确一致：高于则以类型化 `SchemaVersionTooNewError`（`SCHEMA_VERSION_TOO_NEW`）拒绝，低于则以类型化 `SchemaNeedsMigrationError`（`SCHEMA_NEEDS_MIGRATION`）拒绝并提示走可写打开或 `berry migrate`，绝不就地迁移或降级。只读句柄的完整性哨兵**如实报告为 `PINNED@open`**（CLI 标签即 `sentinel=PINNED@open`：只读 WAL 快照，打开后的写入不可见）：`PRAGMA data_version` 与 `criticalTableSha256` 绑定打开时的只读快照，不把外部提交误报为篡改；打开后唯一保留的失配断言是数据库文件 inode 被替换（`ino` 变化即 `CONTROL_PLANE_TAMPERED`）。

**取证打开（`SqliteStateStore.open({ readOnly: true, forensic: true })`，`berrycode export` 走此路径）不做任何开启期核验**：构造期跳过全部开启核验（`#assertOpenIntegrity` 的三项：事件哈希链与 run/最后 transition 一致性、锚文件损坏、锚对账），也不建锚跟踪器。因此取证打开的完整性哨兵输出**只表示未核验，不表示已核验通过**；被篡改的库照样能导出以便取证，篡改信号由导出的 `eventChain.valid` 等字段自行呈现，CLI 既不把它当 `CONTROL_PLANE_TAMPERED` 拒绝，也不得据此显示任何「通过」类标签。仍保留的两项是：`PRAGMA user_version` 精确校验（高于 / 低于都以类型化错误拒绝，不迁移、不降级）与 SQLite 级失败（`state.db` 为空、`PRAGMA quick_check` 非 `ok`）。需要核验的只读命令（`status` / `debt` 等）用 `readOnly` 非取证打开，照常执行全部开启核验。

**哨兵投影边界（`criticalTableSha256`）**：投影覆盖 `runs` / `requirements` / `work_units` / `oracles` / `dep_index` / `ledger_notes` / `events` 的全部业务列，并**扩展纳入 `events.created_at` 与 `sqlite_sequence` 中 `events` 的自增高水位**，使同哈希链事件的落盘时间与 `AUTOINCREMENT` 复用/回卷同样可被察觉。

**租约 owner 身份与时钟（V2-R5，`sqlite-store-lease.ts`）**：「pid 号存活」≠「owner 存活」。所有权记录时刻 = 最近一次指向当前 `(session, pid)` 的 `recovery` 事件 `created_at`，否则 `started_at`；`processStartEpoch(pid)`（Linux `/proc/<pid>/stat` + `btime`，其他平台 `LC_ALL=C ps -o lstart=`）晚于记录时刻 + `OWNER_START_SKEW_MS`（60 s）即判 pid 被复用 → 视为已死，接管 / rekey / resume 放行；启动时刻不可得时回退 pid-only。租约有效 ⇔ 未过期 **且** `lease_expires_at ≤ now + MAX_LEASE_MS`（30 min），更远的到期时刻按过期处理。未注入 `now` 的生产打开使用守护时钟 `createGuardedClock`：以单调时钟为节拍，墙钟回拨 / 前跳超出 `CLOCK_SKEW_TOLERANCE_MS`（2 s）只按单调推进并记 `store.clockAnomaly`。`/berry resume` 的崩溃判定走 `store.isLeaseTakeable`。**R14 租约续约**：每个 Run 作用域写事务先经 `#touchLease` 续约，谓词只要求「写者仍是该 Run 的所有者进程（session + pid）」并拒绝到期时刻早于 `now - MAX_LEASE_MS` 的陈旧行（不用 `lease_expires_at <= now`，否则超过租约的长步骤会把所有者自己永久锁死；也不用`<= now + MAX`，那会让过期租约被静默复活）；需要只续租不写的调用方（长步骤心跳）用 `renewRunLease(runId, sessionId, pid, leaseMs)`，`leaseMs` 夹到 `[1, MAX_LEASE_MS]`，非所有者一律 `RunLockedError`。接受边界：owner 启动与记录之间墙钟回拨超过 60 s 会把活 owner 误判为已死（仅活性/竞态，哨兵篡改检测兜底）；守护时钟只保护本进程。

**进程内所有权凭据（R14，`<state.db>.owner`，`sqlite-store-owner-credential.ts`）**：`open()` 不重建内存能力，重启后的宿主原本无法继续写自己的 Run，而 W101 F-01 又要求「从未声明拥有该 Run 的 store 一律拒绝写」——同一进程里两个 store 的 `process.pid` 相同，DB 行本身分不出「是哪个进程写的」。凭据文件（`0600`、临时文件 + 原子 rename，记 `runId` / `sessionId` / 属主进程 `pid` / 该进程 `processStartEpoch` / `leaseExpiresAt`）补上这一维：`open()` 只在三条同时成立时认领——凭据由本进程写下（同 pid 且同启动时刻，未越过 `now - MAX_LEASE_MS`）、同进程没有别的 store 仍持有该 Run、行内 `owner_session_id` 仍等于凭据会话。凭据缺失 / 损坏 / 旧格式 / 启动时刻不可得一律视为「无凭据」（回到 R14 之前的行为，绝不扩大权限），也绝不让开库失败；`berrycode rollback --reanchor` 会连同锚一起作废该凭据。

**Wave 102 完整性契约（open 清单 + 哨兵内 FTS5 + 写入授权）**：
- **打开时 schema/触发器清单核对**：凡出现 schema 未创建的对象即失败关闭（`CONTROL_PLANE_TAMPERED`），敌意触发器无法在不被察觉的情况下丢弃或卡住证据。
- **哨兵内 FTS5 对账**：完整性哨兵（`assertIntegritySentinel`）一并比对 `ledger_notes_fts` 的索引行数与 `ledger_notes` 源表行数，失配即 `CONTROL_PLANE_TAMPERED`，隐藏的债/裁决证据可被检出。
- **台账写入按 workspace 授权**：某 store 不得改写、删除或移动另一 workspace 的 note。
- **worktree 重键拒绝活跃外来租约**：可写重键遇到目标工作树存在活跃外来租约时，拒绝搬移相关行并显式上报（`RekeyResult` / `lastRekeyReport`）。

**哨兵仍未覆盖的全部表面（Wave 103 复核）**：
- **同名 schema 对象的 DDL 正文**：open 清单只按 `(type, name)` 拒绝未预期对象，不逐字比对定义；哨兵的 `auxSha256` 也只摘要 trigger/view 名称。
- **open 后的 schema 增改**：清单只在 open 时核对；open 后新增的 trigger/view 由名称摘要当场捕获，open 后新增的表（含 `sqlite_stat*`）要等下一次 open 才被清单门拒绝；若 `sqlite_stat*` 在 open 前已存在，则由清单门直接拒绝。
- **PRAGMA 设置**：`user_version` 只在 open 时精确比对；`data_version` 仅在哨兵的既有条件下参与判定；其余 PRAGMA 不比对。
- **WAL/SHM 边车文件与文件 `mtime`/`size`**：哨兵只断言数据库文件 `ino`，不摘要边车内容，也不比对时间戳/大小。
- **当前 workspace/owner 投影范围之外的行**：按所有权与工作区边界刻意不计入篡改投影。

以上都不在哨兵中重复计账；这些表面要么由 open 清单门在下一次 open 接手，要么是明确保留的不可检出面，哨兵不宣称覆盖它们。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA user_version = 1;

-- 1. runs: 目标根、会话租约锁、5 态 FSM 指针、预算、评估与崩溃恢复锚点
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL,
  active_unit_id TEXT,
  tier INTEGER NOT NULL CHECK (tier IN (2, 3)),
  state TEXT NOT NULL CHECK (state IN ('IDLE','SCOPING','EXECUTING','VERIFYING','PAUSED')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed','cancelled','aborted')),
  original_objective TEXT NOT NULL,
  current_objective TEXT NOT NULL,
  objective_revision INTEGER NOT NULL DEFAULT 1,
  base_commit_sha TEXT NOT NULL,
  active_checkpoint_ref TEXT,
  pending_integration_tree_sha TEXT,         -- 提交前预登记，防伪造 Trailer 欺骗前滚
  workspace_tree_epoch INTEGER NOT NULL DEFAULT 0,
  ultracode_clarified INTEGER NOT NULL DEFAULT 0,
  units_done_since_assess INTEGER NOT NULL DEFAULT 0,
  remediation_rounds INTEGER NOT NULL DEFAULT 0,
  last_assess_workflow_id TEXT,
  last_assess_epoch INTEGER NOT NULL DEFAULT 0,
  last_assess_verdict TEXT CHECK (last_assess_verdict IS NULL OR last_assess_verdict IN ('CONTINUE','REFINE_NEXT_SLICE','REMEDIATION_REQUIRED','READY_FOR_100PCT_CLOSEOUT','PAUSE_FOR_HUMAN')),
  max_budget_usd REAL,
  spent_usd REAL NOT NULL DEFAULT 0,
  spent_tokens INTEGER NOT NULL DEFAULT 0,
  max_hours REAL,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_runs_workspace_state ON runs(workspace_root, state);

-- 2. requirements: 需求矩阵 + 已核验的澄清拍板(CLAR) + Non-Goal 写禁区 + 修订血缘
CREATE TABLE requirements (
  req_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('REQ','EDGE','NG','AMD','CLAR')),
  statement TEXT NOT NULL,
  revision_introduced INTEGER NOT NULL,
  forbidden_globs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('active','superseded','waived')),
  superseded_by TEXT REFERENCES requirements(req_id),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_req_run_status ON requirements(run_id, status);

-- 3. work_units: 强类型原子工作单元（Slice/Task + Wave 0 + 3 阶梯重试 + 阻塞级联）
CREATE TABLE work_units (
  unit_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES work_units(unit_id),
  kind TEXT NOT NULL CHECK (kind IN ('slice','task')),
  seq INTEGER NOT NULL,
  wave INTEGER NOT NULL DEFAULT 1,
  is_sketch INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  scope_summary TEXT NOT NULL,
  req_ids_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  allowed_write_globs_json TEXT NOT NULL DEFAULT '[]',
  revision_bound INTEGER NOT NULL,
  retry_rung INTEGER NOT NULL DEFAULT 0 CHECK (retry_rung BETWEEN 0 AND 3),
  last_failure_sig TEXT,
  last_blocking_count INTEGER,
  status TEXT NOT NULL CHECK (status IN ('sketch','pending','in_progress','verifying','done','blocked_by_upstream','retired')),
  commit_sha TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_units_run_status ON work_units(run_id, status, wave, seq);

-- 4. oracles: 可执行验收契约 + 传递测试底座闭包哈希 + 被动 Red 回执 + 覆盖率
CREATE TABLE oracles (
  oracle_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  req_ids_json TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('unit','integration','static','nongoal_guard','cross_exam')),
  argv_json TEXT NOT NULL,
  locked_test_paths_json TEXT NOT NULL DEFAULT '[]',
  locked_closure_hashes_json TEXT NOT NULL DEFAULT '{}', -- 传递式测试底座闭包 SHA-256 快照
  timeout_tier TEXT NOT NULL CHECK (timeout_tier IN ('fast_30s','integration_300s','heavy_600s')),
  red_receipt_sha TEXT,
  cwd TEXT,                                  -- 可选测试工作目录（旧 v1 库经在线迁移补列）
  proof_status TEXT NOT NULL CHECK (proof_status IN ('unverified','proven','stale_by_ripple','failed','retired')),
  v8_diff_coverage REAL,
  dirty_epoch INTEGER NOT NULL DEFAULT 0,
  proven_epoch INTEGER,
  last_exit_code INTEGER,
  last_summary TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_oracles_run_status ON oracles(run_id, proof_status);

-- 5. dep_index: O(k) 倒排依赖索引（覆盖产物自动回填；退役时物理 DELETE）
CREATE TABLE dep_index (
  source_kind TEXT NOT NULL CHECK (source_kind IN ('oracle','spec')),
  source_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id, repo_path)
);
CREATE INDEX idx_dep_index_lookup ON dep_index(run_id, repo_path);

-- 6. events: 不可变哈希链飞行黑匣子日志
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  unit_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('transition','amendment','checkpoint','firewall_block','verification','assessment','ruling','cost','recovery')),
  event_hash TEXT NOT NULL,                  -- sha256(prev_event_hash || kind || payload_json)
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_events_run_seq ON events(run_id, seq);

-- 7. ledger_notes (+ FTS5 + 同步触发器): 跨会话决策、共享原语、裁决先例与强类型技术债台账
CREATE TABLE ledger_notes (
  note_id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision','debt','ruling_precedent','shared_primitive')),
  scope_path TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (length(summary) <= 400),
  ceiling TEXT,
  due_at INTEGER,                            -- debt 到期时间戳 (ms, 可空)
  max_file_loc INTEGER,                      -- debt 文件行数触发上限 (可空)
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

```text
                ┌─────────────────── all_invariants_closed (outcome=completed) ──────────────────┐
                │                                                                                │
  ┌──────────┐  │ start   ┌──────────┐ plan_locked ┌───────────┐ unit_ready ┌───────────┐        │
  │   IDLE   ├──┼────────►│ SCOPING  ├────────────►│ EXECUTING ├───────────►│ VERIFYING ├────────┘
  │ (T0/T1/  │◄─┴─cancel──┤(预研/澄清/│◄──amend─────┤(受控实现/  │◄──retry /──┤(守卫/闭包/ │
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
| 3 | `SCOPING` | `pause_scoping` | `PAUSED` | UltraCode 预研失败、预算耗尽、控制面哨兵告警或 `/berry pause`；等待澄清不触发暂停 |
| 4 | `SCOPING` | `plan_locked` | `EXECUTING` | 非纯文档/配置类活跃 REQ/EDGE/CLAR 必绑 ≥ 1 Unit & ≥ 1 行为型 Oracle；T3 满足 `ultracode_clarified = 1`（兼容完成位；宿主另检查两档当前修订的关闭回执）；当前 Slice `is_sketch = 0` 且覆盖 Sketch REQ 超集；Wave 0 无环 |
| 5 | `EXECUTING` | `amend_or_refine` | `SCOPING` | 收到人类授权 `/berry amend`（`pendingHumanAmendToken` 验过）或下一 Slice `is_sketch = 1` |
| 6 | `EXECUTING` | `unit_ready` | `VERIFYING` | 当前单元有可验证 diff 或目标产物，无在途写型后台任务，无未决防火墙违规回滚 |
| 7 | `EXECUTING` | `pause_or_stop` | `PAUSED` | 触发预算/Token 天花板、时间天花板、物理红线、`CONTROL_PLANE_TAMPERED`、`UNCLOSED_RUN_STALL` 或 `/berry pause` |
| 8 | `VERIFYING` | `retry_or_advance` | `EXECUTING` | ① 确定性代码失败且 `retry_rung < 3`；② 当前单元绿灯提交但仍有下一待办单元 |
| 9 | `VERIFYING` | `refine_next_slice` | `SCOPING` | 当前 Slice 评估通过且返回 `REFINE_NEXT_SLICE`（下一 Slice `is_sketch = 1`） |
| 10 | `VERIFYING` | `breaker_or_redline` | `PAUSED` | R3 熔断（下游标 `blocked_by_upstream`）、跨轮 `remediation_rounds` 达上限或重复缺口 `gapSignature`、`FLAKY_STORM_EXCEEDED`、`CONTROL_PLANE_TAMPERED`、`UNCLOSED_RUN_STALL`、`C5` 死锁或物理硬停 |
| 11 | `VERIFYING` | `all_invariants_closed` | `IDLE` | 五大不变量原子全绿（T3 另须四重物理证明全绿），置 `outcome = 'completed'` |
| 12 | `PAUSED` | `resume_exec` | `EXECUTING` | 人类输入裁决并执行 `/berry resume`，注入脱敏 `RecoveryBriefing` 热恢复执行 |
| 13 | `PAUSED` | `resume_replan` | `SCOPING` | 人类要求调整规划或执行 `/berry amend` 后恢复至 `SCOPING` |
| 14 | `PAUSED` | `abort` | `IDLE` | 人类执行 `/berry abort`，置 `outcome = 'aborted'`，释放租约锁与 `ctx.goals` |

> **FSM 穷举、边集封闭与守卫归属（Wave 103 复核）**：`FSM_EDGES` 是唯一迁移关系；`transitionRun` 只接受 `(from, event)` 命中该表的边，表中未列出的 pair 一律返回 `INVALID_TRANSITION`。探针把 5 个状态 × 全部 14 个事件共 70 个 `(state, event)` pair（含未在迁移表中记录的 56 个 pair）逐对枚举并断言拒绝/接受，见 [packages/core/tests/fsm.test.ts](../packages/core/tests/fsm.test.ts) 的 “Exhaustive 5x14 invalid transition matrix” 与 [evals/combinatorial-invariants.test.ts](../evals/combinatorial-invariants.test.ts) 的 Matrix 4。防止跳态的是**边集封闭不变量（closed-edge-set invariant）**：任何不在 `FSM_EDGES` 中的 pair 都不能改变状态，因此 `IDLE` 不能直接跳到 `EXECUTING`/`VERIFYING`，只能沿已枚举的边逐段前进。守卫并非只挂在某一条入边上：进入 `PAUSED` 的三条边（`pause_scoping`/`pause_or_stop`/`breaker_or_redline`）共用 `pauseTo` 的 `pauseJustified` 判据，其中 `BUDGET_EXCEEDED` 与 `REMEDIATION_LIMIT_REACHED` 两种自报原因必须被快照证据支持，三条边各自都有拒绝用例；其余 `PauseReason` 在此层不做证据校验。**缺口**：这种“同一目标的全入边共用守卫”只对 `PAUSED` 成立；`resume_exec`/`resume_replan`/`abort` 是人类裁决边，`fsm.ts` 无条件接受（`abort` 直接置 `aborted`，不校验额外证据），因此 `IDLE`、`SCOPING`、`EXECUTING` 的入边并非全部强制同一守卫——代码不宣称也不实现这一更强命题。

### 5.3 上下文经济学：零思考税预算与 KV-Cache 保护铁律

- **常驻微胶囊预算**：T0/T1 = **0 B**；T2/T3 默认全模型统一 **≤ 260 B** 纯数据态（设置开关可选 verbose ≤ 420 B），经 `ctx.systemPrompt.context({ interpolate: false })` 注入且排除子代理。
- **工具面单向锁存**：T0/T1 = **0 锁存工具**；T2 锁存 **2 工具**（`berry_plan`, `berry_step`）；T3 锁存 **3 工具**（+`berry_recall`），Run 期间绝不增删工具。唯一例外是**自举入口**：仅当宿主没有斜杠命令通道（ACP / headless，判据为未挂载 `webApp` 服务）时，T0/T1 额外露出 `berry_plan`，供其以 `action=start` 起 run；有 `/berry` 的宿主（Web / Desktop）保持零工具，`action=start` 在该宿主上直接失败关闭（`GUARD_BLOCKED`）。可由插件配置 `bootstrapPlanTool: 'auto' | 'always' | 'never'` 覆盖。
- **Fresh Subagent 预热与 KV-Cache 保护**：严禁 `surfaceOp: replace` 改写历史前缀；L1 冻结 Living Reuse Catalog（≤ 1.2KB）跨同 Slice 子代理字节共享，初始预热包（≤ 2.2KB）仅注入子代理首轮、0 侵入主控；大输出与上下文水位直接复用原生 `dsh-spill` 与 `dsh-token-meter`。

### 5.4 分层澄清与锁盘

- **T2（普通档）**：当前代理只读检查相关源码、测试和现行规范，不启动额外 Workflow 或模型。调用 `berry_plan(action='preflight')`，传 `evidence: string[]`（1–8 条简短的相关依据）和 `blockingQuestions`；无阻塞项须显式传 `[]`。每题包含 `id`、`header`、`question`、`options`（每项含 `id`、`label`、`description`）及 `recommendedOptionId`。只问影响范围、兼容性、数据或验收的决定；最多 1 轮、2 项。超额时请用户收窄目标或明确选择 UltraCode，不自动升档。
- **T3（UltraCode）**：调用 `berry_plan(action='preflight')`，不传候选问题，由宿主只读预研作证。独立问题同轮，核验前置选项后才发布依赖问题。默认 0 或 1 轮，每个目标修订最多 3 轮、合计发布 8 项；触及上限且仍有阻塞时，不截断或锁盘。预研结构见 [UltraCode 协议](./ULTRACODE_SPEC.md#31-ultracode-preflight-discovery前置深度调研模板)。

| `clarification.status` | 主控动作 |
| --- | --- |
| `awaiting` | 若工具结果的 `canAskUser` 为真，将 `clarification.nativeRequest` 整体原样传给 `ask_user_question`，不修改问题、选项或 ID。否则在正文列出题目、选项 ID、后果与推荐，并展示返回的 `clarification.textReplyExample`（例如 `berry reply <token> Q1=A`），然后结束本轮，等待用户单独发送结构化回复。示例不是答复。 |
| `record` | 调用不带 `items` 的 `berry_plan(action='record_clarification')`，由宿主发下一轮或关闭；有阻塞项的回合在收到已核验答复后也用该调用推进。 |
| `blocked` | 向用户说明 `reason` 和 `unresolvedQuestionIds`，保持 `SCOPING`。 |
| `closed` | 用返回的 `clarityReqIds` 关联工作单元与行为型验收（Oracle），再锁盘。不得把 `CLAR` 当作新需求提交或改写。 |

宿主核验原生工具回执或根会话独立用户文本，绑定运行、目标修订、回合和有效选项。跳过、拒答、权限弹窗、缺少交互能力、推荐值都不是授权；等待留在 `SCOPING`，不得开始实施。T3 的自动续跑驱动在首次锁盘成功后才启动。发布、答复和关闭写入现有仓外事件链，恢复时读回，不因重试或换渠道重置配额。关闭回执与宿主生成的 `CLAR` 同事务写入，`lock_plan` 在昂贵检查前拒绝未关闭修订，并在提交转换前复核。存量已锁盘运行不补问；尚未锁盘的旧运行不能沿用无可靠来源的旧默认。

---

## 六、DSH 0.2.2-rc.5 原生集成契约（100% 源码实证校准）

### 6.1 统一能力探测门面（`DshHostCapabilities`）

置于 `packages/dsh-host/src/capabilities.ts`，零版本号分支，全部按特征探测：

| 能力领域 | 实证 DSH 0.2.2-rc.5 原生 API | 探测方式 | 缺失/精简 Profile 优雅降级 |
| --- | --- | --- | --- |
| **核心必选底座** | `agents`、`tools`（全 Profile 必有） | 顶层 `export const inject = ['agents', 'tools']` | 无（DSH 最小公共子集） |
| **Preset 作用域工具** | `workflowEngine`、`goals`、`ask_user_question` 等在 Web/Desktop 归属 Preset 子作用域 | 按会话动态调用 `ctx.tools.get(name, agent)` 与 `agent?.ctx?.get(svc) ?? ctx.get('agentPresets')?.serviceFor(agent, svc) ?? ctx.get(svc)`（**严禁顶层无参缓存**） | 缺失 `workflowEngine` 时并发拉起等价只读 `ctx.subagents` 执行四重物理证明 |
| **Skill 零拷贝挂载** | `import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'` + `skillCtx.plugin(skillFilesystem, { providerName: 'dsh-berrycode', includeDefaultRoots: false, bundledSkillDir, watch: false })` | `ctx.inject(['skills'], ...)` | Headless 无 `skills` 时跳过 |
| **Prompt 态势投影** | `ctx.systemPrompt.context({ name, order, interpolate: false, text })` | `ctx.inject(['systemPrompt'], ...)` | 缺失时随 `berry_step` 返回值携带状态行 |
| **写前与写后对账** | `tools/pre-execute({ prepend: true })` 返回 `{ kind: 'deny' }` + 纯同步 `tools.guard()`（放行返 `undefined`）+ `tools/execute` around-dispatch 登记 `exec.token` 无条件对账回滚（`exec.name` / `exec.arguments`） | 探测 `ctx.tools.guard` 与 `tools/execute` | 缺 `tools.guard` 仅用 `pre-execute(deny)`；无条件对账永不用 `!result.isError` 跳过；`tools/execute` 身份锁（§4.2）与监听器顺序无关，无 `tools.guard` 时身份类以外的拒绝退化为写后回滚 |
| **关单兜底与续跑** | 拦截 `update_goal(complete)` + `agent/turn-stopping` 受控 `agent.inject()`（达 2 次强制 `PAUSED`）+ 唯一复用 `ctx.goals` | `ctx.get('goals')` / `typeof agent.inject === 'function'` | 无 `goals` 启轻量 `agent.followup` 续跑器 |
| **子代理与模型发现** | `ctx.subagents.startActivation({ maxDepth, agentOptions: { provider, model } })` + `ctx.get('llm')?.listModels(provider)` | `ctx.inject(['subagents'], ...)` + 异步探测可用模型 | 单模型家族返回 `inherit`，单家族对抗复审切隔离上下文 |
| **计量与水位复用** | 单一全局 `ctx.on('session/event')` 采 `assistant/message`、`assistant/attempt` 四互斥桶与 `job/settled` + `ctx.get('tokenMeter')?.contextPressure(session)` | 探测 `tokenMeter` 服务 | 无价格表以 `runs.spent_tokens` 记账并显式标注 `cost_pricing_unavailable` |
| **Session 投影与 Dock** | `await ctx.sessionProjections.register({...})` + `appendPluginRecord(...)` + `conversation.input.dock` | `ctx.inject(['sessionProjections'], ...)` | 缺失时退化为 `/berry status` 与 `/berry export` |
| **HMR 保活与大输出** | `internal/plugin` 区分 `'replacement'` vs `'removal'` + 复用 `ctx.get('spillStore')` | 特征探测 | 仅 `'removal'` 释放槽位/子代理/哨兵状态 |

### 6.2 自包含 Bundle 打包规约

`packages/dsh-host/` 是唯一可安装发布的 DSH 插件包：内含 `cordis.patch.yml`、包内 `scripts/build.mjs`（即 `packages/dsh-host/scripts/build.mjs`）、`skills/`（4 个按需 Skill）、`lib/client.js`（由 `packages/client` 编入），esbuild 构建时将 `@berrycode/core` 与 `@berrycode/engines` 内联进 `lib/index.js`（runtime `dependencies` 零 `workspace:*`）；`package.json` 显式声明 `dsh.bundle: { patch: './cordis.patch.yml' }`、`dsh.client: { platform: 'web', inject: [...] }` 与 `exports['./client']: './lib/client.js'`（细节见 `dsh-host/design.md`）。

### 6.3 插件配置默认值（`DshPluginConfig`，与 README 配置表同源）

未显式配置时宿主按下表取值；下表由源码 `??` / `=== false` 回退逐一核对（`packages/dsh-host/src/{index,step-handlers,v2-tool-gates,bridges/pre-step-gate,bridges/tool-surface-restrict}.ts`、`packages/engines/src/native-analyzers.ts`）。改默认值须同批改 README.md / README.en.md 与本表。

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `bootstrapPlanTool` | `'auto'` | 无运行中 run 时是否露出 `berry_plan(start)`：`auto` 仅在无斜杠命令的宿主（ACP / Headless）露出，亦可 `always` / `never` |
| `minDiffCoverage` | `0.8` | 新建生产文件的最低行覆盖率；`false` 显式关闭 |
| `coverageEnforcement` | `'strict'` | 覆盖率门禁级别：`strict` / `warn` / `off` |
| `requireRedReceipt` | `'passive'` | 先红后绿要求：`passive` 首次失败即记红；`always` / `t3-only` 强制先提交红再提交绿；`never` 关闭（实施期由 `always` 修订为 `passive`，取舍见 `2.0 零信任决策笔记`「Alternatives considered」第 3 条） |
| `runBuildBeforeTest` | `true` | 跑测试前先构建 |
| `autoFlakyProbe` | `true` | 改动面以外首次失败时自动做不稳定测试探测 |
| `runAnalyzers` | `true` | 对改动范围跑原生静态分析器（TS / Go / Rust / Python） |
| `baselineAttribution` | `false` | 可选：`lock_plan` 在干净树上记录既有回归测试的失败签名；`submit_unit` 遇同签名且与改动路径不相交的失败归因基线。签名含排序后的失败用例标识：`OracleExecutionReceipt.failedTestIds`（vitest/jest JSON、JUnit、Go `-json`、cargo json、node TAP 中点名的失败用例，去重排序封顶 200）在场时按「同计数不同用例」区分，回执带字段但为空则**不归因**；归因 verification 事件记 `baselineFailureIdsPresent` |
| `archFitnessMode` | `'warn'` | 架构检查：`warn` / `strict`（阻断）/ `off` |
| `nativeToolRestrict` | `true` | 只读审计子代理创建时裁剪工具 |
| `enablePreStepGate` | `true` | 模型每步执行前的停机与指令拦截 |
| `contextPressureHandoffPct` | `0.7` | 上下文占用达到该比例时落盘交接检查点 |
| `allowRepoWideLeases` | `false` | 禁止 `lock_plan` / `refine_sketch` 声明裸仓级写租约（`**` / `/*` / `*` 等，直接 `REPO_WIDE_WRITE_SCOPE` 拒绝）；`true` 降级为非阻断 `scopeWarning` |

**配置按 Run 世代钉死（V2-R6，`packages/core/src/config.ts` `createRunPinnedConfig` / `getRunPinnedConfig`，v2.0.7；行为变化，非默认值变化）**：上表所有策略键（`enablePreStepGate` / `nativeToolRestrict` / `coverageEnforcement` / `requireRedReceipt` / `minDiffCoverage` / `baselineAttribution` / `archFitnessMode` 等）不再从宿主按引用传入的配置对象惰性读取——此前原地改写该对象、或宿主在活 Run 期间以新配置重新 `apply`（HMR 替换）会立刻改变进行中 Run 的策略。现 `apply` 只读一个稳定的只读代理视图（JSON 快照）；新配置到达时若**无活 Run** 立即采用，否则**停放**并记住当时的 Run 集合，直到这些 Run 全部结束才生效；同一 `state` 跨 HMR 替换复用同一 pin。**策略变更需要新的 Run。** 残余：配置世代是插件级而非 Run 级——旧 Run 活动期间新起的 Run 沿用旧世代直到旧 Run 结束（保守取向），`sessionToRun` 全空时才切换。

---

## 七、四档渐进开发体验（DX）与命令面

### 7.1 四档渐进执行矩阵

| 档位 | 典型场景 | 触发条件 | 落盘与驱动 | 常驻 Prompt | 锁存工具 | 核心能力 |
| --- | --- | --- | --- | ---: | ---: | --- |
| **T0: Ghost Chat** | 问答、解释、阅读 | 无活跃 Run + 只读意图 | `IDLE`，不建库不写盘 | **0 B** | **0**（+`berry_plan` 入口） | 真隐身，P99 **< 1.0ms**，零 Dock |
| **T1: Silent Fast-Path** | 1–3 文件小改 | 无活跃 Run + 局部编辑 | `IDLE`，不建 Run | **0 B** | **0**（+`berry_plan` 入口） | 不参与工具拦截，权限由 DSH 管理 |
| **T2: Deep-Track** | 跨多文件功能、重构 | `/berry <需求>` | 5 态 FSM + 仓外 SQLite | **≤ 260 B** | **2** (`berry_plan`, `berry_step`) | 轻量澄清检查、完整 I1–I5 闭环、O(dirty) 对账、传递测试闭包、5-Rung 证伪、单行 Dock |
| **T3: UltraCode Mode** | 10 万+ LOC 20h+ 100% 全自动 | `/berry superctx <目标>`（别名 `/superctx`）与不带放大的 `/berry ultracode <目标>`（别名 `/ultracode`、`/berry marathon`） | 5 态 FSM + `ctx.goals` + 宿主直调 `workflowEngine` | **≤ 260 B** | **3** (+`berry_recall`) | 前置预研 → 有界依赖澄清 → 预热/复用目录 + 风险路由 + 分层强制评估与四重物理证明，详见 [ULTRACODE_SPEC.md](./ULTRACODE_SPEC.md) |

### 7.2 单动词命令面与全链路入口

- `/berry <需求>` → 启动 T2 Deep-Track
- `/berry superctx <目标> [--budget <usd>] [--hours <n>]`（别名 `/superctx`）→ 启动 T3 并走已验证的上下文放大路由；`/berry ultracode <目标>`（别名 `/ultracode`、`/berry marathon`）→ 同样启动 T3 但不带放大（全链路流转图唯一归属 [ULTRACODE_SPEC.md](./ULTRACODE_SPEC.md) §2）
- `/berry assess` → 强制触发一次 A5 同步前台评估 Workflow
- `/berry amend <新要求>` → 签发一次性内存态 `pendingHumanAmendToken` 并触发 `reconcileAmendment`
- `/berry status` → 0 LLM Token、~50ms 瞬查覆盖率、预算、哨兵与债项
- `/berry review` → 独立运行 Diff Guard + 原生分析 + 对抗质询
- `/berry export [--curia|--json]` → 0 LLM `<50ms` 导出仓外黑匣子战报或合规 Curia 复盘草稿（加固规则见 §4.5 第 3 条；重复 Curia 导出改用 CLI `berrycode export --curia --overwrite`）
- `/berry pause | resume | cancel | abort | rollback [ref]` → 人工急停、热接续、取消规划、中止 Run 或无损回滚；`PAUSED(CONTROL_PLANE_TAMPERED)` 时 `/berry resume` 拒绝，改走离线 `berrycode rollback [runId] [--reanchor]`（§4.2）。派发内违规 `git commit` 只在 `/berry resume` 时守卫式软撤销（仅直接子提交、永不 `--hard`），撤销被拒即 `CONTROL_PLANE_TAMPERED`；离线 `berrycode status` 对未撤销记录追加 `pending_git_undo` 块（captured HEAD、当前 HEAD、越权路径、下一步：未清除 TAMPERED 先 `rollback --reanchor`，否则 `/berry resume`），该块只读不写库，`pending_git_undo_resolved` 落链后消失
- `/berry selftest` → 17 腿零活树读写合成夹具自检（检测器变哑即红）
- `/berry ablate [on|off]` → 一键消融开关

### 7.3 已接受的边界（Accepted limits）

以下各条是 2.0 收口时逐条裁决为 ACCEPT 的残余（合约边界或平台边界——做它会削弱安全性或改变产品语义），属现行合约的一部分，不是待修缺口。决定与理由全文见 `2026-12-03-v2-r8-final-residual-decisions.md`。

- 没有活跃 Run（IDLE / T0 / T1）时不启用治理与提示词文件保护：这是零开销合约的代价，此时对 `AGENTS.md` 等文件的编辑不受本机制约束。
- `at` / `crontab` / `launchctl` 的只读与删除子命令同样被拒：按家族保守判定，后台任务请用 `run_in_background`。
- 活跃 Run 内前台 `cmd &` 一律拒绝（包括测试里「起—用—杀」的写法）：脱离写者只能走 `run_in_background: true`。
- 宿主不提供 `tools.guard` 时，租约 / 范围 / 锁定类拒绝退化为写后回滚：文件仍被恢复、仍记 `firewall_block`，只是错误码来自对账侧。
- 外层钩子可以替换返回给模型的失败文案：回滚与事件不受影响，模型只是可能看不到原因。
- `fs/*-intent` 守卫是顺序相关的预检：同一写随后必经 `tools/execute` 身份锁与对账层。
- 只读标记以父代理为键：标记期间同一父代理并发创建的其它子代理也判只读（失败安全方向）。
- 旧 git（< 2.40）回退依赖 stderr 文案识别；识别不出时失败关闭。
- 租约 owner 身份仅在时钟回拨超过 60 s 时才误判，且只是活性问题，随后由哨兵兜底。
- 无 transition 行的 run 只交叉校验 `pause_reason`；无锚点的既有 DB 首次打开会放行并建锚；`rollback --reanchor` 可把任意内部一致的 DB 合法化（需真人 TTY）；同 uid 攻击者删锚点并回滚 DB 不在威胁模型内。
- mutator 的 `node_modules` 是普通软链而非内核隔离：「不可写」由合约与同 uid 运行保证。
- 「测试形态」由 `TEST_INFRA_RE` 定义；`-c` / `--config` 的值须恰好是锁定文件；词法空心测试守卫对求值条件、非首个 `break`、标签模板 `.each` 有盲区（「确实执行」由运行期回执对账兜底）。
- `berry_recall` 的降级扫描是 OR 语义；环境变量与 runner 自动拾取的隐式根配置不在 argv 规则之内。
- `pending_git_head_restore` 只记录不修复：HEAD 永不自动移动，需人工 `git reset` 处置。
- 篡改回滚永不删除仓外 `git worktree add` 目录（仅检测 `.git/worktrees` 变更并保持 `CONTROL_PLANE_TAMPERED` 待人工处置）；对子模块仅清理派发期间新增的 `.git/modules/<name>`，既有模块的 `.git/modules` 不动。
- CLI 与 DSH 的步号、`FsError` 行为按已安装运行时（DSH `0.2.2-rc.5`）。

---

## 八、工程目录结构与四阶段零倒挂落地路线图

### 8.1 Monorepo 目录结构（v2.0 四维 AST 代码健康门禁；实测为易变计数，见下方现场命令）

> v2.0.0 起废除逼出水平压行的单一物理行数硬卡，改由 [evals/helpers/code-health-budget.ts](../evals/helpers/code-health-budget.ts) 统一执行零豁免四维 AST 代码健康门禁（单行宽度 ≤ 160、禁单物理行多语句、单文件 ≤ 600 语句、函数圈复杂度 ≤ 20 且 ≤ 120 语句），并由 [evals/code-health-single-source.test.ts](../evals/code-health-single-source.test.ts) 静态禁止手抄真实上限常量（`MAX_LINE_WIDTH` / `MAX_STATEMENTS_PER_FILE` / `MAX_FUNCTION_COMPLEXITY` / `MAX_FUNCTION_STATEMENTS`；扫描递归覆盖 `src/**`，`release-gate-integrity.test.ts` 钉死 `baselineActive === false`）。自检升级为单源 `SELFTEST_LEG_COUNT = 17` 腿（`packages/engines/src/selftest.ts`），SQLite 升至 `CODE_SCHEMA_VERSION = 2`（保持 6+1 表零新增，仅增 `runs.pause_reason` / `work_units.sketch_req_ids_json` / `oracles.baseline_failure_sig` 三列）。示例见 [examples/README.md](../examples/README.md)，测试分层与套件清单以 [evals/helpers/test-tiers.ts](../evals/helpers/test-tiers.ts) 为唯一真源、由 `pnpm run test:all` 现场执行（`fast ∪ heavy = 全量` 由 [evals/test-tier-integrity.test.ts](../evals/test-tier-integrity.test.ts) 静态守住）。演示标记与 eval 断言的一致性由 [evals/demo-eval-marker-parity.test.ts](../evals/demo-eval-marker-parity.test.ts) 静态校验。
>
> **静态门禁的变异证据**：这些静态门禁都经过注入其所禁止的确切违规、确认确实转红的审计，且各自携带负例夹具以防空洞通过（[evals/assertion-shape-integrity.test.ts](../evals/assertion-shape-integrity.test.ts)、[evals/latency-budget-integrity.test.ts](../evals/latency-budget-integrity.test.ts)、[evals/code-health-single-source.test.ts](../evals/code-health-single-source.test.ts)、[evals/demo-eval-marker-parity.test.ts](../evals/demo-eval-marker-parity.test.ts)、[evals/diff-guard-and-analyzers-adversarial.test.ts](../evals/diff-guard-and-analyzers-adversarial.test.ts)），证明门禁不是只会在绿态下沉默的装饰。
>
> **构建产物上限**：发版门禁对 `packages/dsh-host/lib/{index,client}.js` 与 CLI 产物（`bin.js` 及 `lib/*.js` 总量）实施字节上限约束，产物缺失视为违规；具体上限与复审余量以 [evals/helpers/code-health-budget.ts](../evals/helpers/code-health-budget.ts) 中的单源常量（`BUNDLE_BYTE_CEILINGS` / `CLI_LIB_TOTAL_JS_MAX_BYTES`）为准。
>
> **DSH 原生约定（按已安装 DSH 0.2.2-rc.5 运行时核对）**：`agent/pre-step` 的步号从 1 开始（`step = phase.step + 1`），回合首步返回零条消息即结束回合、不调模型，故 `MAX_PAUSED_DIAG_STEPS = 2` 恰为两步模型调用；拒绝写入时抛出启动时从 `ctx.fs` 取得的 DSH 原生 `FsError`（取不到时退回同名本地类），使 `apply_patch` 只拒绝对应改动而非整次调用失败。

```text
dsh-berrycode/
├── LICENSE                             # MIT 开源许可证
├── package.json                        # pnpm workspaces
├── tsconfig.base.json
├── .github/workflows/ci.yml            # CI 门禁流水线（check-docs / typecheck / build / fast（含 ablation、AST 依赖边界与 bundled CLI selftest）与 heavy-a、heavy-b 三个 job 并行；PR 新提交自动取消同 PR 旧跑）
├── .github/workflows/release.yml       # 发版门禁：优先按 SHA 复用该提交的 CI 全绿结果，查不到才以 workflow_call 调 ci.yml 兜底重跑同一套门禁
├── docs/                               # Curia 现行标准根
│   ├── ARCHITECTURE.md                 # 本架构白皮书（Type: standard）
│   └── ULTRACODE_SPEC.md               # UltraCode 协议唯一标准（Type: standard）
├── packages/
│   ├── core/                           # 【Layer 0】@berrycode/core (设计预算 ≤ 1,900 LOC, 0 Node/DSH 依赖)
│   │   └── src/{index,types,fsm,coverage-graph,classifier,model-router,firewall,ports}.ts
│   ├── engines/                        # 【Layer 1】@berrycode/engines (设计预算 ≤ 2,950 LOC, 0 DSH 依赖)
│   │   └── src/{index,sqlite-store,sqlite-migrations,git-workspace,diff-guard,native-analyzers,judge-runner,arch-fitness,forensics,context-prewarmer,flight-exporter,selftest}.ts + internal.ts（包内私有，不导出）
│   ├── dsh-host/                       # 【Layer 2】唯一可安装 DSH Bundle (初版预算 ≤ 1,650 LOC, esbuild 内联 core/engines; 实测见现场计数)
│   │   ├── package.json                #   dsh.bundle + dsh.client(对象) + exports['./client'] + 0 workspace:*
│   │   ├── cordis.patch.yml
│   │   ├── scripts/build.mjs           #   esbuild 自包含打包脚本（同步编入 client.js，即 packages/dsh-host/scripts/build.mjs）
│   │   ├── skills/                     #   严格 ≤ 4 按需 Skill (berry-scope / berry-execute / berry-review / berry-debug)
│   │   └── src/{index,dsh-types,capabilities,service,tools,commands,projection,plan-handlers,step-handlers,v2-*}.ts + bridges/{prompt-context,pre-step-gate,fs-intent-guard,fs-error-capture,tool-surface-restrict,firewall-post-exec,firewall-helpers,draft-repair-gate,violation-context,stop-gate,workflow-assess-gate,workflow-templates,v2-assess-helpers,goal-subagent,hmr-retainer}.ts
│   ├── client/                         # 【Layer 3a】纯浏览器极简前端 (设计预算 ≤ 250 LOC, 仅 Dock 胶囊, 编入 dsh-host/lib/client.js)
│   └── cli/                            # 【Layer 3b】opt-in CLI (设计预算 ≤ 450 LOC, 包内 scripts/build.mjs esbuild 打包, check/status/debt/rollback/selftest/export/migrate/auth-token)
├── extensions/                         # 两大独立可选扩展示范（dsh-berrycode-mutator / parallel，独立计账；v2.0 已退场 cockpit）
└── evals/                              # 消融基准与依赖方向/金丝雀 CI 门禁（不受核心代码健康门禁约束）
```

### 8.2 四阶段零倒挂路线图（v1.x 历史记录：设计预算 `1,900 + 3,550 + 1,300 + 450 = 7,200 LOC`、当时的 `≤ 7,500 LOC` 物理行数红线，v2.0.0 起由 §8.1 四维代码健康门禁取代；M4–M7 的现行约束见 §8.1，M4–M7 见 2.0 实施计划）

| 阶段 | 核心源码预算 | 核心交付物 | 硬性验收门禁 |
| --- | ---: | --- | --- |
| **M0：纯内核与契约骨架** | ~1,900 LOC | Monorepo 脚手架 + `@berrycode/core`（5 态 14 边 FSM、覆盖图、`verifyAssessmentTruth`、`event_hash`、`model-router`、R1–R4、3 桶 Flaky 分诊、Ports）+ CI 依赖方向 AST 门禁 | 100% 离线单测覆盖全部 14 边与异常分支；Layer 0 严格 0 Node I/O / 0 `@deepseek-ai/*` |
| **M1：最小闭环引擎 + DSH MVP（T0–T2）** | ~3,550 LOC<br>(M1a 2,400 + M1b 1,150) | `engines` 底座（仓外 SQLite + RAM 哨兵 + 迁移器、O(dirty) 对账 + `execHardenedGit`、传递测试闭包原地验证 + 机器报告 0 用例必红 + V8/LCOV + Flaky 2 探针、扩展 `diff-guard`、`native-analyzers`、`selftest` 12 腿）+ `dsh-host` MVP（自包含打包、Preset 动态探测、`skillCtx.plugin`、2 工具锁存、`tools/execute` 无条件对账、PTY/MCP 管控、`tokenMeter`、HMR） | 本机 DSH `0.2.2-rc.5` 隔离 Profile 实测：T0/T1 严格 0 B / P99 < 1.0ms；实拦仓外 DB 篡改、`bash` 抛错逃逸、硬链接穿透、0 用例假绿与 `update_goal(complete)` 绕过；12 腿 `selftest` 全绿 |
| **M2：UltraCode T3 引擎 + 极简 Dock** | ~1,300 LOC<br>(engines 550 + host 500 + client 250) | `forensics`（无损崩溃恢复 + 脱敏 `RecoveryBriefing`）+ `context-prewarmer`（L1 Living Reuse Catalog + 子代理预热包）+ `flight-exporter`（仓外战报 + `--curia`）+ `workflow-templates` & `workflow-assess-gate`（宿主直调 `workflowEngine.start()` + 四重物理证明 + 检查点分层 + 跨轮熔断）+ `goal-subagent`（动态模型路由）+ `packages/client` 单行 Dock | 实测 `/berry superctx` 跑通预研 → 一次性澄清 → 15+ 原子任务 → 分层评估；实拦空壳评估、模型自调 `amend` 与未评估关单；模拟 `SIGKILL` / `compaction` / `/berry amend` 在 **< 10s** 内无损续跑 |
| **M3：CLI、消融基准与可选扩展** | ~450 LOC | `packages/cli` + `/berry ablate` + 10–20 跨仓评测基准 + 独立可选扩展包示范（`dsh-berrycode-mutator`、`dsh-berrycode-cockpit`（v2.0.0 已退场）、`dsh-berrycode-parallel`，独立计账） | 通过 4 条发版红线：T0/T1 0 Token（`berry_plan` 自举入口不计）、诚实子代理全账本下 T2 ≤ +10% 且 T3 ≤ +20%（历史单一合并口径见 `ablation-eval-spec.md` §3.2 修订）、安全 100%、假阳性 < 2%、启动 < 3s |

### 8.3 测试分层：`fast` / `heavy`（CI 再拆 `heavy-a` / `heavy-b`）/ `all`（并集恒等于全量，CI 三路并行）

测试不再是一次单体长跑，而是两层互不重叠、且**并集恰等于全量**的集合；`heavy` 在 CI 上再按实测单文件成本做**静态 LPT（最长优先）双路分配**，得到 `heavy-a` / `heavy-b` 两个**真分区**分片（`a ⊎ b == heavy`，不删、不跳过任何用例）。层清单与分片归属唯一归属 [evals/helpers/test-tiers.ts](../evals/helpers/test-tiers.ts)，漂移守卫为 [evals/test-tier-integrity.test.ts](../evals/test-tier-integrity.test.ts)（漏项、重复、未归类文件一律判红；分片按成本重算比对、并要求关键分片不超过真实下界 `max(最大单文件, 总成本/2)` 的 15%），因此本文不手抄文件名、用例数或实测耗时。

| 层 / 选择器 | 目的 | 命令 | 边界 |
| --- | --- | --- | --- |
| `fast`（默认） | 日常开发内循环，目标几分钟内给出反馈 | `pnpm test`（等价 `BERRY_TEST_TIER=fast pnpm run test`） | **必须**承载全部正确性与安全不变量：R1 凭据、R2 逃逸/符号链接/嵌套子模块、R4 硬链接与测试锁定、控制面篡改、防火墙围栏、租约归属、哨兵完整性、提示词围栏 |
| `heavy` | 完整重层：真实大规模集成证明 | `pnpm run test:heavy` | 只放昂贵但真实的尺度证据；不得成为某条正确性/安全断言的唯一居所 |
| `heavy-a` / `heavy-b` | 重层在 CI 上的两个互补分片（按实测成本静态 LPT 分配，两片声明成本差 ≤ 1%） | `pnpm run test:heavy-a` / `pnpm run test:heavy-b` | 二者是 `heavy` 的真分区，并集恒等于 `heavy`；单独跑任一分片都不等于完整重层 |
| `all` | 全量，即 `fast ∪ heavy` | `pnpm run test:all`（等价未设置 `BERRY_TEST_TIER`） | 与分层前的完整套件逐项相等，不删任何测试 |

`BERRY_TEST_TIER` 的合法值是 `fast`、`heavy`、`heavy-a`、`heavy-b`、`all`（未设置等同 `all`）；未知值直接报错，不会静默跑零个文件。

**平衡原则**：正确性与安全不变量放在 fast 层，让坏构建或安全回归在内循环就被抓住；昂贵的真实尺度证明放在 heavy 层，让它们服务发版而不拖慢每次编辑。CI 是**三个无条件并行 job**：`fast`（内循环门禁，其 vitest 套件内已含 AST 依赖边界与 bundled CLI selftest，并额外执行消融套件）、`heavy-a`、`heavy-b`；任何一条失败本次 CI 即失败，墙钟取决于最慢的一条腿而非三路之和。同一 PR 的新提交会自动取消旧跑（`concurrency` 只按 PR 分组、`push`/`release` 不受影响），不让过时提交继续占用 runner。发版只做**一次**查证：`release.yml` 先按 `$GITHUB_SHA` 复用该提交已全绿的 CI 运行（`gh run watch`），仅在查不到时才以 `workflow_call` 调用同一份 `ci.yml` 兜底——发版验证与主 CI 永远是同一套门禁，不再维护两份步骤副本。两个重层分片由 `heavyShard()` 返回**静态 LPT 分配表**（数据而非派生：CI 必须确定性，守卫按声明成本重算 LPT 并与该表逐项比对），`heavy` 本身仍是完整重层，所以本地与脚本用 `pnpm run test:heavy` 的行为不变。`pnpm run verify` 固定走 `test:all`，不会因默认命令变快而丢掉 heavy 证明。

> ⚠️ **语义变更**：裸 `pnpm test` 自本条起只跑 fast 层，**不再等同于全量**。需要全量覆盖的脚本与发版检查必须显式使用 `pnpm run test:all`；CI 则以 `fast` + `heavy-a` + `heavy-b` 三个并行 job 覆盖同一全集，不依赖裸 `pnpm test`。显式导出的 `BERRY_TEST_TIER` 始终优先于脚本默认值。消融套件是第三维，在任意层下都需 `BERRY_INCLUDE_ABLATION=1` 才纳入（CI 的 `fast` job 通过 `pnpm run test:ablation` 单独执行）。
