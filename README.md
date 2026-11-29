# dsh-berrycode

> 面向 **DeepSeek Harness (DSH)** 的原生进程内工程自治控制面微内核——专供**精准编程、超长全自动稳定执行、大型项目深度开发、规范开发与反屎山架构治理**。
>
> **English Summary**: `dsh-berrycode` (package `v0.1.2`, architecture spec `v1.2.0`, MIT License) is an in-process engineering autonomy control plane for **DeepSeek Harness (DSH `0.2.x`)**. Everyday Q&A and small edits stay zero-overhead (T0/T1: 0 B prompt injection, 0 tools, no DB), while `/berry <objective>` (T2 Deep-Track) and `/ultracode <objective>` (T3 UltraCode) activate a 5-state out-of-repo SQLite FSM, R1–R4 pre-write guardrails, Diff-Guard & native analyzers, 3 on-demand tools (`berry_plan`, `berry_step`, `berry_recall`), 4 bundled skills, and a single-line Web `conversation.input.dock` capsule. Runs 100% locally with zero telemetry and no extra API key required.

![dsh-berrycode overview](./assets/screenshots/overview.png)

## 核心指标与设计预算

- **5 态 14 边 FSM**：`IDLE` / `SCOPING` / `EXECUTING` / `VERIFYING` / `PAUSED`
- **6 + 1 强类型仓外 SQLite 表**：`$DSH_HOME/berrycode/repos/<hash>/state.db`（WAL + 短同步事务 + RAM 哨兵防篡改 + `user_version` 在线迁移器）
- **≤ 3 按需工具（Run 内单向锁存）**：`berry_plan`、`berry_step`、`berry_recall`（T0/T1 = 0 工具，避免击穿 KV-Cache）
- **实测 ~7,385 LOC 核心生产源码（纯运行态 ~7,268 LOC，严守 ≤ 7,500 LOC 硬红线，余量 ~115 LOC，100% TypeScript）**：四层严格单向解耦微内核，Layer 0 零外部/零 Node I/O 依赖
- **T0 / T1 严格 0 B 隐身**：日常问答与局部小改零注入、零 Dock、热路径 P99 < 1.0ms
- **五大终极工程不变量**：
  1. **100% 不遗漏（Zero Omission）** — Requirement-to-Proof 覆盖图 + 人类独占令牌 `reconcileAmendment` 原子修订
  2. **100% 不走偏（Zero Drift）** — 仓外控制面 + 写前 4 条零误报红线（含敏感凭据与硬链接）+ 全非只读工具 O(dirty) 对账 + 加固 Git
  3. **100% 不屎山（Zero Slop）** — 5-Rung 逐级证伪 + `<100ms` Diff-Hunk 守卫 + 传递式测试底座闭包冻结 + 机器报告 0 用例必红 + V8/LCOV 覆盖率 + 3 桶 Flaky 鉴伪
  4. **架构优秀（Architectural Excellence）** — Opt-in 架构适应度 + Wave 0 契约前置 + 零 LLM 上下文预热与 Living Reuse Catalog + 宿主直调 `workflowEngine` 四重物理证明
  5. **可持续发展（Sustainable Compounding）** — FTS5 活体台账 + 无损崩溃取证恢复（MTTR < 10s）+ 仓外黑匣子战报导出 + 12 腿 `selftest` 与消融门禁

## 四档渐进开发体验

| 档位 | 命令 / 触发 | 典型场景 | 常驻 Prompt | 锁存工具 |
| --- | --- | --- | ---: | ---: |
| **T0: Ghost Chat** | 无活跃 Run + 问答/阅读 | 代码解释、架构讨论 | 0 B | 0 |
| **T1: Silent Fast-Path** | 无活跃 Run + 1–3 文件小改 | 快速修小 Bug、局部微调 | 0 B | 0 |
| **T2: Deep-Track** | `/berry <需求>` | 跨多文件功能、中大型重构（15m–2h） | ≤ 260/420 B | 2 |
| **T3: UltraCode Mode** | `/berry ultracode <目标>`（别名 `/ultracode`、`/berry marathon`） | 旗舰 100% 全自动大型研发：先深度 `workflow` 研究并**一次性澄清** → 无人值守 100% 闭环 → **每次进度评估强制走 `workflow` 模式** | ≤ 260/420 B | 3 |

## 文档与工作区规范

本项目文档采用 **Curia 2.7** 两根管理（规则入口见 [`AGENTS.md`](./AGENTS.md)，规范全文见 [`.agents/README.md`](./.agents/README.md)）：`docs/` 存放现行标准与外部事实，`.agents/` 存放计划、调研、决策笔记、技能与归档。

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — **《`dsh-berrycode` 终极架构白皮书（v1.2）》**（`Type: standard` / `v1.2.0`，经两轮 18-Agent 深度对抗审计与本机 DSH `0.2.2-rc.5` 源码核验收敛的唯一权威架构基线）
- [`docs/ULTRACODE_SPEC.md`](./docs/ULTRACODE_SPEC.md) — **《`UltraCode` 全自动旗舰模式协议规范（v1.2）》**（`Type: standard` / `v1.2.0`，宿主直调 `workflowEngine` 前置深度预研 → 一次性批量澄清 → 100% 零妥协研发 → 分层检查点强制评估与四重物理证明）
- [`.agents/plans/2026-11-28-m0-m3-implementation-plan.md`](./.agents/plans/2026-11-28-m0-m3-implementation-plan.md) — **《`dsh-berrycode` M0 到 M3 实施总计划》**（`Type: plan` / `done`）
- [`.agents/research/2026-11-28-benchmark-tools-and-dsh-source-survey.md`](./.agents/research/2026-11-28-benchmark-tools-and-dsh-source-survey.md) — **《七大标杆工具与 DSH 0.2.2-rc.5 源码级深度研究档案》**（`Type: survey`）
- [`.agents/research/2026-11-28-v1-2-adversarial-audit.md`](./.agents/research/2026-11-28-v1-2-adversarial-audit.md) — **《`dsh-berrycode` v1.1.0 二轮深度对抗审计与架构升维调研》**（`Type: survey`）
- [`.agents/research/2026-11-28-m3-ablation-results.md`](./.agents/research/2026-11-28-m3-ablation-results.md) — **《`dsh-berrycode` M3 消融评测与四条发版红线实测证据》**（`Type: evidence`）
- [`.agents/research/2026-11-28-wave1-15-hardening-and-release-readiness.md`](./.agents/research/2026-11-28-wave1-15-hardening-and-release-readiness.md) — **《`dsh-berrycode` Wave 1–15 加固收敛与发版就绪证据》**（`Type: evidence`）：
  - **Wave 58–60**：基于 `fe6b36e` + Wave 60 闭合 `W57-01` `structured_output` P1/P2 审计计数豁免精度修复与 `W57-AUD-01..03` 跨单元延后集成 Oracle `pendingReqs` 及 `^[^:]+:\d+$` 提示词正则修复，新增第 83 组 `snapshotJsonValue`/React `BerryDock`/Cordis-Proxy 契约套件 `evals/real-dsh-snapshotjson-and-berrydock.test.ts` 与第 84 组跨单元延后集成 Oracle E2E 套件 `evals/cross-unit-integration-oracle.test.ts`，核心五包体量稳守实测 `~7,385 LOC ≤ 7,500 LOC` 硬红线，全仓 `84` 组单元/E2E 套件 `1,210+` 条用例 + `1` 组消融套件 `3` 条用例 / `96` 次隔离运行 = `1,213+` 条总实证用例、`12/12` 实运行 Demo（总览见 [examples/README.md](./examples/README.md)）。
  - **Wave 56–57**：依据本机已安装 DSH `0.2.2-rc.5` `app.asar` 源码完成的全部 28 项真实宿主与 Web 客户端运行时契约修复及 6 项深水区收敛修复 `W56-01..W56-06`。
  - **Wave 54–55**：7 项桥接修复 `SG-01..03`/`PC-01..02`/`PR-01..02`、`v0.1.1` 真实 DSH `0.2.2-rc.5` 兼容与经典客户端包及商店资产（`assets/icon-180.png`、`assets/screenshots/overview.png`、`packages/dsh-host/screenshots.json`）、线上自动构建发布的 GitHub Release `v0.1.1`（`dsh-berrycode-0.1.1.tgz`、`berrycode-cli-0.1.1.tgz`、`SHA256SUMS.txt`）与第 81–82 组套件 `evals/stop-gate-and-projection-stress.test.ts`/`evals/v011-dsh-runtime-compat.test.ts`。
  - **Wave 50–53**：发版工程化、跨制品互操作与崩溃恢复互操作收敛及三线零缺陷认证：`packages/` 核心 Wave 15/27 + `extensions/` 3 插件 Wave 31 + `build/packaging` 跨平台构建锁 Wave 40 均达成 `certifiedClean: true`、0 P0 / 0 P1，基线提交 `f605edb` / `tag: v0.1.1`，完成 DSH 插件市场元数据与 `v0.1.1` Tarball 安装契约、`v*.*.*` Tag 触发自动化发版流水线 `.github/workflows/release.yml` 与加固打包脚本 `scripts/pack-release.mjs`（含 `SHA256SUMS.txt` 校验和与 `pnpm run release:pack`）、双解包发版制品互操作 E2E `dsh-berrycode-0.1.1.tgz <-> berrycode-cli-0.1.1.tgz`（共享真实仓外 `state.db`）、第 80 组宿主/CLI 崩溃恢复互操作 E2E 套件 `evals/cli-host-crash-recovery-interop.test.ts`（`68b2275`，验证宿主 `SIGKILL` → CLI `status`/`rollback` → 冷启动宿主 `/berry resume` → CLI `export --curia` 与双向防篡改检测）、`5/5` 可发布包仓外解包独立运行实证含全部 3 个官方扩展 `files: ["src"]` 白名单与 6 陷阱恶意 Git 配置防线压测。
  - **Wave 45–47**：全 6 个 CLI 子命令锚定 Git toplevel 与链接 worktree 导出隔离、`esbuild` `absWorkingDir: pkgRoot` 实现 CWD 无关稳定分块哈希、宿主层全量零泄漏 `onRunCleared`（覆盖全部 12 张运行时 Map + `ToolHostMemory` + `workflow-assess-gate` + `usageBaselines`/`meter`/`runGoals`）与 20-Run / 20-HMR / 200-Turn 长会话耐久压测套件。
  - **Wave 1–44**：涵盖真实 `dsh-berrycode` Monorepo 克隆自举 Dogfooding E2E、面向 pnpm/Turbo/Nx Monorepo 的 Rung 2 分包 `tsconfig.json` 自动发现、`berrycode check` 未跟踪文件 Diff-Guard 与增量 Monorepo `tsc` 校验（零 `node:sqlite`）、仓库洁净度与 Tarball 审计、9 项打包与构建修复 `REL-01..REL-09`、跨平台 `macOS`/`Linux`/`win32` 原子属主令牌构建锁 `.lib-publish.lock`（消除 `win32` 忙等与 `STATUS_DELETE_PENDING` 竞态）+ 分块先于入口发布 + `SIGINT`/`SIGTERM` 原子构建脚本、`8/8` 工作区严格类型检查含全部 3 个扩展、3 会话同仓并发与在线 HMR 接管 E2E、真实浅克隆 / `160000` 子模块 / 5,000 行 Diff `5ms` / WAL 重启压测、4 进程并发构建加读者压测、`BerrycodeConfig` 配置矩阵与 100 事件客户端 Dock 压测、Quickstart 与文档链接契约套件、全 6 子命令运维 CLI E2E、四插件全栈集成、上下文经济学与 KV-Cache 硬上限合规、企业治理/4-Run 历史生命周期/Skills 对齐、5 大混沌/故障注入与 200 例 `0.0%` 假阳性语料、本机 DSH `0.2.2-rc.5` 真机实测、链接 `git worktree` 与千文件 50 任务规模基准。

## 目录结构

- `packages/core`（Layer 0）：`@berrycode/core` 纯领域内核（零 Node I/O、零外部依赖，5 态 14 边 FSM、覆盖图、`verifyAssessmentTruth`、SHA-256 事件链、微胶囊、风险路由、R1–R4 与 3 桶 Flaky 归约）。
- `packages/engines`（Layer 1）：`@berrycode/engines` 确定性引擎（仓外 SQLite + RAM 哨兵 + 在线迁移器、O(dirty) 毫秒对账 + `execHardenedGit`、Diff Guard、含 pnpm/Turbo/Nx Monorepo 分包 `tsconfig.json` 发现的 Rung 2 原生分析器、传递测试闭包原地验证、架构适应度 `arch-fitness.ts`、崩溃取证、零 LLM 预热、战报导出与 12 腿自检）。
- `packages/dsh-host`（Layer 2）：`dsh-berrycode` 唯一可安装 DSH 自包含 Bundle（esbuild 固定 `absWorkingDir: pkgRoot` 实现 CWD 无关稳定分块哈希，搭配跨平台 `macOS`/`Linux`/`win32` 原子属主令牌构建锁 `.lib-publish.lock` 与 `SIGINT`/`SIGTERM` 原子构建发布；宿主运行时具备完整 `onRunCleared` 零泄漏回收机制，覆盖全部 12 张运行时 Map、`ToolHostMemory`、`workflow-assess-gate` 及 `usageBaselines`/`meter`/`runGoals`；含 `cordis.patch.yml`、`screenshots.json`、4 按需 Skill、`lib/index.js`、经典非 ESM `window.__ModuleLoader__.load` 浏览器客户端包 `lib/client.js`，零 runtime `workspace:*`）。
- `packages/client`（Layer 3a）：纯浏览器单行 `conversation.input.dock` 胶囊（T0/T1 零渲染）。
- `packages/cli`（Layer 3b）：`@berrycode/cli` 独立可选命令行（`check / status / debt / rollback / selftest / export`，全 6 个子命令均锚定 Git toplevel 并实现链接 worktree 导出隔离；其中 `berrycode check` 支持未跟踪文件 Diff-Guard 与增量 Monorepo `tsc` 且全程零 `node:sqlite`；零运行时 `workspace:*`、`esbuild` 固定 `absWorkingDir: pkgRoot` 实现 CWD 无关分块哈希、跨平台 `macOS`/`Linux`/`win32` 原子属主令牌构建锁 `.lib-publish.lock` + 分块先于 `bin.js` 发布 + `SIGINT`/`SIGTERM` 原子构建及陈旧分块清理、真延迟 `node:sqlite` 代码分割，`packages/cli/lib/bin.js` 零静态 `node:sqlite`，永不修改 `.git/hooks/`）。
- `extensions/`：三大独立可选编程参考扩展（`dsh-berrycode-mutator`、`dsh-berrycode-cockpit`、`dsh-berrycode-parallel`，均纳入 `pnpm-workspace.yaml`、配置 `files: ["src"]` 发布白名单并参与全仓 `8/8` 严格类型检查与 `5/5` 仓外解包实测，通过 `inject = ['berrycode']` 以代码方式挂载，独立计账，非独立 `dsh plugin add` 安装包）。
- `evals/`：四层 AST 依赖方向门禁（`arch-boundaries.test.ts`）与 16 项跨仓 A/B 消融套件（`ablation-suite/`）。
- `LICENSE`：MIT 开源许可证。
- `.github/workflows/ci.yml`：CI 门禁流水线（`build`、`verify`、`selftest` 与 `check-docs --strict`）。
- `.github/workflows/release.yml`：`v*.*.*` Tag 触发的自动化发版与 `SHA256SUMS.txt` 校验流水线（自动构建并发布线上 GitHub Release `v0.1.2`，包含 `dsh-berrycode-0.1.2.tgz`、`berrycode-cli-0.1.2.tgz` 与 `SHA256SUMS.txt`）。
- `scripts/pack-release.mjs`：加固发版打包与 `SHA256SUMS.txt` 校验和脚本（原子产出 `dsh-berrycode-0.1.2.tgz`、`berrycode-cli-0.1.2.tgz` 与 `SHA256SUMS.txt`，根级入口 `pnpm run release:pack`）。

## 安装插件（DSH）

从 GitHub Release 预构建包直接安装（免 npm、免源码构建；本仓为 Monorepo 且不追踪构建产物 `packages/*/lib/`，请使用下方 Release `.tgz` 而非 `github:miuiadmin/dsh-berrycode` 源码直装；兼容 DSH `>=0.2.0-rc.2 <0.2.1 || >=0.2.1-0 <0.2.2 || >=0.2.2-0 <0.3.0-0` 与 Node `>=22.19.0`）：

```bash
# Web Profile（包含单行 conversation.input.dock 胶囊）
dsh plugin --profile web add https://github.com/miuiadmin/dsh-berrycode/releases/download/v0.1.2/dsh-berrycode-0.1.2.tgz

# Headless 或 TUI Profile
dsh plugin --profile headless add https://github.com/miuiadmin/dsh-berrycode/releases/download/v0.1.2/dsh-berrycode-0.1.2.tgz
```

安装完成后重启对应 DSH 实例（如 `dsh web`），即可在对话中使用 `/berry <目标>`、`/berry ultracode <目标>`（别名 `/ultracode`）、`/berry status`、`/berry review`、`/berry assess`、`/berry pause`、`/berry resume`、`/berry amend`、`/berry export` 与 `/berry selftest`。

卸载与清理（Uninstall）：

```bash
dsh plugin --profile web remove dsh-berrycode
dsh plugin --profile headless remove dsh-berrycode
# 可选：清理仓外状态数据库与导出报告（$DSH_HOME/berrycode/）
```

隐私与本地运行声明（Privacy & Local-Only Execution）：本插件 100% 在本机 DSH 进程内运行，**零遥测、零主动外联请求、无需任何额外第三方 API Key**（完全复用 DSH 当前配置的模型）；所有控制面状态仅保存在仓外 `$DSH_HOME/berrycode/repos/<hash>/state.db`（目录 `0700`、文件 `0600`），T0/T1 日常使用不写入目标仓库也不创建数据库。

## 快速开始与验证

```bash
pnpm install
pnpm run build
pnpm run verify
node packages/cli/lib/bin.js selftest
```

本机 DSH `0.2.2-rc.5` 隔离 Profile 安装与验证（详见 [`.agents/skills/dsh-local-dev/RUNBOOK.md`](./.agents/skills/dsh-local-dev/RUNBOOK.md)）：

```bash
dsh --profile berry-dev --from-default-profile headless --dump-default-config > /dev/null
dsh plugin --profile berry-dev add link:"$(pwd)/packages/dsh-host"
dsh --profile berry-dev --dump-config | rg -n "dsh-berrycode"
```

## 可运行示例

以下 `12/12` 实运行示例（完整目录与运行指南见 [examples/README.md](./examples/README.md)）均在隔离临时 Git 仓库与仓外 `$DSH_HOME` 中运行并在退出时自动清理，不会污染当前仓库：

```bash
node examples/run-demo.mjs
node examples/run-extensions-demo.mjs
node examples/run-crash-recovery-demo.mjs
node examples/run-monorepo-demo.mjs
node examples/run-security-gauntlet-demo.mjs
node examples/run-amend-flaky-demo.mjs
node examples/run-storage-resilience-demo.mjs
node examples/run-subagent-steering-demo.mjs
node examples/run-fuzz-and-dock-demo.mjs
node examples/run-full-lifecycle-t0-to-t3-demo.mjs
node examples/run-polyglot-monorepo-demo.mjs
node examples/run-ci-pipeline-and-budget-demo.mjs

# 或一键顺序运行全部 12 个示例
pnpm run demo:all
```

- [`examples/run-demo.mjs`](./examples/run-demo.mjs)：端到端演示 T3 UltraCode 启动、预研与澄清、防火墙纠偏回滚、`node --test` 与 V8 覆盖率验证、宿主直调 P1–P4 评估、结案与战报导出。
- [`examples/run-extensions-demo.mjs`](./examples/run-extensions-demo.mjs)：演示通过 `inject = ['berrycode']` 同时挂载三大官方可选扩展——`dsh-berrycode-mutator` 捕获并击杀 `>=` 边界变异、`dsh-berrycode-cockpit` 提供只读 `/api/berrycode.v1/status` 投影、`dsh-berrycode-parallel` 在隔离 Git worktree 槽位中验证并提交集成后清理。
- [`examples/run-crash-recovery-demo.mjs`](./examples/run-crash-recovery-demo.mjs)：演示 T3 UltraCode 在 `EXECUTING` 期遭遇 `SIGKILL` 崩溃后的无损取证恢复——清理过期 `.git/index.lock`、创建 `refs/berrycode/crash/...` 且不移动 `HEAD`、保留人类 WIP 文件、还原受管文件并输出 ≤ 1,536 B 脱敏 `RecoveryBriefing`，随后经 `/berry review` 拦截 `as any` 缺陷、完成修复验证与 P1–P4 结案并导出 `IDLE` 后 JSON 战报。
- [`examples/run-monorepo-demo.mjs`](./examples/run-monorepo-demo.mjs)：演示三包 Monorepo（`packages/shared`、`packages/billing`、`packages/gateway`）架构治理与跨包波纹失效——Wave 0 `.berrycode/arch-manifest.yaml` 拦截向上非法导入并自愈入库 L1 Living Reuse Catalog、`ContextPrewarmerEngine.buildSubagentPack`（≤ 2,200 B）预热下游 `packages/billing`、修改共享原语经 `dep_index` 自动标脏 `orc-billing`（`stale_by_ripple`）并拦截提前 `close`、重跑复证后结案，最后经编译态 CLI `check` 与 `export --curia` 产出并通过真 `check-docs.mjs --strict` 校验。
- `examples/run-security-gauntlet-demo.mjs`：端到端演示安全防线与红线拦截闯关验证。
- [`examples/run-amend-flaky-demo.mjs`](./examples/run-amend-flaky-demo.mjs)：演示运行期 `/berry amend` 人类独占修订（含 A3 `amendment` 门禁、取消在途子代理与物理清理 `dep_index`）、2 探针 Flaky 鉴伪（`SUSPECTED_FLAKE` 不耗 `retry_rung` 隔离记债对比 `FLAKY_REGRESSION` 触发 `FIX_RACE`）、HMR 重启跨会话恢复 `last_failure_sig` 实现 R0 直跳 R2 派发 `frontier` 正交子代理，以及 `/berry retire-debt <noteId>` 人类授权清债与 P1–P4 结案。
- [`examples/run-storage-resilience-demo.mjs`](./examples/run-storage-resilience-demo.mjs)：演示五阶段仓外存储韧性与防篡改控制面——`0700` 目录 / `0600` 文件的仓外 `state.db`、FTS5 台账检索与 SHA-256 不可变事件链校验（`verifyEventHashChain`），`v1` 至 `v5` 无损在线迁移（含 WAL 检查点、`0600` 权限 `.bak` 自动裁剪至 `<= 3` 份、`PRAGMA foreign_key_check` 零违例与 100% 行保留），`user_version = 99` 前向兼容拒绝（`SCHEMA_VERSION_TOO_NEW` 且文件逐字节不变），带外 `DatabaseSync` 篡改与 inode 替换触发 RAM 三元组哨兵失败关闭（`CONTROL_PLANE_TAMPERED`），以及编译态 CLI `status`、`debt` 与 `export --json` 在健康库返回退出码 `0`、在篡改或损坏库失败关闭返回退出码 `1`。
- `node examples/run-subagent-steering-demo.mjs`：演示 T3 UltraCode 子代理派发、运行期纠偏引导（steering）与上下文预热闭环。
- [`examples/run-fuzz-and-dock-demo.mjs`](./examples/run-fuzz-and-dock-demo.mjs)：演示 200 组确定性随机对抗 Fuzz 压测（覆盖 `compileCapsule` 字节上限、`sha256Hex` 差分一致性、`runDiffGuard`、`redactSensitiveText`、`evaluateWrite` 与 `evaluateShell`，零崩溃且 100% 字节合规）与编译态浏览器 Dock 客户端（`packages/dsh-host/lib/client.js`）全 7 态单行投影走查（`T0`、`T1`、`T2 SCOPING`、`T3 EXECUTING`、`VERIFYING` 含 `assessDue`、`PAUSED` 含 XSS/ANSI 净化与 `IDLE`）及斜杠命令回派验证。
- [`examples/run-full-lifecycle-t0-to-t3-demo.mjs`](./examples/run-full-lifecycle-t0-to-t3-demo.mjs)：在同一隔离仓库内按序走完四档渐进生命周期——T0 Ghost Chat（0 B 胶囊、0 锁存工具、0 数据库落盘、Dock 隐藏且钩子延迟 < 1ms）、T1 Silent Fast-Path（单文件编辑 0 B / 0 工具 / 0 数据库，同时执行前静默拦截 R1 `.env` 与 R3 `curl | sh`）、T2 Deep-Track（锁存 2 工具、纯数据胶囊 ≤ 260 B、`Dock=T2` 锁盘并经 `node --test` 验证结案回 `IDLE`）与 T3 UltraCode（锁存 3 工具含 `berry_recall`、Preflight 与 `ask_user_question` 澄清、`node --test` 与 V8 覆盖率、A1 `slice_closeout`、P1–P4 `final_100pct` 结案，以及经编译态 CLI `export --curia` 通过 `check-docs.mjs --strict` 校验）。
- `node examples/run-polyglot-monorepo-demo.mjs`：演示四语言多语种 Monorepo 协同研发与治理闭环（TypeScript/JS + Python + Go + Rust/Cargo），覆盖跨语言架构适应度、原生分析与测试门禁、依赖波纹失效、编译态 CLI 校验与战报导出。
- `node examples/run-ci-pipeline-and-budget-demo.mjs`：演示第 12 个生产级熔断与治理闭环示例——覆盖债项上限 `upgrade_due` 门禁、美元/工时预算熔断器、`REMEDIATION_LIMIT_REACHED` → `/berry amend` 人工救援恢复与编译态 CLI 生产门禁校验，补齐 `12/12` 完整示例矩阵。
- `pnpm run demo:all`：按顺序一键执行上述全部 12 个可运行示例。

## 当前阶段

- **Status**：M0–M3 与 Wave 1–60 对抗加固及发版就绪全线收敛（`v1.2.0`，基线提交 `fe6b36e` + Wave 60 / `tag: v0.1.1`，线上 GitHub Release `v0.1.1` 已由 `.github/workflows/release.yml` 自动构建发布，附带 `dsh-berrycode-0.1.1.tgz`、`berrycode-cli-0.1.1.tgz` 与 `SHA256SUMS.txt`，达成全三平面零缺陷收敛认证：`packages/` 核心 Wave 15/27 + `extensions/` 3 插件 Wave 31 + `build/packaging` 跨平台构建锁 Wave 40 均达成 `certifiedClean: true`、0 P0 / 0 P1）：
  - **Wave 33**：`12/12` 实运行示例矩阵与 Wave 40 指南 [examples/README.md](./examples/README.md)。
  - **Wave 34**：打包与构建 9 项修复 `REL-01..REL-09`。
  - **Wave 35**：三会话同仓并发与在线 HMR 接管 E2E。
  - **Wave 36–37**：原子属主令牌构建锁 `.lib-publish.lock`（`renameSync` + 非递归 `rmdirSync`）加分块先于入口发布与 `SIGINT`/`SIGTERM` 清理、真实浅克隆 / `160000` 子模块 / 5,000 行 Diff `5ms` / WAL 重启压测与 4 进程并发构建加读者压测套件。
  - **Wave 38–39**：跨平台（`macOS`/`Linux`/`win32`）原子构建锁争用修复与 `BerrycodeConfig` 配置矩阵及 100 事件客户端 Dock 压测套件。
  - **Wave 40–41**：消除 `win32` 忙等与 `STATUS_DELETE_PENDING` 竞态并新增 Quickstart 与文档链接契约及仓洁净度/双 Tarball 审计套件。
  - **Wave 42–44**：新增真实 `dsh-berrycode` Monorepo 克隆自举 Dogfooding E2E、面向 pnpm/Turbo/Nx Monorepo 的 Rung 2 分包 `tsconfig.json` 自动发现与浅/全量 CI 自举对齐，以及 `berrycode check` 未跟踪文件 Diff-Guard 与增量 Monorepo `tsc` 校验且全程零 `node:sqlite`。
  - **Wave 45–47**：将全 6 个 CLI 子命令统一锚定至 Git toplevel 并实现链接 worktree 导出隔离，固定 `esbuild` `absWorkingDir: pkgRoot` 保障 CWD 无关稳定分块哈希，建成宿主层全量零泄漏 `onRunCleared` 回收机制（覆盖全部 12 张运行时 Map + `ToolHostMemory` + `workflow-assess-gate` + `usageBaselines`/`meter`/`runGoals`）并新增 20-Run / 20-HMR / 200-Turn 长会话耐久压测套件。
  - **Wave 48–49**：为全部 3 个官方可选扩展补齐 `files: ["src"]` 发布白名单并达成 `5/5` 可发布包仓外解包独立运行实证，同时新增 6 陷阱恶意 Git 配置防线压测。
  - **Wave 50–53**：补齐 DSH 插件市场元数据与发版 Tarball 安装契约、落地 `v*.*.*` Tag 触发自动化发版流水线 `.github/workflows/release.yml` 与加固打包脚本 `scripts/pack-release.mjs`（含 `SHA256SUMS.txt` 校验和与 `pnpm run release:pack`）、新增双解包发版制品跨包互操作 E2E `dsh-berrycode-0.1.1.tgz <-> berrycode-cli-0.1.1.tgz`（共享真实仓外 `state.db`）及第 80 组宿主/CLI 崩溃恢复互操作 E2E 套件 `evals/cli-host-crash-recovery-interop.test.ts`（`68b2275`，验证宿主 `SIGKILL` → CLI `status`/`rollback` → 冷启动宿主 `/berry resume` → CLI `export --curia` 与双向防篡改检测）。
  - **Wave 54–55**：闭合 7 项停机门禁/提示上下文/会话投影桥接修复（`SG-01..03`、`PC-01/02`、`PR-01/02`），交付 `v0.1.1` 真实 DSH `0.2.2-rc.5` 运行时兼容、经典非 ESM 浏览器客户端包 `lib/client.js`（`window.__ModuleLoader__.load`）、精确语义化预发布范围 `engines.dsh` 与商店资产（`assets/icon-180.png`、`assets/screenshots/overview.png`、`packages/dsh-host/screenshots.json`），并新增第 81 组停机门禁与胶囊/Dock 一致性压测套件 `evals/stop-gate-and-projection-stress.test.ts` 及第 82 组 `v0.1.1` 运行时兼容 E2E 套件 `evals/v011-dsh-runtime-compat.test.ts`。
  - **Wave 56–57**：对照本机已安装 DSH `0.2.2-rc.5` `app.asar` 源码完成全部 28 项真实宿主与 Web 客户端运行时契约修复，并闭合 6 项深水区真实运行时回归 `W56-01..W56-06`（`snapshotJsonValue` 无损 JSON 序列化防非枚举属性与数组 `toString` 装饰、Cordis 未注入 `ctx.get()` 代理守卫、封装 `{ type: 'chunk', chunk: { type: 'usage' } }` 计量解包、`GoalView.phase` 释放判据及 `subagent_fallback` 去固定名防 `DUPLICATE_AGENT_NAME`），同步恢复安全核心 LOC 余量。
  - **Wave 58–60**（`fe6b36e` + Wave 60）：闭合 `W57-01`（`structured_output` 从 P1/P2 只读审计工具调用计数豁免同时保留合法返回通道，杜绝计数虚增）与 `W57-AUD-01..03`（跨单元延后集成 Oracle `pendingReqs` 延后判据与 `^[^:]+:\d+$` 裸仓内相对 `path:line` 提示词正则约束修复），并新增第 83 组 `snapshotJsonValue`/React `BerryDock`/Cordis-Proxy 契约套件 `evals/real-dsh-snapshotjson-and-berrydock.test.ts` 与第 84 组跨单元延后集成 Oracle E2E 套件 `evals/cross-unit-integration-oracle.test.ts`。
  - **核心体量与验收基线**：核心五包体量实测 `~7,385 LOC`（纯运行态 `~7,268 LOC`，严守 `≤ 7,500 LOC` 硬红线，余量 `~115 LOC`），全仓 `8/8` 工作区包（含全部 3 个可选扩展 `mutator`、`cockpit`、`parallel` 且统一 `node >= 22.19.0` 与 `files: ["src"]`）均纳入 `pnpm-workspace.yaml` 并通过严格 `typecheck`。
  - **发布包与全量验证**：完成 `5/5` 可发布包（`dsh-berrycode`、`@berrycode/cli` 及全部 3 个官方可选扩展）仓外解包实证、6 陷阱恶意 Git 配置防线验证与跨平台（`macOS`/`Linux`/`win32`）原子属主令牌构建锁 `.lib-publish.lock` 发布及陈旧分块清理，全部通过 AST 依赖方向门禁、`84` 组测试（`1,210+` 用例）+ `16` 项消融（`1` 组消融套件 `3` 条 `n = 3` 用例 / `96` 次隔离运行，合计 `1,213+` 条总实证用例）+ 12 腿 CLI `selftest`（`12/12`）+ `12/12` 一键 Demo（`pnpm run demo:all`，索引见 [examples/README.md](./examples/README.md)，含 TypeScript/JS + Python + Go + Rust/Cargo 四语言多语种 Monorepo 与债项上限/预算熔断/`REMEDIATION_LIMIT_REACHED` → `/berry amend` 救援及编译态 CLI 生产门禁演示）。
  - **专项压测与真机覆盖**：20-Run / 20-HMR / 200-Turn 长会话零泄漏耐久压测 + 真实 `dsh-berrycode` Monorepo 克隆自举 Dogfooding E2E + 3 会话同仓并发与在线 HMR 接管 E2E + 真实浅克隆/`160000` 子模块/5,000 行 Diff `5ms`/WAL 重启压测 + 4 进程并发构建加读者压测 + `BerrycodeConfig` 配置矩阵与 100 事件客户端 Dock 压测 + Quickstart 与文档链接契约及仓洁净度/双 Tarball 审计 + 全 6 子命令运维 CLI E2E + 四插件全栈集成，覆盖上下文经济学与 KV-Cache 硬上限合规、企业治理与 4-Run 历史生命周期及 Skills 契约对齐、跨工具钩子链、5 大混沌/故障注入与 200 例 `0.0%` 假阳性语料、组合不变量、统一 `O(N)` `scan(pre)` 防火墙、`OAuth2`/`HTTPOAUTH` Diff-Guard、生产边界、Racy-Git、Unicode 与多仓隔离，完成真延迟 `node:sqlite` CLI 代码分割（`packages/cli/lib/bin.js` 零静态 `node:sqlite`）、真实链接 `git worktree` 端到端验证及本机 DSH `0.2.2-rc.5` 独立 `.tgz` 隔离 `DSH_HOME` 真机 headless/web 零告警激活与 T0 零落盘验证，四条发版红线全部绿灯。
