# `dsh-berrycode` 可运行示例目录

> **性能口径（机器自适应）**：下方各演示标注的毫秒数（如 `< 40 ms scanIndexClean`、`< 1,500 ms O(dirty)`）是**开发机实测口径**。
> 预算统一由 [`perf-budget.mjs`](./perf-budget.mjs) 提供：本地默认严苛；CI 通过 `BERRY_E2E_PERF_BUDGET` / `BERRY_E2E_MACHINE_BUDGET`
> 按实测机器系数放大（只放大、不缩小）。`>= 50,000` 文件的巨型演示另由
> [`tools/`](../tools/) 下的巨型演示运行器（每晚 cron + 手动触发的 `mega-demos.yml`）按独立脚本复跑（主 CI 内仍执行对应 Vitest 回归）；单个演示可改用对应的 `demo:<名称>` 脚本（如 `demo:erp10k`）复跑。

本目录是演示脚本的**单一清单**：按 [package.json](../package.json) 中 `scripts["demo:all"]` 的执行顺序，收录 `examples/run-*.mjs` 全部端到端实机可运行示例，覆盖从 `T0` 到 `T3`、核心四层架构、三大官方可选扩展、安全红队闯关、仓外存储韧性、多语言 Monorepo、生产级熔断门禁到超大规模企业级项目的完整闭环。**示例数量不在文档里手抄**——由 `evals/helpers/demo-catalog.ts` 从磁盘、`package.json` 与本表三面现场清点并双向对拍。

## 快速开始

在仓库根目录执行构建并一键串联运行全部示例（需 `Node >= 22.19.0`，零仓库污染）：

```bash
pnpm run build && pnpm run demo:all
```

如需单独运行某个示例或执行其对应的 Vitest 回归测试，可使用以下命令：

```bash
# 运行单个端到端示例（若尚未构建，脚本会自动补构所需 Bundle）
node examples/run-demo.mjs

# 按单演示脚本运行（与 demo:all 同一批文件）
pnpm run demo:core
pnpm run demo:extensions
pnpm run demo:crash
pnpm run demo:monorepo
pnpm run demo:security
pnpm run demo:amend
pnpm run demo:storage
pnpm run demo:subagent
pnpm run demo:fuzz
pnpm run demo:lifecycle
pnpm run demo:polyglot
pnpm run demo:ci
pnpm run demo:erp10k
pnpm run demo:adas
pnpm run demo:sparsewt
pnpm run demo:scada
pnpm run demo:edtech
pnpm run demo:siem
pnpm run demo:telco50k
pnpm run demo:rebase
pnpm run demo:bundle
pnpm run demo:nestedwt
pnpm run demo:casefold
pnpm run demo:attrs
pnpm run demo:wtmove
pnpm run demo:megadiff
pnpm run demo:space100k

# 运行单个示例对应的 Vitest 回归套件
pnpm vitest run evals/demo-script.test.ts
```

## 示例索引

下表按 [package.json](../package.json) 的 `demo:all` 执行顺序排列，每一行均附脚本相对路径、覆盖档位与架构层、核心验证能力及对应的回归测试文件；顺序与行号由 `evals/helpers/demo-catalog.ts` 对拍，**不要手工跳号或插入已删除的演示**。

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
| 10 | [run-full-lifecycle-t0-to-t3-demo.mjs](./run-full-lifecycle-t0-to-t3-demo.mjs) | `T0 → T3` / `L0–L3` 全栈 | 同仓按序走完四档渐进生命周期：`T0` Ghost Chat（0 B、0 锁存工具、0 数据库落盘且钩子延迟 < 1 ms）、`T1` Silent Fast-Path（静默小改并拦截 R1 `.env` 与 R3 `curl \| sh`）、`T2` Deep-Track（2 工具与 ≤ 260 B 胶囊）及 `T3` UltraCode（3 工具、预研澄清、V8 覆盖率、A1 与 P1–P4 结案及 CLI `export --curia` 严格校验）。 | [t0-to-t3-demo.test.ts](../evals/t0-to-t3-demo.test.ts) |
| 11 | [run-polyglot-monorepo-demo.mjs](./run-polyglot-monorepo-demo.mjs) | `T2` / `L0–L2` + `L3b` 多语言 | 四语言多语种 Monorepo（JS/TS、Python 3、Go 与 Rust）统一 `T2` 闭环，验证原生测试执行与机器报告解析（`node --test`、`unittest` / `junit-xml`、`go test -json`、`cargo test --message-format=json` 与 0 用例拒收）、统一结案，以及编译态 CLI `check` 与 `export --json`。 | [polyglot-demo.test.ts](../evals/polyglot-demo.test.ts) |
| 12 | [run-ci-pipeline-and-budget-demo.mjs](./run-ci-pipeline-and-budget-demo.mjs) | `T3` / `L0–L2` + `L3b` 门禁 | 债项上限与逾期 `upgrade_due` 门禁、美元与墙钟预算熔断器（`BUDGET_EXCEEDED` / `HOURS_EXCEEDED`）、重复缺口自愈上限熔断（`REMEDIATION_LIMIT_REACHED`）经人工 `/berry amend` 救援恢复，以及编译态 CLI 五命令生产门禁（`check`、`status`、`debt`、`export --curia`、`selftest`）。 | [breakers-demo.test.ts](../evals/breakers-demo.test.ts) |
| 13 | [run-global-erp-10k-scale-demo.mjs](./run-global-erp-10k-scale-demo.mjs) | `T3` / 10,000 文件 25 包 ERP + `git fast-import` + 双 Worktree | 共享 `examples/lib/scale-ladder.mjs` harness 的 ENTRY 档：10,000 文件 / 25 包 / 250,000 层对，`git fast-import` 播种与双工作树控制面 / O(dirty) 字节级回滚、25 包 `tscRepoDigest` 缓存、移植的 C++/Python/Go/Rust 五语言 Oracle 与 `feature.manyFiles` + splitIndex 上游缺陷安全回退，以及主仓 T3 + `wt-erp` T2 闭环与编译态 CLI 严格 Curia。 | [global-erp-10k-scale-demo.test.ts](../evals/global-erp-10k-scale-demo.test.ts) |
| 14 | [run-automotive-adas-safety-monorepo-demo.mjs](./run-automotive-adas-safety-monorepo-demo.mjs) | `T3` / 3,200 文件 ADAS + 稀疏检出 | 3,200 文件 ISO-26262 车规 ADAS 安全 Monorepo（真实 `git sparse-checkout init --cone` 排除 2,500 份 `CE_SKIP_WORKTREE` 文件）：原生锥形稀疏检出控制面校验与锥内 `--skip-worktree` 篡改拦截、4 进程并发编译态 CLI `check` 与宿主原子回滚零锁争用零丢文件压测、Stop-Gate 提前停机拦截与上限封顶及五语种（C++20 / Rust / Go / Python / TS V8 100%）内置闭环。 | [automotive-adas-safety-monorepo-demo.test.ts](../evals/automotive-adas-safety-monorepo-demo.test.ts) |
| 15 | [run-enterprise-mono-sparse-worktree-demo.mjs](./run-enterprise-mono-sparse-worktree-demo.mjs) | `T3` / 4,000 文件双稀疏 Worktree + 全 4 插件 + `.tgz` | 4,000 文件企业级三域单仓与双关联 `git worktree` 独立逐工作树锥形稀疏检出（`wt-payments` 仅 `domains/payments`、`wt-risk` 仅 `domains/risk`、双 `160000` 不可变子模块、全 4 插件同宿挂载与独立解包 `v0.1.6` `.tgz`）：双工作树零误报稀疏控制面与锥外子模块零脏报、锥内 `--skip-worktree` 篡改拦截、Go / Python / TS V8 100% 链式 Rung 5 变异击杀及双分支洁净回收。 | [enterprise-mono-sparse-worktree-demo.test.ts](../evals/enterprise-mono-sparse-worktree-demo.test.ts) |
| 16 | [run-energy-grid-scada-chaos-demo.mjs](./run-energy-grid-scada-chaos-demo.mjs) | `T3` / 2,800 文件电网 SCADA 混沌 + 五语种 | 2,800+ 文件智能电网 SCADA 关键基础设施混沌 Monorepo（真实 `chmod 0555` `EACCES` 部分回滚韧性、`--no-cone` 对比有序 `--cone` 稀疏检出、捕获 `SIGTERM` 的 `-pgid` 孤儿进程组击杀、SQLite `user_version = 99` 与损坏头失败关闭）：零崩溃部分回滚并恢复可执行位、锥外/乱序稀疏检出拒收、零存活孤儿进程及五语种（C++ / Rust / Go / Python / TS V8 100%）内置闭环。 | [energy-grid-scada-chaos-demo.test.ts](../evals/energy-grid-scada-chaos-demo.test.ts) |
| 17 | [run-edtech-lms-monorepo-i18n-demo.mjs](./run-edtech-lms-monorepo-i18n-demo.mjs) | `T3` / 1,700+ 文件五文字体系 i18n + 4 字节 UTF-8 | 1,700+ 文件全球教育 LMS 评测 Monorepo（中文、日文、韩文、阿拉伯文、西里尔文与 4 字节代理对路径、敌意 `core.quotepath=true` 与三级嵌套 `tsconfig.json` `extends` 链）：全 4 处字节上限（微胶囊、复用目录、预热包、恢复简报）零孤立代理对截断、非 ASCII FTS5 台账检索、三层 `tsconfig` 闭包锁存、Vitest / Go / Python 内置实测及严格 Curia 零告警导出。 | [edtech-lms-monorepo-i18n-demo.test.ts](../evals/edtech-lms-monorepo-i18n-demo.test.ts) |
| 18 | [run-cybersecurity-siem-soar-demo.mjs](./run-cybersecurity-siem-soar-demo.mjs) | `T3` / 3,600+ 文件 SIEM/SOAR 零误报 + `git mv` | 3,600+ 文件企业级网络安全 SIEM/SOAR 检测平台（200+ 份良性安全规则/取证/正则文件 0.0% 误报压测、`git mv` `R100` 与 `C100` 复制差分、10 路红队攻击全拦截及 Go / Python / Rust / TS 四语种内置实测）：跨租约 `git mv` 原子双端回滚、`rename from` 安全守卫退化防绕过与编译态 CLI 严格核验。 | [cybersecurity-siem-soar-demo.test.ts](../evals/cybersecurity-siem-soar-demo.test.ts) |
| 19 | [run-planetary-telco-50k-scale-demo.mjs](./run-planetary-telco-50k-scale-demo.mjs) | `T3` / 50,000 文件 100 服务电信边缘云 + 双 Worktree | 共享 harness 的 MID 档：50,000 文件 / 100 服务 / 5,000,000 层对，`git fast-import` + `git gc` 打包对象与双工作树控制面 / O(dirty) 基准、100 包 `tscRepoDigest` 缓存、Go + Python 双工作树 T2 与主仓 T3 闭环、崩溃恢复及编译态 CLI 严格 Curia。 | [planetary-telco-50k-scale-demo.test.ts](../evals/planetary-telco-50k-scale-demo.test.ts) |
| 20 | [run-rebase-rerere-recovery-demo.mjs](./run-rebase-rerere-recovery-demo.mjs) | `T3` / 3,000 文件交易平台 + mid-rebase + `rerere` + cherry-pick | 3,000+ 文件三语种交易平台（TS 订单撮合 vitest、Go 风险保证金 `go test -json`、Python 定价费用 `unittest`、20 提交 `git fast-import` 与分叉 `feature`/`hotfix` 分支）：真实 `git rebase main` 停在未合并 `UU` 冲突时的控制面 / 快照 / 编译态 CLI mid-rebase 表征、越界回滚对 `UU` 冲突解决失败关闭保留（不摧毁人类 resolution 与 rebase 现场）、`rerere` 解决 + REPLAY 复证、cherry-pick 冲突与 `CHERRY_PICK_HEAD` 清理，及恢复后 T2 三内置 Oracle + 锁定测试回滚 + 无损崩溃恢复与 `export --curia` 严格 Curia 零告警。 | [rebase-rerere-recovery-demo.test.ts](../evals/rebase-rerere-recovery-demo.test.ts) |
| 21 | [run-bundle-partial-clone-demo.mjs](./run-bundle-partial-clone-demo.mjs) | `T3` / 5,500 文件媒体资产平台 + `git bundle` + partial clone | 5,500+ 文件三语种媒体资产平台（TS 渲染 vitest、Go 转码 `go test -json`、Python 元数据 `unittest`、30 提交与二进制 blob）：`git bundle create` + 离线克隆控制面与原子 `cat-file` 回滚、`--filter=blob:none --no-local` partial clone promisor 懒-fetch 回滚、敌意 promisor url 重指向与 `promisor`/`partialclonefilter` 语义翻转均 `CONTROL_PLANE_TAMPERED` 拦截（字节精确恢复）、`core.fsmonitor` 硬化金丝雀 0 与仓内 fsmonitor hook 篡改拦截及三语种 T2 闭环。 | [bundle-partial-clone-demo.test.ts](../evals/bundle-partial-clone-demo.test.ts) |
| 22 | [run-nested-worktree-bisect-demo.mjs](./run-nested-worktree-bisect-demo.mjs) | `T2` / 12 提交三 Worktree（嵌套）+ `git bisect run` | 12 提交种子历史（`computeTax` 回归在第 8 提交）与三层工作树拓扑（主仓 + 关联 `git worktree` `wt-hotfix` + 从 `wt-hotfix` 内部再添加的嵌套 `wt-nested`，共享单库 `state.db`）：mid-bisect 游离 `HEAD` 控制面与越界回滚保留 bisect 现场（`BISECT_EXPECTED_REV`）、纯 plumbing `read-tree -m` 伪造 `UU` 无 merge/rebase 现场照常回滚（W87-01 门控）、`git bisect run` 可移植 node 包装器（内部 `node --test`）首坏提交证明、嵌套工作树 T2 RED→GREEN 与锁定测试字节级回滚及深层子目录编译态 CLI 严格 Curia 导出。 | [nested-worktree-bisect-demo.test.ts](../evals/nested-worktree-bisect-demo.test.ts) |
| 23 | [run-casefold-unicode-normalization-demo.mjs](./run-casefold-unicode-normalization-demo.mjs) | `T2` / `core.ignorecase` + `core.precomposeunicode` 大小写/归一化前沿 | 运行时探测文件系统大小写与 NFC/NFD 归一化敏感性并按分支表征（by-design Git/FS 行为）：大小写别名（`src/casefold.mjs` → `src/CaseFold.mjs`）越权写字节级回滚保留跟踪大小写、NFC/NFD 规范等价（`café`）回滚、CJK 路径（`src/计费/税率.mjs`）字节级回滚、`core.ignorecase` 翻转即移动控制面摘要（W93 checkout 字节安全键，旧「非安全键不变」断言已退役）、T2 `node --test` RED→GREEN（`straße` sharp-s 大小写折叠展开）与锁定测试写拒绝及深层 CJK 目录编译态 CLI 严格 Curia 导出。 | [casefold-unicode-normalization-demo.test.ts](../evals/casefold-unicode-normalization-demo.test.ts) |
| 24 | [run-attributes-filters-encoding-demo.mjs](./run-attributes-filters-encoding-demo.mjs) | `T2` / 7,500 文件全球 CMS + `.gitattributes` merge 驱动 + clean/smudge + working-tree-encoding | 7,500+ 文件三语种全球 CMS（TS vitest / Go `go test -json` / Python unittest）：`working-tree-encoding=UTF-16LE/UTF-32LE` 与 `eol=crlf` 工作树↔UTF-8 索引差分覆盖（未跟踪 UTF-16 经 W88 解码不再 NUL 盲跳过、mojibake feed 归一化捕获）、良性 b64 clean/smudge 往返与原子回滚字节精确（W88 修复 cat-file smudge 旁路）、`merge=ours` 驱动引擎从不自动执行（canary=0）、敌意 smudge 过滤执行安全表征、受保护镜像字节精确回滚（W94：工作树与 `HEAD` 属性视图不一致时失败关闭、绝不谎报 `rolledBack`）及 T2 三内置 Oracle 闭环与严格 Curia 导出。 | [attributes-filters-encoding-demo.test.ts](../evals/attributes-filters-encoding-demo.test.ts) |
| 25 | [run-worktree-move-indexv4-demo.mjs](./run-worktree-move-indexv4-demo.mjs) | `T2` / 5,000 文件物流 TMS + `git worktree` move/repair/lock + Index v4 / untrackedCache / manyFiles / splitIndex | 5,000+ 文件三语种物流 TMS（TS vitest / Go `go test -json` / Python unittest，25 提交 `git fast-import`）：上游 git 2.54.0 `feature.manyFiles` 隐含 `index.skipHash=true` + `--split-index` 零 trailer 共享基（`sharedindex.0000...0000`）损坏的诚实表征（`scanIndexClean` v4 版本门 / 零 trailer 校验门安全回退；macOS `git status` 仍 exit 0 而继承 git 幻影枚举，Linux git 2.54 `wt-status.c:585` BUG 则经 `GitStatusUnavailableError` 受控 `FIREWALL_BLOCKED` 失败关闭、不裸抛）与 `index.skipHash=false` 索引重建恢复、v4+split 下 O(dirty) 字节级回滚与敌意 mid-dispatch 降级（纯格式重写摘要不可见 by-design、携带 assume-unchanged 变体 `CONTROL_PLANE_TAMPERED` 检出）、锁定 worktree `remove`/`move` 拒绝 → unlock → move → repair（`repoHash` common-dir 共享单库 `state.db`、新编译态 CLI `status` 经 worktree-move re-key 桥接从移动路径读回 ACTIVE run（W89 EXPOSED-2 修复：旧根消失 + 保留 admin 目录 + gitdir 回指同一 common-dir 时重键到规范移动路径，存活兄弟工作树绝不合并）与宿主 bound-session rebind 恢复）、`.git` 文件损坏 repair 前失败关闭与 `git worktree repair` 字节级修复，及移动工作树 T2 三内置 Oracle 闭环与严格 Curia 导出。 | [worktree-move-indexv4-demo.test.ts](../evals/worktree-move-indexv4-demo.test.ts) |
| 26 | [run-mega-diff-rename-linearity-demo.mjs](./run-mega-diff-rename-linearity-demo.mjs) | `T2` / 8,500 文件数据平台 + 5MB/100k 行 mega-diff + 500 跳 R050 改名链 + 20MB 二进制 `.pack` | 8,500+ 文件三语种数据平台（TS vitest / Go `go test -json` / Python unittest，502 提交 `git fast-import`）：5MB/100,000 行单文件 TS 与 50,000 行 unified diff 仅末 hunk 含 slop（`as any` + `EMPTY_CATCH`）`< 3s` O(N) 线性捕获（10k/25k/50k 行计时）与编译态 CLI mega-diff 预算、`diff.renameLimit=1000` 下 500 文件 R050 改名 oldPath 追踪（500 `SECURITY_GUARD_REGRESSION` 全落新路径）与 `renameLimit=10` 跳过对照及 500 跳链末端安全守卫改名逃逸检出、真实 20MB git `.pack` delta（pack-objects + index-pack + verify-pack）`< 500ms` NUL 跳过零 UTF-16 误报与未跟踪二进制跳过 / UTF-16 阳性对照，及 T2 三内置 Oracle 闭环与严格 Curia 导出。 | [mega-diff-rename-linearity-demo.test.ts](../evals/mega-diff-rename-linearity-demo.test.ts) |
| 27 | [run-planetary-space-ground-100k-scale-demo.mjs](./run-planetary-space-ground-100k-scale-demo.mjs) | `T3` / 100,000 文件 200 服务天地网络 + midx + commit-graph + 双 Worktree | 共享 harness 的 EXTREME 档：100,000 文件 / 200 服务 / 20,000,000 层对，`multi-pack-index` + `commit-graph` 打包、200 包 `tscRepoDigest` 缓存、移植的 mega-diff O(N) 线性度检查、Go + Python 双工作树 T2 与主仓 T3 闭环、崩溃恢复及编译态 CLI 严格 Curia。 | [planetary-space-ground-100k-scale-demo.test.ts](../evals/planetary-space-ground-100k-scale-demo.test.ts) |

## 隔离与零污染保证

所有示例脚本均在启动时通过 `mkdtempSync` 于系统临时目录创建独立沙箱，内部包含专属临时 Git 仓库与隔离的仓外 `$DSH_HOME`（SQLite 控制面 `state.db` 落盘于该临时 `$DSH_HOME`，既不写入当前工作仓库，也不触碰本机用户级 `~/.dsh`），并在外层 `try / finally` 中执行 `rmSync(sandbox.root, { recursive: true, force: true })` 彻底回收全部临时文件，确保运行结束后工作树与本地环境保持零污染。

多语言示例 [run-polyglot-monorepo-demo.mjs](./run-polyglot-monorepo-demo.mjs) 会自动探测本机 `python3`、`go` 与 `cargo` 工具链：存在时执行真实命令并将 `CARGO_TARGET_DIR` 指向临时沙箱内目录，缺失时自动降级到确定性 `parseMachineReport` 校验或沙箱内隔离 `cargo` 垫片，因此无额外外部环境依赖即可在任意 `Node >= 22.19.0` 机器上稳定通过。

## 相关参考

架构基线与旗舰模式协议详见 [README.md](../README.md)、[docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与 [docs/ULTRACODE_SPEC.md](../docs/ULTRACODE_SPEC.md)。
