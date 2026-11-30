# `dsh-berrycode` 可运行示例目录

本目录收录 `dsh-berrycode` 全部 57 个端到端实机可运行示例脚本，按 [package.json](../package.json) 中 `scripts["demo:all"]` 的顺序覆盖从 `T0` 到 `T3`、核心四层架构、三大官方可选扩展、安全红队闯关、仓外存储韧性、多语言 Monorepo、生产级熔断门禁到超大规模企业级项目的完整闭环。

## 快速开始

在仓库根目录执行构建并一键串联运行全部 57 个示例（需 `Node >= 22.19.0`，零仓库污染）：

```bash
pnpm run build && pnpm run demo:all
```

如需单独运行某个示例、四十五大规模化专项命令或执行其对应的 Vitest 回归测试，可使用以下命令：

```bash
# 运行单个端到端示例（若尚未构建，脚本会自动补构所需 Bundle）
node examples/run-demo.mjs

# 单独运行四十五大规模化大型项目示例
pnpm run demo:saas
pnpm run demo:microservices
pnpm run demo:legacy
pnpm run demo:nextjs
pnpm run demo:aiml
pnpm run demo:fincore
pnpm run demo:compiler
pnpm run demo:k8s
pnpm run demo:ecommerce
pnpm run demo:game
pnpm run demo:banking
pnpm run demo:mega
pnpm run demo:iot
pnpm run demo:media
pnpm run demo:erp10k
pnpm run demo:hipaa
pnpm run demo:fintech
pnpm run demo:robotics12k
pnpm run demo:devtools
pnpm run demo:telecom
pnpm run demo:cloud15k
pnpm run demo:biotech
pnpm run demo:aerospace
pnpm run demo:social20k
pnpm run demo:defi
pnpm run demo:adas
pnpm run demo:search25k
pnpm run demo:openbanking
pnpm run demo:sparsewt
pnpm run demo:logistics30k
pnpm run demo:tsrefs
pnpm run demo:scada
pnpm run demo:adtech35k
pnpm run demo:edtech
pnpm run demo:siem
pnpm run demo:exchange40k
pnpm run demo:quant
pnpm run demo:superapp
pnpm run demo:telco50k
pnpm run demo:gameserver
pnpm run demo:insurance
pnpm run demo:cdn60k
pnpm run demo:rebase
pnpm run demo:bundle
pnpm run demo:iot70k

# 运行单个示例对应的 Vitest 回归套件
pnpm vitest run evals/demo-script.test.ts
```

## 57 个示例索引

下表按 [package.json](../package.json) 的 `demo:all` 执行顺序排列，每一项均附脚本相对路径、覆盖档位与架构层、核心验证能力及对应的回归测试文件：

| # | 示例脚本 | 覆盖档位 / 层级 | 核心验证能力 | Vitest 回归测试 |
| ---: | --- | --- | --- | --- |
| 1 | [run-demo.mjs](./run-demo.mjs) | `T3` / `L0–L2` + `L3a` | UltraCode 启动、Preflight 预研与澄清、计划锁存、防火墙越界拦截与回滚、真实 `node --test` 与 V8 覆盖率、L1 复用台账、宿主直调 P1–P4 评估及结案战报导出。 | [demo-script.test.ts](../evals/demo-script.test.ts) |
| 2 | [run-extensions-demo.mjs](./run-extensions-demo.mjs) | `T3` / `L2` + 三大扩展 | 通过 `inject = ['berrycode']` 同时挂载三大官方可选扩展：`mutator` 捕获并击杀 `>=` 边界变异、`cockpit` 提供只读 `/api/berrycode.v1/status` 与侧栏抽屉、`parallel` 在隔离 Git worktree 槽位完成验证、集成与清理。 | [extensions-demo.test.ts](../evals/extensions-demo.test.ts) |
| 3 | [run-crash-recovery-demo.mjs](./run-crash-recovery-demo.mjs) | `T3` / `L0–L2` | `EXECUTING` 期模拟 `SIGKILL` 崩溃后的 `/berry resume` 无损取证恢复（清理过期 `.git/index.lock`、创建 `refs/berrycode/crash/...` 且不移动 `HEAD`、保留人类 WIP、产出 ≤ 1,536 B 脱敏简报）、`/berry review` 反屎山拦截、修复复证与 `IDLE` 后 JSON 战报导出。 | [crash-demo.test.ts](../evals/crash-demo.test.ts) |
| 4 | [run-monorepo-demo.mjs](./run-monorepo-demo.mjs) | `T3` / `L0–L2` + `L3b` | 三包 Monorepo（`shared`、`billing`、`gateway`）Wave 0 架构清单门禁与 L1 复用台账、`ContextPrewarmerEngine`（≤ 2,200 B）下游预热、跨包 `dep_index` 波纹失效（`stale_by_ripple`）拦截提前结案并复证，以及编译态 CLI `check`、`export --curia` 通过真 `check-docs.mjs --strict`。 | [monorepo-demo.test.ts](../evals/monorepo-demo.test.ts) |
| 5 | [run-security-gauntlet-demo.mjs](./run-security-gauntlet-demo.mjs) | `T3` / `L0–L2` 安全防线 | 12 项红队攻击全拦截：R1 凭据与控制面外泄、R2 符号链接越界与嵌套 `.git`、R3 混淆管道与破坏性命令、R4 仓内软链与 POSIX 硬链穿透、`git update-index --skip-worktree`、带外 SQLite 篡改 RAM 哨兵、Diff Guard 测试嗅探后门、伪造测试报告与 0 用例拒收、模型越权修订与清债，以及空壳 `workflow` 与幻觉路径拒收。 | [security-demo.test.ts](../evals/security-demo.test.ts) |
| 6 | [run-amend-flaky-demo.mjs](./run-amend-flaky-demo.mjs) | `T3` / `L0–L2` 修订自愈 | 运行期人类独占 `/berry amend`（含 A3 门禁、在途子代理取消与 `dep_index` 物理清理）、2 探针 Flaky 鉴伪（`SUSPECTED_FLAKE` 隔离记债对比 `FLAKY_REGRESSION` 触发 `FIX_RACE`）、重启保留 `lastFailureSig` 实现 R0 → R2 正交 `frontier` 子代理派发，以及 `/berry retire-debt <noteId>` 人工清债与 P1–P4 结案。 | [amend-flaky-demo.test.ts](../evals/amend-flaky-demo.test.ts) |
| 7 | [run-storage-resilience-demo.mjs](./run-storage-resilience-demo.mjs) | `T3` / `L0–L2` + `L3b` 存储 | 五阶段仓外存储韧性：`0700` / `0600` 权限 `state.db` 与 FTS5 台账及 SHA-256 不可变事件链校验、`v1` → `v5` 无损在线迁移与 `.bak` 裁剪、`user_version = 99` 前向兼容拒绝（`SCHEMA_VERSION_TOO_NEW`）、带外篡改触发 RAM 三元组哨兵失败关闭（`CONTROL_PLANE_TAMPERED`），以及编译态 CLI 健康退出 `0` 与篡改失败关闭退出 `1`。 | [storage-demo.test.ts](../evals/storage-demo.test.ts) |
| 8 | [run-subagent-steering-demo.mjs](./run-subagent-steering-demo.mjs) | `T3` / `L0–L2` 多代理 | 零税微胶囊与子代理只读隔离、5 类风险感知模型路由（Wave 0 架构、`auth` 高危路径、R2 正交排障与经济机械路由）、零 LLM 4 路预热包（≤ 2,200 B）与 L1 复用台账，以及多跳 4 桶 Token 汇总与顽固孙子代理修订重挂父节点。 | [subagent-demo.test.ts](../evals/subagent-demo.test.ts) |
| 9 | [run-fuzz-and-dock-demo.mjs](./run-fuzz-and-dock-demo.mjs) | `T0–T3` / `L0–L2` + `L3a` | 200 组确定性随机对抗 Fuzz 压测（覆盖 `compileCapsule` 字节上限、`sha256Hex` 差分一致性、`runDiffGuard`、`redactSensitiveText`、`evaluateWrite` 与 `evaluateShell`）及编译态浏览器 Dock（`packages/dsh-host/lib/client.js`）全 7 态单行投影走查、XSS 与 ANSI 净化和斜杠命令回派。 | [fuzz-dock-demo.test.ts](../evals/fuzz-dock-demo.test.ts) |
| 10 | [run-full-lifecycle-t0-to-t3-demo.mjs](./run-full-lifecycle-t0-to-t3-demo.mjs) | `T0 → T3` / `L0–L3` 全栈 | 同仓按序走完四档渐进生命周期：`T0` Ghost Chat（0 B、0 工具、0 数据库落盘且钩子延迟 < 1 ms）、`T1` Silent Fast-Path（静默小改并拦截 R1 `.env` 与 R3 `curl \| sh`）、`T2` Deep-Track（2 工具与 ≤ 260 B 胶囊）及 `T3` UltraCode（3 工具、预研澄清、V8 覆盖率、A1 与 P1–P4 结案及 CLI `export --curia` 严格校验）。 | [t0-to-t3-demo.test.ts](../evals/t0-to-t3-demo.test.ts) |
| 11 | [run-polyglot-monorepo-demo.mjs](./run-polyglot-monorepo-demo.mjs) | `T2` / `L0–L2` + `L3b` 多语言 | 四语言多语种 Monorepo（JS/TS、Python 3、Go 与 Rust）统一 `T2` 闭环，验证原生测试执行与机器报告解析（`node --test`、`unittest` / `junit-xml`、`go test -json`、`cargo test --message-format=json` 与 0 用例拒收）、统一结案，以及编译态 CLI `check` 与 `export --json`。 | [polyglot-demo.test.ts](../evals/polyglot-demo.test.ts) |
| 12 | [run-ci-pipeline-and-budget-demo.mjs](./run-ci-pipeline-and-budget-demo.mjs) | `T3` / `L0–L2` + `L3b` 门禁 | 债项上限与逾期 `upgrade_due` 门禁、美元与墙钟预算熔断器（`BUDGET_EXCEEDED` / `HOURS_EXCEEDED`）、重复缺口自愈上限熔断（`REMEDIATION_LIMIT_REACHED`）经人工 `/berry amend` 救援恢复，以及编译态 CLI 五命令生产门禁（`check`、`status`、`debt`、`export --curia`、`selftest`）。 | [breakers-demo.test.ts](../evals/breakers-demo.test.ts) |
| 13 | [run-enterprise-saas-monorepo-demo.mjs](./run-enterprise-saas-monorepo-demo.mjs) | `T3` / `L0–L3` 6 包 SaaS | 6 包 400+ 文件企业级 TS/TSX Monorepo（`kernel`、`auth`、`billing`、`analytics`、`api-server`、`web-dashboard`）：无根 `tsconfig` 逐包 `tsc`、`TSX` 反注水零误报、6 层架构清单门禁、真实 Workspace Vitest、延迟跨包集成、3 Slice 渐进细化与嵌套子目录 CLI 锚定。 | [enterprise-saas-monorepo-demo.test.ts](../evals/enterprise-saas-monorepo-demo.test.ts) |
| 14 | [run-distributed-microservices-demo.mjs](./run-distributed-microservices-demo.mjs) | `T3` / 全 4 插件 + 5 服务 | 5 服务多语言分布式微服务平台（Go、TS 网关、TS 通知、Python、Rust）同宿主挂载全部 4 插件（`dsh-berrycode` + `parallel` + `mutator` + `cockpit`）：双并行 worktree 槽位、Rung 5 变异击杀、Non-Goal `infra/k8s/` 物理回滚与 `SIGKILL` 冷恢复闭环。 | [distributed-microservices-demo.test.ts](../evals/distributed-microservices-demo.test.ts) |
| 15 | [run-legacy-migration-and-scale-demo.mjs](./run-legacy-migration-and-scale-demo.mjs) | `T3` / 1,200 文件 + Worktree | 1,200 文件 8 层深树遗留单体绞杀迁移与关联 `git worktree` 并行热修：O(dirty) 规模压测、绿地草稿测试首绿锁定与存量测试零秒锁死、2 探针 Flaky 隔离、`maxFileLoc` 债项门禁、`C5_DEADLOCK` 熔断与双工作树共享控制面零串染。 | [legacy-migration-and-scale-demo.test.ts](../evals/legacy-migration-and-scale-demo.test.ts) |
| 16 | [run-nextjs-fullstack-platform-demo.mjs](./run-nextjs-fullstack-platform-demo.mjs) | `T3` / 350+ 文件 Next.js | 350+ 文件 Next.js App Router 全栈平台（`[tenantId]`、`[[...slug]]`、`(marketing)`、`@modal/(.)confirm` 特殊路由路径）：`.env.local` / `.env.production` R1 拦截、逐包 `tsc` 与 TSX 泛型零误报、4 层架构清单、3 跳子代理 Token 汇总与嵌套子目录 CLI 锚定。 | [nextjs-fullstack-platform-demo.test.ts](../evals/nextjs-fullstack-platform-demo.test.ts) |
| 17 | [run-ai-ml-data-pipeline-demo.mjs](./run-ai-ml-data-pipeline-demo.mjs) | `T3` / 300+ 文件 AI/ML | 300+ 文件多语种 AI/ML 与数据工程 Monorepo（Python 3 + 中文目录特征仓 + Go + TS + 模型权重 + Parquet）：4 项敌意 Git 陷阱零触发、内置 `python3 -m unittest` / `go test -json` / `node --test` 子目录 `cwd` 原地实测、同尺寸同时间戳二进制回滚与四密钥全链路脱敏。 | [ai-ml-data-pipeline-demo.test.ts](../evals/ai-ml-data-pipeline-demo.test.ts) |
| 18 | [run-financial-core-scale-demo.mjs](./run-financial-core-scale-demo.mjs) | `T3` / 2,000 文件 + 子模块 | 2,000 文件 10 模块金融核心平台（真 `160000` Git 子模块 + 3 会话争用 + Cordis 活体 HMR 替换重载）：子模块越权无损回滚、跨 HMR 租约锁保持、4 Slice / 16 Unit 全自动闭环与 6 路并发编译态 CLI WAL 只读压测。 | [financial-core-scale-demo.test.ts](../evals/financial-core-scale-demo.test.ts) |
| 19 | [run-compiler-sdk-monorepo-demo.mjs](./run-compiler-sdk-monorepo-demo.mjs) | `T3` / 全 4 插件 + 500 文件 | 500+ 文件 6 包 TypeScript 编译器与 Plugin-SDK Monorepo：冷启动 `runBuildBeforeTest`（`dist/*.d.ts`）与 `tsc` 缓存失效、`public_api` 破坏拦截、链式 Rung 5 `mutator` 与 V8 覆盖率保持、Vitest `:line` 符号链接安全及 `parallel` Worktree 集成。 | [compiler-sdk-monorepo-demo.test.ts](../evals/compiler-sdk-monorepo-demo.test.ts) |
| 20 | [run-cloud-native-k8s-operator-demo.mjs](./run-cloud-native-k8s-operator-demo.mjs) | `T3` / 浅克隆 + 4 历史 Run | 450+ 文件云原生 Kubernetes Operator 真实 `--depth=1` 游离 `HEAD` 浅克隆：Go / Python `unittest` / TS 内置原地实跑、Terraform 与 Helm 密钥防线、单仓四轮顺序历史 Run（`completed` → `cancelled` → `aborted` → `completed`）与编译态 CLI 历史导出。 | [cloud-native-k8s-operator-demo.test.ts](../evals/cloud-native-k8s-operator-demo.test.ts) |
| 21 | [run-realtime-ecommerce-high-churn-demo.mjs](./run-realtime-ecommerce-high-churn-demo.mjs) | `T3` / 3,000 文件 + `.tgz` | 3,000 文件 12 域高频实时电商马拉松：连续两次中段 `SIGKILL` 冷崩溃恢复与 `reuseCatalog` 回填、25 任务 5 Slice 全自动闭环（≥ 120 哈希链事件）及独立解包 `.tgz` 产物在仓外完成 Host 与 CLI 互操作。 | [realtime-ecommerce-high-churn-demo.test.ts](../evals/realtime-ecommerce-high-churn-demo.test.ts) |
| 22 | [run-game-engine-monorepo-demo.mjs](./run-game-engine-monorepo-demo.mjs) | `T3` / 600+ 文件跨端游戏引擎 | 600+ 文件跨端游戏引擎 Monorepo（TS ECS、Rust WASM、Python 资产流水线、GLSL/WGSL 与二进制 `.wasm`/`.png`）：多文件 `apply_patch` 写前拦截与抛错字节级回滚、`runBuildBeforeTest` 冷构建 `dist/` 放行与越权 `dist/evil.js` 回滚、链式 Rung 5 `mutator` 及多语种原地实测。 | [game-engine-monorepo-demo.test.ts](../evals/game-engine-monorepo-demo.test.ts) |
| 23 | [run-banking-compliance-multi-worktree-demo.mjs](./run-banking-compliance-multi-worktree-demo.mjs) | `T2–T3` / 800+ 文件三 Worktree | 800+ 文件金融合规 Monorepo 三路并发关联 `git worktree`（`main`、`audit/q4`、`hotfix/aml`）共享单库 `state.db`：Vitest / Go / Python 三路并行活跃 Run、按工作树隔离债项、单分支带外篡改隔离拒收且不阻断其余分支结案，以及深层子目录编译态 CLI 全命令核验。 | [banking-compliance-multi-worktree-demo.test.ts](../evals/banking-compliance-multi-worktree-demo.test.ts) |
| 24 | [run-open-source-mega-workspace-demo.mjs](./run-open-source-mega-workspace-demo.mjs) | `T3` / 5,000 文件 20 包 + 双子模块 | 5,000 文件 20 包超大开源 Monorepo（20 份独立 `tsconfig.json`、双 `160000` Git 子模块、60 提交）：双子模块删除与篡改无损回滚、8 包并发 `tsc` 与 O(dirty) 缓存加速、20 层架构清单与 4 路预热包，以及 20 任务 4 Slice 全自动闭环与深层子目录 CLI 导出。 | [open-source-mega-workspace-demo.test.ts](../evals/open-source-mega-workspace-demo.test.ts) |
| 25 | [run-iot-embedded-edge-fleet-demo.mjs](./run-iot-embedded-edge-fleet-demo.mjs) | `T3` / 700+ 文件五语种 IoT 车队 | 700+ 文件五语种物联网与嵌入式边缘设备 Monorepo（C/C++ 固件、Rust 边缘 Crate、Go MQTT、Python 标定、TS 看板）：前导 `-` 与括号/中文/二进制特殊路径字节级无损回滚（`--literal-pathspecs`）、常驻 PTY（`allowPersistentPtyAsWriter`）与后台任务 `BACKGROUND_JOB_ACTIVE` / `job/settled` 闭环，以及四路内置测试执行器实跑。 | [iot-embedded-edge-fleet-demo.test.ts](../evals/iot-embedded-edge-fleet-demo.test.ts) |
| 26 | [run-media-streaming-cdn-demo.mjs](./run-media-streaming-cdn-demo.mjs) | `T3` / 900+ 文件媒体 CDN + 全 5 熔断 | 900+ 文件全球流媒体 CDN 平台（全 4 插件同宿挂载 + 编译态浏览器 Dock）：旧版无 `oracles.cwd` 的 v1 `state.db` 活体在线原子升级与写前 `.v1.bak` 留存、同仓触发并恢复全部 5 类熔断器（`BUDGET`、`HOURS`、`C5_DEADLOCK`、`maxFileLoc`、`REMEDIATION_LIMIT`）、`parallel` 槽位与链式 Rung 5 `mutator` 实测。 | [media-streaming-cdn-demo.test.ts](../evals/media-streaming-cdn-demo.test.ts) |
| 27 | [run-global-erp-10k-scale-demo.mjs](./run-global-erp-10k-scale-demo.mjs) | `T3` / 10,000 文件 25 包 ERP | 10,000 文件 25 包全球企业级 ERP Monorepo 极限压测（25 份独立 `tsconfig.json`、25 层架构清单 250,000 层对、无根 `tsconfig`）：10k 文件零 `ENOBUFS` 控制面校验与 O(dirty) 基准、全仓多行/动态导入 `arch-fitness` 拦截、`tscRepoDigest` 缓存加速、3 Slice 9 任务 T3 闭环、崩溃无损恢复与深层子目录 CLI 导出。 | [global-erp-10k-scale-demo.test.ts](../evals/global-erp-10k-scale-demo.test.ts) |
| 28 | [run-healthcare-hipaa-zero-trust-demo.mjs](./run-healthcare-hipaa-zero-trust-demo.mjs) | `T3` / 750 文件 HIPAA 零信任 | 750+ 文件医疗合规 HIPAA 零信任平台（Git Index v4 + Go FHIR + Python 临床 NLP + TS EHR）：15 路红队内鬼攻击全拦截（含相对路径 `<symlink>/..`、Vitest 跳过门禁、Diff-Guard TSX/模板字面量绕过与 SQLite 哨兵）、三语种延迟集成证明、6 密钥零 PII 脱敏与编译态 CLI 导出。 | [healthcare-hipaa-zero-trust-demo.test.ts](../evals/healthcare-hipaa-zero-trust-demo.test.ts) |
| 29 | [run-fintech-payments-chaos-failover-demo.mjs](./run-fintech-payments-chaos-failover-demo.mjs) | `T3` / 1,500 文件混沌容灾 + `.tgz` | 1,500+ 文件跨境支付与账本平台全链路混沌工程（0 提交空仓演进至三分支 `main` / `feature/sepa` / `hotfix/fx`）：死进程 PID 原子接管、隐藏 `refs/berrycode/crash/*` 隔离、全 4 插件同宿挂载与链式 Rung 5 变异击杀、2 探针 Flaky 隔离及独立解包 `.tgz` 仓外 Host 与 CLI 互操作。 | [fintech-payments-chaos-failover-demo.test.ts](../evals/fintech-payments-chaos-failover-demo.test.ts) |
| 30 | [run-autonomous-robotics-polyglot-12k-demo.mjs](./run-autonomous-robotics-polyglot-12k-demo.mjs) | `T3` / 12,000 文件 30 模块五语种 | 12,000 文件 30 模块五语种自动驾驶机器人 Monorepo（C++ 感知、Rust 控制、Go 调度、Python 运动学、TS 仿真、30 份 `tsconfig.json`、30 层 360,000 层对）：12k 文件 `< 20 ms` `scanIndexClean` 控制面、30 包 `tscRepoDigest` 缓存加速、4 路内置测试实跑、3 Slice 8 任务闭环与深层子目录 CLI 导出。 | [autonomous-robotics-polyglot-12k-demo.test.ts](../evals/autonomous-robotics-polyglot-12k-demo.test.ts) |
| 31 | [run-devtools-ide-plugin-ecosystem-demo.mjs](./run-devtools-ide-plugin-ecosystem-demo.mjs) | `T3` / 850+ 文件 IDE + 全 4 自定义 Hook | 850+ 文件 6 包 IDE 与 LSP 插件生态 Monorepo（JSONC 注释与尾逗号 `tsconfig.json`、TSX Webview、Rust `cargo-json`、Python `unittest`）：全 4 类 `BerrycodeService` 自定义扩展钩子（`registerGuard` 写前内容拦截、`registerAnalyzer`、`registerVerifier(mode: "chain")` 保持 V8 100%、`registerWorkspaceSlot`）与幂等 `dispose()`、3 跳传递测试闭包篡改拦截及子目录编译态 CLI 校验。 | [devtools-ide-plugin-ecosystem-demo.test.ts](../evals/devtools-ide-plugin-ecosystem-demo.test.ts) |
| 32 | [run-telecom-5g-core-ha-demo.mjs](./run-telecom-5g-core-ha-demo.mjs) | `T3` / 1,800 文件 10 层树 + 软链根 | 1,800+ 文件 10 层深树 5G 电信核心网高可用 Monorepo（POSIX 符号链接工作区根 `sym-5g -> real-5g`、根 `go.work` 跨模块 Go、嵌套 `.gitignore` 否定规则 `!critical.gen.ts`、Python ASN.1、TS NOC）：软链与实路径统一控制面与锁、完整 `BerrycodeConfig` 配置矩阵（`verboseCapsule`、`periodicAssessInterval`、模型路由、`ablated` 消融切换）、3 Slice 与 `/berry amend` 及 10 层深目录 CLI 导出。 | [telecom-5g-core-ha-demo.test.ts](../evals/telecom-5g-core-ha-demo.test.ts) |
| 33 | [run-global-cloud-provider-15k-scale-demo.mjs](./run-global-cloud-provider-15k-scale-demo.mjs) | `T3` / 15,000 文件 30 服务 + 双子模块 + Worktree | 15,000 文件 30 服务全球云厂商控制面（450,000 层对 30 层架构清单、30 份独立 `tsconfig.json`、双真实 `160000` 子模块、关联 `git worktree` 与五语种 C++/Go/Python/Rust/TS）：15k 文件双工作树控制面与 O(dirty) 基准、30 包 `tscRepoDigest` 缓存加速、450k 层对多行与动态导入拦截、并发主仓 T3 与热修 T2 闭环及 15k 崩溃无损恢复。 | [global-cloud-provider-15k-scale-demo.test.ts](../evals/global-cloud-provider-15k-scale-demo.test.ts) |
| 34 | [run-biotech-genomics-hpc-demo.mjs](./run-biotech-genomics-hpc-demo.mjs) | `T3` / 1,100+ 文件 CRLF + BOM + 四语种 | 1,100+ 文件生物基因 HPC 流水线 Monorepo（Windows CRLF、UTF-8 BOM、`core.autocrlf=false`、C/C++ SIMD、Rust `cargo-json`、Python `unittest`、TS 与二进制 `.bam.bin`）：BOM + CRLF 反注水与架构 / 预热回归、`WriteIntent.content` 生物安全守卫与 `GUARD_EVAL_CACHE` 严格单次调用验证、同秒二进制 racy-git 字节级回滚及零 `__pycache__` 全自动闭环。 | [biotech-genomics-hpc-demo.test.ts](../evals/biotech-genomics-hpc-demo.test.ts) |
| 35 | [run-aerospace-avionics-cert-demo.mjs](./run-aerospace-avionics-cert-demo.mjs) | `T0 → T3` / 2,400 文件航电 + 全 4 插件 | 2,400 文件 DO-178C 航空电子飞控认证 Monorepo（全四档 `T0 → T1 → T2 → T3` 演进、双真实 `160000` 子模块、全 4 插件同宿挂载与编译态浏览器 Dock）：`/berry amend` 对多需求联合集成 Oracle 实机零死锁放行、`mutator` Rung 5 变异击杀、`public_api` / 权威拥有者与 `maxFileLoc` 债项重构及双子模块完整性核验。 | [aerospace-avionics-cert-demo.test.ts](../evals/aerospace-avionics-cert-demo.test.ts) |
| 36 | [run-global-social-graph-20k-scale-demo.mjs](./run-global-social-graph-20k-scale-demo.mjs) | `T3` / 20,000 文件 40 服务 + `git gc` + Worktree | 20,000 文件 40 服务全球社交图谱与信息流 Monorepo（800,000 层对 40 层架构清单、40 份无根 `tsconfig.json`、真实 `git gc` 打包对象与关联 `git worktree` `wt-feed`）：20k 打包双工作树 `< 40 ms` `scanIndexClean` 与 O(dirty) 基准、800k 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3（TS V8）与 `wt-feed` T2（Go + Python）并发闭环及 20k 崩溃无损恢复。 | [global-social-graph-20k-scale-demo.test.ts](../evals/global-social-graph-20k-scale-demo.test.ts) |
| 37 | [run-blockchain-defi-protocol-demo.mjs](./run-blockchain-defi-protocol-demo.mjs) | `T3` / 1,300+ 文件 Web3 DeFi + ZK | 1,300+ 文件 Web3 DeFi 智能合约与零知识协议 Monorepo（Solidity `.sol`、Circom `.circom`、Rust `cargo-json` 证明器、Go `go test -json` 中继器、TS SDK Vitest）：Solidity `require` / `revert` 与声明头防绕过 `SECURITY_GUARD_REGRESSION`、自定义 `securityCriticalGlobs`、多任务拆需求延迟集成证明、100 条 FTS5 台账检索（`< 20 ms`）与 14 项对抗查询及编译态 CLI 严格导出。 | [blockchain-defi-protocol-demo.test.ts](../evals/blockchain-defi-protocol-demo.test.ts) |
| 38 | [run-automotive-adas-safety-monorepo-demo.mjs](./run-automotive-adas-safety-monorepo-demo.mjs) | `T3` / 3,200 文件 ADAS + 稀疏检出 | 3,200 文件 ISO-26262 车规 ADAS 安全 Monorepo（真实 `git sparse-checkout init --cone` 排除 2,500 份 `CE_SKIP_WORKTREE` 文件）：原生锥形稀疏检出控制面校验与锥内 `--skip-worktree` 篡改拦截、4 进程并发编译态 CLI `check` 与宿主原子回滚零锁争用零丢文件压测、Stop-Gate 提前停机拦截与上限封顶及五语种（C++20 / Rust / Go / Python / TS V8 100%）内置闭环。 | [automotive-adas-safety-monorepo-demo.test.ts](../evals/automotive-adas-safety-monorepo-demo.test.ts) |
| 39 | [run-streaming-search-engine-25k-scale-demo.mjs](./run-streaming-search-engine-25k-scale-demo.mjs) | `T3` / 25,000 文件 50 服务 + `git gc` + Worktree | 25,000 文件 50 服务分布式搜索引擎 Monorepo（1,250,000 层对 50 层架构清单、50 份无根 `tsconfig.json`、真实 `git gc` 打包对象与关联 `git worktree` `wt-ranker`）：25k 打包双工作树 `< 10 ms` `scanIndexClean` 与 O(dirty) 基准、50 包 `tscRepoDigest` 缓存加速、1.25M 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3 与 `wt-ranker` T2 并发闭环及 25k 崩溃无损恢复。 | [streaming-search-engine-25k-scale-demo.test.ts](../evals/streaming-search-engine-25k-scale-demo.test.ts) |
| 40 | [run-open-banking-graphql-federation-demo.mjs](./run-open-banking-graphql-federation-demo.mjs) | `T3` / 1,600+ 文件开放银行 + `100755`/`120000` | 1,600+ 文件开放银行 GraphQL Federation Monorepo（`100755` 可执行脚本、`120000` 仓内跟踪符号链接、Apollo `.graphql` 子图与 TS / Go / Python 三语种）：权限位与符号链接原子回滚保真、OAuth2/JWT `SECURITY_GUARD_REGRESSION` 与 `DECL_HEADER_RE` 声明头验证、三语种内置子图实跑与延迟联邦集成证明及编译态 CLI 严格导出。 | [open-banking-graphql-federation-demo.test.ts](../evals/open-banking-graphql-federation-demo.test.ts) |
| 41 | [run-enterprise-mono-sparse-worktree-demo.mjs](./run-enterprise-mono-sparse-worktree-demo.mjs) | `T3` / 4,000 文件双稀疏 Worktree + 全 4 插件 + `.tgz` | 4,000 文件企业级三域单仓与双关联 `git worktree` 独立逐工作树锥形稀疏检出（`wt-payments` 仅 `domains/payments`、`wt-risk` 仅 `domains/risk`、双 `160000` 不可变子模块、全 4 插件同宿挂载与独立解包 `v0.1.6` `.tgz`）：双工作树零误报稀疏控制面与锥外子模块零脏报、锥内 `--skip-worktree` 篡改拦截、Go / Python / TS V8 100% 链式 Rung 5 变异击杀及双分支洁净回收。 | [enterprise-mono-sparse-worktree-demo.test.ts](../evals/enterprise-mono-sparse-worktree-demo.test.ts) |
| 42 | [run-global-logistics-30k-scale-demo.mjs](./run-global-logistics-30k-scale-demo.mjs) | `T3` / 30,000 文件 60 服务 + `git gc` + Worktree | 30,000 文件 60 服务全球物流与供应链 Monorepo（1,800,000 层对 60 层架构清单、60 份无根 `tsconfig.json`、真实 `git gc` 打包对象与关联 `git worktree` `wt-routing`）：30k 打包双工作树 `< 60 ms` `scanIndexClean` 与 O(dirty) 基准、60 包 `tscRepoDigest` 缓存加速、1.8M 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3 与 `wt-routing` T2 并发闭环及 30k 崩溃无损恢复。 | [global-logistics-30k-scale-demo.test.ts](../evals/global-logistics-30k-scale-demo.test.ts) |
| 43 | [run-monorepo-pnpm-workspace-refs-demo.mjs](./run-monorepo-pnpm-workspace-refs-demo.mjs) | `T3` / 1,400 文件 TS Project-References + 暂存拆分 | 1,400+ 文件 TypeScript 项目引用 Monorepo（`tsconfig.base.json`、`composite: true`、`references`、`@acme/*` 别名、暂存与工作区拆分编辑及真实合并冲突 `UU`）：未构建与上游过期 `.d.ts` 及根解决方案 `tsconfig.json` `tsc -b` 实测、`@acme/billing/**` 裸桶导入拦截、索引暂存态 `berrycode check` 检出与 `MM` 索引无损保留、跨包 `stale_by_ripple` 及嵌套子目录 CLI 导出。 | [monorepo-pnpm-workspace-refs-demo.test.ts](../evals/monorepo-pnpm-workspace-refs-demo.test.ts) |
| 44 | [run-energy-grid-scada-chaos-demo.mjs](./run-energy-grid-scada-chaos-demo.mjs) | `T3` / 2,800 文件电网 SCADA 混沌 + 五语种 | 2,800+ 文件智能电网 SCADA 关键基础设施混沌 Monorepo（真实 `chmod 0555` `EACCES` 部分回滚韧性、`--no-cone` 对比有序 `--cone` 稀疏检出、捕获 `SIGTERM` 的 `-pgid` 孤儿进程组击杀、SQLite `user_version = 99` 与损坏头失败关闭）：零崩溃部分回滚并恢复可执行位、锥外/乱序稀疏检出拒收、零存活孤儿进程及五语种（C++ / Rust / Go / Python / TS V8 100%）内置闭环。 | [energy-grid-scada-chaos-demo.test.ts](../evals/energy-grid-scada-chaos-demo.test.ts) |
| 45 | [run-global-adtech-rtb-35k-scale-demo.mjs](./run-global-adtech-rtb-35k-scale-demo.mjs) | `T3` / 35,000 文件 70 服务 + `git gc` + Worktree | 35,000 文件 70 服务全球 AdTech RTB 实时竞价 Monorepo（2,450,000 层对 70 层架构清单、70 份无根 `tsconfig.json`、真实 `git gc` 打包对象与关联 `git worktree` `wt-bidder`）：35k 打包双工作树 `< 80 ms` `scanIndexClean` 与 O(dirty) 基准、70 包 `tscRepoDigest` 缓存加速、2.45M 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3 与 `wt-bidder` T2 并发闭环及 35k 崩溃无损恢复。 | [global-adtech-rtb-35k-scale-demo.test.ts](../evals/global-adtech-rtb-35k-scale-demo.test.ts) |
| 46 | [run-edtech-lms-monorepo-i18n-demo.mjs](./run-edtech-lms-monorepo-i18n-demo.mjs) | `T3` / 1,700+ 文件五文字体系 i18n + 4 字节 UTF-8 | 1,700+ 文件全球教育 LMS 评测 Monorepo（中文、日文、韩文、阿拉伯文、西里尔文与 4 字节代理对路径、敌意 `core.quotepath=true` 与三级嵌套 `tsconfig.json` `extends` 链）：全 4 处字节上限（微胶囊、复用目录、预热包、恢复简报）零孤立代理对截断、非 ASCII FTS5 台账检索、三层 `tsconfig` 闭包锁存、Vitest / Go / Python 内置实测及严格 Curia 零告警导出。 | [edtech-lms-monorepo-i18n-demo.test.ts](../evals/edtech-lms-monorepo-i18n-demo.test.ts) |
| 47 | [run-cybersecurity-siem-soar-demo.mjs](./run-cybersecurity-siem-soar-demo.mjs) | `T3` / 3,600+ 文件 SIEM/SOAR 零误报 + `git mv` | 3,600+ 文件企业级网络安全 SIEM/SOAR 检测平台（200+ 份良性安全规则/取证/正则文件 0.0% 误报压测、`git mv` `R100` 与 `C100` 复制差分、10 路红队攻击全拦截及 Go / Python / Rust / TS 四语种内置实测）：跨租约 `git mv` 原子双端回滚、`rename from` 安全守卫退化防绕过与编译态 CLI 严格核验。 | [cybersecurity-siem-soar-demo.test.ts](../evals/cybersecurity-siem-soar-demo.test.ts) |
| 48 | [run-global-fintech-exchange-40k-scale-demo.mjs](./run-global-fintech-exchange-40k-scale-demo.mjs) | `T3` / 40,000 文件 80 服务 + `git gc` + Worktree | 40,000 文件 80 服务全球金融交易所 Monorepo（3,200,000 层对 80 层架构清单、80 份无根 `tsconfig.json`、真实 `git gc` 打包对象与关联 `git worktree` `wt-matcher`）：40k 打包双工作树 `< 100 ms` `scanIndexClean` 与 O(dirty) 基准、80 包 `tscRepoDigest` 缓存加速、3.2M 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3 与 `wt-matcher` T2 并发闭环及 40k 崩溃无损恢复。 | [global-fintech-exchange-40k-scale-demo.test.ts](../evals/global-fintech-exchange-40k-scale-demo.test.ts) |
| 49 | [run-quant-trading-cpp-rust-py-demo.mjs](./run-quant-trading-cpp-rust-py-demo.mjs) | `T3` / 2,200 文件量化交易四语种 + 内存 VFS 零落盘 | 2,200 文件低延迟量化交易 Monorepo（C++20 订单簿、真实 Rust `cargo-json` 撮合引擎、Python 回测 `unittest` 与 TS 项目引用风险看板）：内存 VFS `createSolutionBuilder` 零落盘证明与跨复合引用 `TS2322` 拦截、越权 `git rm --cached` 与跨租约 `git mv` 孤儿目标双端原子回滚、安全守卫 `rename from` 退化防绕过，以及四语种内置实测（TS V8 100%）与编译态 CLI 严格导出。 | [quant-trading-cpp-rust-py-demo.test.ts](../evals/quant-trading-cpp-rust-py-demo.test.ts) |
| 50 | [run-global-payments-superapp-50-milestone-demo.mjs](./run-global-payments-superapp-50-milestone-demo.mjs) | `T0 → T3` / 4,500 文件支付 SuperApp + 双稀疏 Worktree + `.tgz` | 4,500 文件全球支付 SuperApp 全特性里程碑 Monorepo（仓外独立解包 `.tgz` 产物、双关联 `git worktree` 独立锥形稀疏检出、双真实 `160000` 子模块与全 4 插件同宿挂载）：全四档 `T0 → T1 → T2 → T3` 渐进演进、同仓触发并恢复全部 5 类熔断器（`BUDGET`、`HOURS`、`C5_DEADLOCK`、`maxFileLoc`、`REMEDIATION_LIMIT`）及 `SIGKILL` 崩溃无损恢复。 | [global-payments-superapp-50-milestone-demo.test.ts](../evals/global-payments-superapp-50-milestone-demo.test.ts) |
| 51 | [run-planetary-telco-50k-scale-demo.mjs](./run-planetary-telco-50k-scale-demo.mjs) | `T3` / 50,000 文件 100 服务 + `git fast-import` + `git gc` + Worktree | 50,000 文件 100 服务全球电信与边缘云 Monorepo（5,000,000 层对 100 层架构清单、100 份无根 `tsconfig.json`、真实 `git fast-import` 单流快速播种与 `git gc` 打包对象及关联 `git worktree` `wt-edge`）：50k 打包双工作树 `< 120 ms` `scanIndexClean` 与 O(dirty) 基准、100 包 `tscRepoDigest` 缓存加速、5M 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3 与 `wt-edge` T2 并发闭环及 50k 崩溃无损恢复。 | [planetary-telco-50k-scale-demo.test.ts](../evals/planetary-telco-50k-scale-demo.test.ts) |
| 52 | [run-multiplayer-game-server-demo.mjs](./run-multiplayer-game-server-demo.mjs) | `T3` / 2,600 文件多人游戏服务器 + `git notes` + `git replace` + 浅克隆 `--deepen` | 2,600 文件实时多人游戏服务器 Monorepo（TS netcode vitest、Rust 物理 `cargo-json`、Go 匹配 `go test -json` 与 Python 回放 `unittest`、30 提交 `git fast-import` 播种与真实 `git clone --depth=3` 浅克隆）：运行中 `git fetch --deepen=10` 重校验、`git notes` 5 提交审计轨迹与敌意运行中 notes add 零污染、`git replace` HEAD~2 伪造嫁接硬化对象视图一致性探针（`listBaseCommitFiles` 注入 `--no-replace-objects`）、`git reflog expire --expire=now --all` 后非破坏性崩溃恢复及四语种内置验证 P1–P4 结案与编译态 CLI 严格导出。 | [multiplayer-game-server-demo.test.ts](../evals/multiplayer-game-server-demo.test.ts) |
| 53 | [run-insurance-actuarial-platform-demo.mjs](./run-insurance-actuarial-platform-demo.mjs) | `T3` / 6,000 文件保险精算 + `--reference` alternates + midx + commit-graph | 6,000 文件保险与精算平台共享对象存储 Monorepo（裸基库 40 提交 `git fast-import` + `git repack`、`git clone --reference --no-dissociate` 纯外部 alternates 依赖、双仓 `multi-pack-index` + `commit-graph`）：W13 alternates 篡改守卫合法接受 / 敌意重指向拦截、commit-graph 与 midx 单字节损坏摘要变更 `CONTROL_PLANE_TAMPERED` 失败关闭（git 自身分块静默回退 / FATAL 行为表征）、外部 alternate 原子 `cat-file` 回滚、四语种内置 Oracle 与跨单元延迟集成证明及基库对象零触碰审计。 | [insurance-actuarial-platform-demo.test.ts](../evals/insurance-actuarial-platform-demo.test.ts) |
| 54 | [run-global-cdn-60k-scale-demo.mjs](./run-global-cdn-60k-scale-demo.mjs) | `T3` / 60,000 文件 120 服务 + `git fast-import` + `git gc` + midx + commit-graph + Worktree | 60,000 文件 120 服务全球 CDN 与边缘网络 Monorepo（7,200,000 层对 120 层架构清单、120 份无根 `tsconfig.json`、真实 `git fast-import` + `git gc` + `multi-pack-index` + `commit-graph` 打包对象与关联 `git worktree` `wt-pop` 共享单库 `state.db`）：60k 打包双工作树 `< 150 ms` `scanIndexClean` 与 O(dirty) 基准、120 包 `tscRepoDigest` 缓存加速、7.2M 层对打包 `HEAD` 快路径与多行动态导入拦截、主仓 T3（`node --test` V8 100%）与 `wt-pop` T2（Go + Python）并发闭环及 60k 崩溃无损恢复。 | [global-cdn-60k-scale-demo.test.ts](../evals/global-cdn-60k-scale-demo.test.ts) |
| 55 | [run-rebase-rerere-recovery-demo.mjs](./run-rebase-rerere-recovery-demo.mjs) | `T3` / 3,000 文件交易平台 + mid-rebase + `rerere` + cherry-pick | 3,000+ 文件三语种交易平台（TS 订单撮合 vitest、Go 风险保证金 `go test -json`、Python 定价费用 `unittest`、20 提交 `git fast-import` 与分叉 `feature`/`hotfix` 分支）：真实 `git rebase main` 停在未合并 `UU` 冲突时的控制面 / 快照 / 编译态 CLI mid-rebase 表征、越界回滚对 `UU` 冲突解决失败关闭保留（不摧毁人类 resolution 与 rebase 现场）、`rerere` 解决 + REPLAY 复证、cherry-pick 冲突与 `CHERRY_PICK_HEAD` 清理，及恢复后 T2 三内置 Oracle + 锁定测试回滚 + 无损崩溃恢复与 `export --curia` 严格 Curia 零告警。 | [rebase-rerere-recovery-demo.test.ts](../evals/rebase-rerere-recovery-demo.test.ts) |
| 56 | [run-bundle-partial-clone-demo.mjs](./run-bundle-partial-clone-demo.mjs) | `T3` / 5,500 文件媒体资产平台 + `git bundle` + partial clone | 5,500+ 文件三语种媒体资产平台（TS 渲染 vitest、Go 转码 `go test -json`、Python 元数据 `unittest`、30 提交与二进制 blob）：`git bundle create` + 离线克隆控制面与原子 `cat-file` 回滚、`--filter=blob:none --no-local` partial clone promisor 懒-fetch 回滚、敌意 promisor url 重指向与 `promisor`/`partialclonefilter` 语义翻转均 `CONTROL_PLANE_TAMPERED` 拦截（字节精确恢复）、`core.fsmonitor` 硬化金丝雀 0 与仓内 fsmonitor hook 篡改拦截及三语种 T2 闭环。 | [bundle-partial-clone-demo.test.ts](../evals/bundle-partial-clone-demo.test.ts) |
| 57 | [run-planetary-iot-mesh-70k-scale-demo.mjs](./run-planetary-iot-mesh-70k-scale-demo.mjs) | `T3` / 70,000 文件 140 服务 + `git fast-import` + `git gc` + midx + commit-graph + Worktree | 70,000 文件 140 服务行星 IoT  Mesh Monorepo（9,800,000 层对 140 层架构清单、140 份无根 `tsconfig.json`、真实 `git fast-import` + `git gc` + `multi-pack-index` + `commit-graph` 打包对象与关联 `git worktree` `wt-mesh` 共享单库 `state.db`）：70k 打包双工作树 `< 180 ms` `scanIndexClean` 与 O(dirty) 基准、140 包 `tscRepoDigest` 缓存加速、9.8M 层对打包 `HEAD` git-grep 快路径（140 模式 ≤ 1024 上限）与多行动态导入拦截、主仓 T3（`node --test` V8 100%）与 `wt-mesh` T2（Go + Python）并发闭环及 70k 崩溃无损恢复。 | [planetary-iot-mesh-70k-scale-demo.test.ts](../evals/planetary-iot-mesh-70k-scale-demo.test.ts) |

## 隔离与零污染保证

所有 57 个示例脚本均在启动时通过 `mkdtempSync` 于系统临时目录创建独立沙箱，内部包含专属临时 Git 仓库与隔离的仓外 `$DSH_HOME`（SQLite 控制面 `state.db` 落盘于该临时 `$DSH_HOME`，既不写入当前工作仓库，也不触碰本机用户级 `~/.dsh`），并在外层 `try / finally` 中执行 `rmSync(sandbox.root, { recursive: true, force: true })` 彻底回收全部临时文件，确保运行结束后工作树与本地环境保持零污染。

多语言示例 [run-polyglot-monorepo-demo.mjs](./run-polyglot-monorepo-demo.mjs) 会自动探测本机 `python3`、`go` 与 `cargo` 工具链：存在时执行真实命令并将 `CARGO_TARGET_DIR` 指向临时沙箱内目录，缺失时自动降级到确定性 `parseMachineReport` 校验或沙箱内隔离 `cargo` 垫片，因此无额外外部环境依赖即可在任意 `Node >= 22.19.0` 机器上稳定通过。

## 相关参考

架构基线与旗舰模式协议详见 [README.md](../README.md)、[docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与 [docs/ULTRACODE_SPEC.md](../docs/ULTRACODE_SPEC.md)。
