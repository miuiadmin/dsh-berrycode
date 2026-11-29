# engines（确定性执行与验证引擎）总体设计

Type: spec
Status: active
Updated: 2026-11-29
Version: 1.1.0

一句话说明：定义 Layer 1（`@berrycode/engines`，≤ 2,950 LOC）零 DSH 依赖的仓外防篡改 SQLite 与在线迁移器、O(dirty) 全非只读工具对账与加固 Git、传递式测试底座闭包原地验证、崩溃取证、零 LLM 上下文预热、仓外战报导出与 12 腿 `selftest`。

## 背景

`packages/engines` 是 Layer 1 底层执行协议的唯一权威归属（DDL 与上位不变量见 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §4–§5）。v1.1.0 吸收二轮对抗审计核心升维：状态库物理迁出仓外并配 RAM 哨兵 fail-closed、废弃全仓冷临时索引改用 O(dirty) 毫秒引擎、砍掉极脆的核心独立裁判树 Worktree 改为传递测试闭包原地验证、新增 `sqlite-migrations`、`forensics`、`context-prewarmer`、`flight-exporter` 与 12 腿 `selftest`。

## 范围

- 包含：`sqlite-store.ts`、`sqlite-migrations.ts`、`git-workspace.ts`、`diff-guard.ts`、`arch-fitness.ts`、`native-analyzers.ts`、`judge-runner.ts`、`forensics.ts`、`context-prewarmer.ts`、`flight-exporter.ts`、`selftest.ts`（含 `index.ts` 共 12 文件）。
- 不包含：并发多槽 Worktree 池（外置 `dsh-berrycode-parallel`，仅通过 `WorkspaceSlotPort` 对接）、`.berrycode/test-env.yaml` 多服务编排（延后至可选扩展）、Cordis 钩子（归属 [dsh-host](../dsh-host/design.md)）。

## 契约

### 1. 仓外防篡改存储与在线迁移器（`sqlite-store.ts`、`sqlite-migrations.ts`）

- 物理路径：`$DSH_HOME/berrycode/repos/<sha256(realpath(git-common-dir)).slice(0,16)>/state.db`（目录权限 `0700`、文件 `0600`），目标仓库零 `.dsh/berrycode/` 与零 `.git/info/exclude` 写入。
- 短同步事务与 RAM 哨兵（严禁跨 `await` 持写锁）：全部读写在极短同步 `BEGIN IMMEDIATE` 事务中完成；宿主在 RAM 维护预期三元组 `(ino, PRAGMA data_version, criticalTableSha256)`，每次非只读工具结束后与状态跃迁前强制比对——任何外部篡改导致失配立即 fail-closed 返回 `CONTROL_PLANE_TAMPERED` 切入 `PAUSED`，绝不信任被篡改的磁盘库。
- 单仓单活跃 Run 租约锁：同仓其他会话在原 `owner_pid` 存活且 `lease_expires_at > now` 时只读降级（返回 `RUN_LOCKED_BY_OTHER_SESSION`）；原进程死亡或租约过期后允许 `/berry resume` 原子接管。
- 在线迁移器（`sqlite-migrations.ts`）：按 `PRAGMA user_version` 顺序执行幂等迁移；若磁盘 `user_version > CODE_SCHEMA_VERSION` 立即拒写并返回 `SCHEMA_VERSION_TOO_NEW`；升级前先 WAL checkpoint 并留存最近 3 份 `.bak` 备份，表结构变更采用 SQLite 12 步建表重建 + `PRAGMA foreign_key_check` 校验。

### 2. O(dirty) 全非只读工具对账、加固 Git 与无损崩溃取证（`git-workspace.ts`、`forensics.ts`）

- **全量加固 Git（`execHardenedGit`）**：全部内部 Git 子进程强制附加 `--no-replace-objects -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null -c diff.external= --no-ext-diff --no-textconv`，并实行子进程环境变量白名单脱敏（剔除密钥类变量）。
- **O(dirty) 毫秒对账（15–80ms，零写 `.git/objects`）**：
  - 派发前（仅在 `tools/execute` around-dispatch 登记）：运行 `git --no-optional-locks status --porcelain=v2 -z` 取得当前脏文件集合，仅对脏文件（按 `(mtimeMs, size)` 缓存且单文件上限 10MB）与受保护闭包（登记 `(dev, ino)` 并校验 `stat.nlink === 1` 封杀 POSIX 硬链接）做选择性内存/仓外预镜像，同时计算 `<3ms` Git Control-Plane Digest（`HEAD`/refs/`.git/config`/`.git/hooks` 列表）；
  - 派发后（无条件执行，不受 `isError` 影响）：重跑 `status --porcelain=v2 -z` 与 Control-Plane Digest 比对——若检出越界触碰敏感路径/Non-Goal/传递测试闭包/Git 控制面或 `nlink !== 1`，删除越界新建未跟踪文件并按预镜像精确还原既有文件，返回 `FIREWALL_BLOCKED`；凡合法写入即递增 `workspace_tree_epoch` 并同步更新命中 `oracles.dirty_epoch` 与 `proof_status = 'stale_by_ripple'`。
- **无损崩溃恢复与脱敏取证（`forensics.ts`）**：
  - 提交前向 `runs.pending_integration_tree_sha` 预登记预期树哈希，防伪造 Trailer 欺骗恢复前滚；
  - 崩溃重启先清死 PID `.git/*.lock`，将脏工作区零拷贝快照至 `refs/berrycode/crash/<run>/<ts>`（绝不 `git reset --hard` 移动用户分支 HEAD 或销毁 Run 前人类 WIP），再按校验通过的绿灯提交树精确还原受管文件；
  - 日志采用环形落盘（单文件保留首 16KB + 尾 64KB，目录 50MB LRU），取证使用末尾 4KB seek 读取并强制经凭据正则脱敏后生成 `RecoveryBriefing`（≤ 1,536 B）。

### 3. 传递式测试底座闭包原地验证与 Flaky 鉴伪（`judge-runner.ts`）

- **传递式测试底座闭包冻结**：Oracle 锁盘时静态计算并持久化 `oracles.locked_closure_hashes_json`，覆盖：锁定测试文件、`package.json`、`tsconfig*.json`、测试/构建配置及其声明的 `setupFiles`/`globalSetup`、祖先目录自动加载的 `conftest.py`、`.env*`、lockfile、静态 `import/require` 可达 helper/fixture 以及测试 runner 关键入口/dist 文件哈希；原地运行前逐项复核哈希一致，且核验源码/测试目录无未登记的未跟踪遮蔽文件。
- **严格 `argv` 白名单与机器报告 0 用例必红**：拒绝 `node -e`、`sh -c` 与 `--passWithNoTests` 等逃逸参数；宿主按框架自动附加机器报告参数（Vitest/Jest `--reporter=json`、pytest `--junitxml`、Go `-json`、Cargo `--message-format=json`），强制断言 `passed >= 1 && failed === 0 && skipped === 0`（运行用例为 0 一律判 `ZERO_TESTS_EXECUTED`）。
- **前置构建、进程组强回收与防 TOCTOU**：识别仓内 build-before-test 拓扑自动前置构建；测试进程以 `detached: true` 启动并配 `bind(0)` 动态端口环境变量，超时或结束一律按 `-pgid` 强杀整组孤儿进程；`submit_unit` 冻结 `candidateTreeDigest`，验证完成后与合入前复核零漂移（防 `nohup` TOCTOU）。
- **统一覆盖率与自动回填 `dep_index`**：Node 挂 `NODE_V8_COVERAGE`，其他生态走统一 40 LOC LCOV 解析器（无覆盖率工具记 `NULL` 豁免），并将本次测试覆盖到的真实源码路径自动回填 `dep_index`。
- **2 探针确定性 Flaky 鉴伪**：命中 `SUSPECTED_FLAKE` 时执行单用例隔离重跑 + 影响面/基线对照，按 [core/design.md](../core/design.md) 3 桶规则分诊。

### 4. Diff Guard、原生分析器、架构适应度、上下文预热与战报导出

- **`diff-guard.ts`（<100ms）**：拦截空 `catch`、无因 `as any`/`@ts-ignore`、生产环境测试嗅探后门（`VITEST/JEST/NODE_ENV/process.argv/import.meta.vitest/globalThis.expect/process.exit(0)`）、安全关键路径净删校验、跳测/永真断言（`xit`/`it.todo`/`xfail`/`t.Skip`/`#[ignore]`）及新增私钥/Token 前缀。
- **`native-analyzers.ts` & `arch-fitness.ts`**：自动调用仓内 `tsc`/`oxlint`/`biome`/`eslint`/`ruff`/`cargo clippy` 与 `.agents/tools/check-docs.mjs --strict`（存在即启用，对无根 `tsconfig.json` 的 pnpm/Turbo/Nx Monorepo 自动向上发现分包 `tsconfig.json`，含符号链接/子模块边界守卫且最多 4 个去重项目；含退役残余引用校验，取消信号采用与 `AbortSignal` 结构化兼容的 `CancelSignal`）；若仓内存在 `.berrycode/arch-manifest.yaml` 或 `.berrycode/arch-manifest.yml`，自动调用 `arch-fitness.ts`（`findArchManifestPath`/`parseArchManifest`/`runArchFitnessCheck`，内置线性时间 `stripYaml` 免疫 ReDoS）执行 `arch-manifest` 检查，校验 `layers`（`globs` 与 `forbid_imports`）、`canonical_owners` 与 `public_api`（含重导出追踪），缺省静默。
- **`context-prewarmer.ts`（<80ms，0 LLM）**：绿灯合入提取新增公开导出符号登记 `ledger_notes(kind='shared_primitive')`；Slice `refine_sketch` 冻结编译 Living Reuse Catalog（≤1.2KB）；派发 Fresh Subagent 时组装四路预热包（≤2.2KB：Wave 0/邻域导出签名 + `git log` 共变文件 + FTS5 债/决策 + Curia 头块/取代链解析后的现行标准指针，以及 opt-in `.berrycode/specs/*.md` 规范指针）。
- **`flight-exporter.ts`（<50ms，0 LLM）**：只读编译 SQLite + Git Trailer 输出仓外 `exports/<runId>.{md,json}`；显式 CLI `--curia`（程序化 API 选项 `writeCuriaDir`）输出严格通过 `check-docs.mjs --strict` 的 Curia `research/` 复盘报告与决策笔记草稿。

### 5. 12 腿检测器自检引擎（`selftest.ts`）

零活树读写，在 `os.tmpdir()` 合成临时 Git 仓执行 12 腿必绿/必红自检：① 合法提交全绿；② `diff-guard` 拦 `process.env.VITEST` / `globalThis.expect` / 空 `catch` / 私钥前缀；③ R1 拦仓外控制面与 `.env` 凭据路径；④ R2 拦 symlink 逃逸与嵌套子模块；⑤ R4 拦 POSIX 硬链接穿透锁定测试；⑥ 外部 `sqlite3` 改库触发 RAM `data_version` 哨兵 fail-closed；⑦ `git config diff.external=/bin/true` 被 `execHardenedGit` 挡下；⑧ 写盘后抛错仍被 `tools/execute` 无条件对账回滚；⑨ `judge-runner` 拦 0 用例空集与测试 helper 篡改；⑩ SQLite 拦非法 `outcome`/`last_assess_verdict` 并验通 `v1→v2` 迁移与高版本拒写；⑪ `workflow-assess-gate` 拦 0 子代理空壳评估与幻觉 `src/ghost.ts:999`；⑫ `flight-exporter`（`writeCuriaDir` / CLI `--curia`）产出通过 Curia `--strict`。

## 验收标准

- [x] `sqlite-store.ts` 与 `sqlite-migrations.ts` 单测覆盖仓外建库权限、RAM 哨兵外部篡改必捕、FTS5 同步触发器与 `v1→v2` 无损迁移及高版本拒写
- [x] `git-workspace.ts` 与 `forensics.ts` 单测覆盖 O(dirty) 对账 10 万文件级延迟、POSIX 硬链接拦截、`execHardenedGit` 免疫 `diff.external` 与无损保留 WIP 恢复 + 凭据脱敏
- [x] `judge-runner.ts` 与 `arch-fitness.ts` 单测覆盖传递测试闭包锁定（含 `setupFiles`/`conftest.py`）、机器报告 0 用例必红、`pgid` 孤儿强杀、V8/LCOV 回填 `dep_index`、2 探针 Flaky 鉴伪与 `.berrycode/arch-manifest.yaml`/`.yml` 校验
- [x] `context-prewarmer.ts` 与 `flight-exporter.ts` 单测覆盖 L1 复用目录 ≤1.2KB、预热包 ≤2.2KB、Curia 取代链与 opt-in `.berrycode/specs/*.md` 解析及 `writeCuriaDir`（CLI `--curia`）通过 `check-docs.mjs --strict`
- [x] `selftest.ts` 独立子进程 12 腿全绿，故意破坏任一守卫逻辑时自检必报红

> Verified: 2026-11-29 · f6fc275 · 5/5 · tests 146
> Quality reviewed: lead agent 于提交 f6fc275 复审 packages/engines/src/*：11 模块（含 index.ts 共 12 文件）合计 2,633 LOC ≤ 2,950 LOC，涵盖面向 pnpm/Turbo/Nx Monorepo 的 Rung 2 分包 tsconfig.json 自动发现（含符号链接/子模块边界守卫）、零 SQLite 子路径导出、线性时间 stripYaml、OAuth2/HTTPOAUTH Diff-Guard 守卫与 Racy-Git/符号链接祖先/子模块安全恢复，146 条单测与 12 腿自检全绿 · 2026-11-29

## 适用边界

本引擎面向 POSIX 本地 Git 仓库（含主仓与链接 `git worktree`）；`@berrycode/engines` 额外提供 `./diff-guard`、`./native-analyzers`、`./git-workspace`、`./forensics` 四个零 `node:sqlite` 子路径导出，供 CLI 代码分割后对无 Git 或纯静态检查场景延迟导入降级运行，不触发 `node:sqlite` 加载且不提供 O(dirty) 对账与崩溃 ref 快照。
