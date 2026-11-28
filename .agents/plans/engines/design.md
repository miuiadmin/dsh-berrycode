# engines（确定性执行与验证引擎）总体设计

Type: spec
Status: active
Updated: 2026-11-28
Version: 1.0.0

一句话说明：定义 Layer 1（`@berrycode/engines`）零 DSH 依赖的 SQLite 存储与会话锁、临时索引 Post-Bash 真理对账、不可变裁判树与 Monorepo 依赖复用、多语言覆盖率降级、Curia 取代链读取及 `selftest` 合成夹具引擎。

## 背景

`packages/engines` 承接全部确定性 I/O 与验证逻辑（总预算 ≤ 2,700 LOC），仅依赖 `@berrycode/core` 与 Node 22+ 原生模块（`node:sqlite` 延迟动态导入）。本规格关闭审计项 P0-02、P0-06、P0-07、P0-08、P0-09、P1-07。

## 范围

- 包含：`sqlite-store.ts`、`git-workspace.ts`、`diff-guard.ts`、`native-analyzers.ts`、`judge-runner.ts`、`selftest.ts`。
- 不包含：Cordis 生命周期钩子、Zod 工具注册与 React 客户端（归属 [dsh-host](../dsh-host/design.md)）。

## 契约

### 1. SQLite 存储、并发会话锁与自动排除（`sqlite-store.ts`）

- 建表脚本唯一权威在 [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §5.1（含 `PRAGMA busy_timeout = 5000`、`CHECK (col IS NULL OR col IN (...))` 与 3 条 `ledger_notes_fts` 同步触发器）。
- 单仓单活跃 Run 会话锁：同一 `workspace_root` 同时最多允许 1 条 `state !== 'IDLE'` 的 Run；其他 DSH 窗口访问同一仓库时：
  - 若 `owner_session_id === currentSessionId`：正常续接；
  - 若不同会话且 `lease_expires_at > now` 且 `process.kill(owner_pid, 0)` 存活：另一窗口强制只读（T0/T1 不受阻塞，`/berry` 与 `/berry ultracode` 返回 `RUN_LOCKED_BY_OTHER_SESSION`）；
  - 若原进程已死或租约过期：允许显式 `/berry resume` 原子接管并刷新 `owner_session_id`、`owner_pid`、`lease_expires_at`（默认 5 分钟心跳续租）。
- 目标业务仓排除初始化：首次为目标仓创建 `.dsh/berrycode/state.db` 时，幂等向 `<repo>/.git/info/exclude` 追加 `.dsh/berrycode/`（绝不擅自改写用户仓库提交的 `.gitignore`），防止 SQLite WAL 文件触发 R1 控制面越界误报。

### 2. 临时索引 Post-Bash 工作树真理对账与后台边界（`git-workspace.ts`）

- 写前快照协议：每次前台 `bash` 执行前，在系统临时目录创建一次性 `GIT_INDEX_FILE`，执行 `git read-tree HEAD && git add -A -- ':!.dsh/berrycode'` 后取 `preTreeSha = git write-tree`，随即删除临时索引文件；全过程零修改用户真实 `.git/index`，精准覆盖已暂存、未暂存与合法未跟踪文件。
- 写后对账与物理回滚：前台 `bash` 完成后以同一临时索引方式计算 `postTreeSha`，比对 `git diff-tree --name-status -r preTreeSha postTreeSha`：
  - 若任一变更路径命中受保护集合（`.dsh/berrycode/**`、活跃 `NG-*` 禁区、未豁免的 `locked_test_paths`，所有路径先按「上溯最近存在祖先再 `realpath` + Git 顶层边界」验证）：对 `A`（新增未跟踪）路径执行物理删除，对 `M/D` 路径执行 `git checkout preTreeSha -- <path>` 精确还原至本次 `bash` 前字节，并返回 `FirewallBlockError`；
  - 凡存在合法变更路径：原子递增 `runs.workspace_tree_epoch`，查询 `dep_index` 更新命中 Oracle 的 `dirty_epoch = workspace_tree_epoch` 与 `proof_status = 'stale_by_ripple'`。
- 并发与后台 `bash` 边界：同一 Run 的前台写工具与 `bash` 在写锁上串行化；若工具调用含 `run_in_background: true`，登记活跃后台句柄，在进入 `VERIFYING` 或 `integrateToMain` 前强制执行一次全工作树真理对账，捕获后台进程在 `post-execute` 之后落盘的任何变更或越界写入。

### 3. 不可变裁判树与 Monorepo 依赖复用协议（`judge-runner.ts`）

- 物理载体：复用预热 Worktree 槽位池（位于 `.dsh/berrycode/worktrees/slot-0` 与 `slot-1`，固定上限 ≤ 2，已纳入 `.git/info/exclude`），或单槽模式下使用只读裁判槽位 `.dsh/berrycode/worktrees/judge`。
- 依赖目录零拷贝复用：创建裁判树后，按生态探测主仓依赖目录（`node_modules`、各子包 `packages/*/node_modules`、`.venv`、共享 `CARGO_TARGET_DIR` / `GOMODCACHE` 环境变量），采用只读符号链接或环境变量指向主仓依赖，避免百兆级重复安装导致 `ENOSPC`。
- Lockfile 变动刷新：若本次生产 Diff 触及 `package.json`、`pnpm-lock.yaml`、`package-lock.json`、`pyproject.toml`、`Cargo.toml`、`go.mod`，跳过只读软链复用，在裁判槽位执行仓内锁定安装命令（如 `pnpm install --frozen-lockfile --offline` 优先）后再跑 Oracle。
- 精确叠加规则：裁判树先 `git reset --hard <base_commit_sha>`，随后仅叠加两类补丁——① 本 Run 已批准的测试文件（含新立项并签发 Red Receipt 的验收测试）；② 当前单元的生产代码 Diff（剥离任何未豁免的锁定测试修改）。若叠加出现冲突，直接判 `ORACLE_APPLY_CONFLICT` 回退 `EXECUTING`。
- 空集必红铁律：解析测试框架输出或结构化报告（Vitest/Jest/Node test/pytest/cargo test/go test），若实测运行用例数为 `0`（即使进程退出码为 `0`），一律强制判定 `proof_status = 'failed'`，错误类记为 `ZERO_TESTS_EXECUTED`。

### 4. 非 JS/TS 语言覆盖率降级与 Diff Guard / Curia 集成（`diff-guard.ts`、`native-analyzers.ts`）

- Rung 5 覆盖率分层策略：
  - Node / JS / TS 生产改动：挂载 `NODE_V8_COVERAGE` 统计本次 `git diff` 新增生产行覆盖率，阈值默认 `>= 0.80`（豁免 `.d.ts` 与纯类型导出文件）；
  - Python / Go / Rust 生产改动：优先探测仓内 `pytest --cov` / `go test -coverprofile` / `cargo llvm-cov`，若可用则按同样 80% 新增行阈值校验；若目标仓未安装对应覆盖率工具，或改动全为配置/SQL/Shell/文档，`v8_diff_coverage` 显式记 `NULL` 并在 I3 闭环中豁免覆盖率门槛（同时在验证回执标注 `coverage_mode: 'exempt_unsupported_runtime'`）。
- 原生分析与 Curia 取代链感知：`native-analyzers.ts` 自动探测并运行仓内 `tsc --noEmit --incremental`、`oxlint`/`biome`/`eslint`、`ruff`、`cargo clippy`；若目标仓存在 `.agents/tools/check-docs.mjs`，自动挂接 `--strict` 校验文档树；内置轻量化 Curia 头块读取函数 `resolveCuriaDocument(path)`（≤ 60 LOC），遇 `Status: superseded` 沿 `Superseded-by:` 最多 16 跳解析到现行终点供 UltraCode 调研消费。

### 5. 检测器自检引擎（`selftest.ts`）

- 执行入口：`berrycode selftest`（CLI）与 `/berry selftest`（DSH 命令）。
- 零活树读写：在 `os.tmpdir()` 构造合成临时 Git 仓，依次验证 6 条必红坏样例与 2 条必绿好样例——① `diff-guard` 放行合法改动、必拦 `process.env.VITEST` 后门与空 `catch`；② `firewall` 必拦 `.dsh/berrycode/**` 与 symlink 逃逸路径；③ `git-workspace` 必拦 `bash` 偷改锁定测试并精准还原；④ `judge-runner` 必拦 0 用例空集（退出码 0 仍判 `failed`）；⑤ `sqlite-store` 必拦非法 `outcome`/`last_assess_verdict` 并验通 FTS5 增删改检索；⑥ `workflow-assess-gate` 必拦跳过 `workflow` 评估关单。任一腿失败退出码 1。

## 验收标准

- [ ] `sqlite-store.ts` 单测覆盖全部 6+1 表 DDL、非法枚举拒绝、FTS5 同步触发器与跨窗口会话锁抢占
- [ ] `git-workspace.ts` 单测覆盖临时 `GIT_INDEX_FILE` 快照不污染真实 `.git/index`、越界新建未跟踪文件删除、已有文件精确还原与 `.git/info/exclude` 幂等注册
- [ ] `judge-runner.ts` 单测覆盖依赖软链复用、lockfile 变动检测、0 用例空集必红与非 JS/TS 语言覆盖率 `NULL` 豁免
- [ ] `diff-guard.ts` 与 `native-analyzers.ts` 单测覆盖补丁异味拦截、安全红线防跌落与 Curia `Superseded-by` 多跳终点解析
- [ ] `selftest.ts` 独立子进程运行全 8 腿通过，且故意破坏任一守卫逻辑时自检必报红

## 适用边界

本引擎假定目标工作区位于本地 POSIX 文件系统且已安装 `git`；无 Git 目录的只读/纯静态检查通过 CLI 降级模式运行，不提供裁判树与 Post-Bash 回滚。
