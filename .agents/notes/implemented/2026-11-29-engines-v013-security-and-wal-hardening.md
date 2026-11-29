# Agent Note: Waves 64–70 引擎安全、WAL 只读快照与 v0.1.3 架构加固

Status: implemented

## Problem

在完成真实 DSH `0.2.2-rc.5` 运行时对齐后，Waves 64–70（`b758599` 至 `9b20d7f`）的多轮对抗审计与真机实战暴露出六类高危安全与确定性缺口：

- **脱敏、Curia 语义与静态检查缺口**：外部 `.json` / `.md` 飞行报告未全量脱敏（`FE-01`）；预热器未区分 `spec` 与非 `spec` 的 `Status: done` 语义（`CP-01`）；架构适应度漏判同行声明导出、`const enum` 与命名空间重导出（`AF-01`）。
- **Oracle 执行器反走私与闭包逃逸**：`--` 下划线变体标志、五语高危标志、解释器注入变量与符号链接逃逸可绕过门禁；崩溃 / OOM 可能误判为 `ZERO_TESTS_EXECUTED` 且孤儿孙进程阻塞回收（`JR-01..07`、`JR-W65-01..07`）。
- **SQLite 读路径哨兵缺失与 WAL 并发误报**：只读查询绕过内存哨兵且 FTS5 存在超长查询 DoS 风险（`SS-01..02`）；CLI 开启多条非锁定连接并在宿主并发写入时因 `data_version` 递增触发误报篡改（`W68-SQLITE-01`、`W68-CLI-01`）。
- **Git 工作区链接解析与非目录祖先回滚漏洞**：`path.resolve()` 预折叠掩盖 `symlink/..` 逃逸；锁定目录被符号链接或普通文件替换时回滚可能写穿禁区或抛 `EEXIST`；`config.worktree`、linked worktree `.git` 与链式 `HEAD` 校验不足（`GW-1..4`、`W68-GW-01`）。
- **Diff-Guard 逐行正则绕过与 ReDoS 风险**：跨行块注释、模板字面量、Go 原始串、正则字面量、JSX 与畸形长行存在误剥离、绕过与二次方回溯风险（`DG-1..6`、`W68-DG-01..06`、`W69-DG-01..03`）。
- **v0.1.3 草稿测试边界、熔断状态机与 Slice 收口作用域**：草稿路径未规范化可被绝对路径、符号链接或通配符绕过；`C5_DEADLOCK` 漏计后置回滚且可能覆写既有 `PAUSED` 原因；部分 `slice_closeout` 可能漏检空 `reqIds` 守卫或误颁全量背书（`V013-*`）。

## Decision

在 Waves 64–70 冲刺中闭环上述安全边界与确定性引擎契约，严守核心五包 `≤ 7,500 LOC` 硬红线与零新增运行时外部依赖：

### 1. 外部报告脱敏、Curia 2.7.0 状态语义与架构拥有者加固

- **外部 JSON / MD 飞行报告脱敏（`FE-01`）**：[flight-exporter.ts](../../../packages/engines/src/flight-exporter.ts) 通过 `JSON.stringify` replacer 递归脱敏全部字符串字段（保持合法 JSON），并对外部 `.md` 产物执行 `redactSensitiveText()`。
- **Curia 2.7.0 `Status: done` 作用域对齐（`CP-01`）**：[context-prewarmer.ts](../../../packages/engines/src/context-prewarmer.ts) 的 `resolveCuriaEndpoint()` 仅保留 `Type: spec` 且 `Status: done` 的长期契约：
  - 非 `spec` 文档的 `Status: done` 无论直达还是位于 `Superseded-by` 链终点均予过滤。
- **`arch-fitness` TS 权威拥有者补全（`AF-01`）**：[arch-fitness.ts](../../../packages/engines/src/arch-fitness.ts) 扩展 `EXPORT_SYM_RE` 与 `DECL_EXPORT_RE`：
  - 捕获 `;` / `{` / `}` 后的同行声明导出、`export const enum`（覆盖拥有者与 `public_api`）及 `export * as Ns from '...'`。

### 2. `judge-runner` 标志反走私、环境剥离与闭包封锁（`JR-01..07`、`JR-W65-01..07`）

在 [judge-runner.ts](../../../packages/engines/src/judge-runner.ts) 落地五层防线：

- **下划线标志归一（`JR-01`）**：`normFlag()` 在 `validateOracleArgv()` 与 `augmentWithMachineReport()` 中将 `--` 标志名内的 `_` 归一为 `-`，阻断 `--test_reporter`、`--experimental_loader`、`--env_file`、`--test_global_setup` 与 `--experimental_config_file` 绕过。
- **跨语言标志反走私（`JR-02`、`JR-W65-02..05`）**：
  - Node：封禁 `--test-global-setup`、`--run`、`--experimental-(default-)config-file`。
  - Vitest / Jest：封禁聚合短参 `-uc` / `-ur` / `-r`、`--configLoader`、`--root` / `--rootDir` / `--dir`、`--workspace`、`--pool` 与 `--execArgv` / `--poolOptions.*.execArgv`。
  - Vitest / Jest 报告与钩子：封禁 `--browser.provider`、`--mergeReports`、`--diff`、`--coverage.customProviderModule`、`--testSequencer` 与 `--moduleNameMapper`。
  - pytest / Go / Cargo：封禁 pytest 聚合短参 `-[vqxsla]*[cpo]`、`--rootdir` / `--confcutdir`；Go `-C`、`-toolexec`、`-overlay`、`-modfile`、`-ldflags`、`-gccgoflags`；Cargo `-Z`、`-m`、聚合短参 `-[qvr]*[Zm]`、`--config` 与 `--manifest-path`。
- **运行器注入环境变量剥离（`JR-07`、`JR-W65-01`）**：`SECRET_ENV_RE` 剥离动态链接与解释器注入变量，并严守 `AWS_` 下划线边界：
  - 覆盖 `LD_*`、`DYLD_*`、`NODE_OPTIONS`、`NODE_PATH`、`BASH_ENV`、`ENV`、`PYTHON*`、`PYTEST_*`、`GOFLAGS`、`GOENV`、`PERL5OPT`、`RUBYOPT` 及 Cargo / Rust 变量（含 `CARGO_TARGET_*_{RUNNER,LINKER,RUSTFLAGS,RUSTDOCFLAGS}` 与 `RUSTDOC*`）。
- **符号链接闭包与遍历封锁（`JR-03`、`JR-04`、`JR-W65-06..07`）**：
  - `computeTestClosureHashes()` 经 `toLogical()` 处理未解析 `repoRoot`，双录逻辑与规范路径，并将逃逸或悬空闭包链接记为 `'SYMLINK_ESCAPE'` 故障封闭。
  - `walkFiles()` 与 `verifyTestClosureHashes()` 将递归限定在 `absRoot` 内，拦截逃逸 shadow 目录链接且不泄露宿主文件名。
- **崩溃 / OOM 分类与孤儿进程组收割（`JR-05`、`JR-06`）**：`parseMachineReport()` 计入套件加载崩溃与 Go 包级构建失败；`runOracleInPlace()` 将 `SIGKILL` / `137` 归类为 `ORACLE_FAILED`；`spawnWithGroupKill()` 在子进程 `exit` 时即向 `-child.pid` 发送 `SIGKILL` 回收孤儿孙进程。

### 3. SQLite 读路径哨兵、原子 WAL 只读快照与 CLI 统一（`SS-01..02`、`W68-SQLITE-01`、`W68-CLI-01`）

- **读路径哨兵与 FTS5 限幅（`SS-01`、`SS-02`）**：[sqlite-store.ts](../../../packages/engines/src/sqlite-store.ts) 在读路径强制执行 `verifyBeforeWrite()` 并收紧 FTS5 词元上限：
  - 覆盖 `getActiveRun()`、`listRuns()`、`searchLedgerNotes()`、`listLedgerNotes()` 与 `listEvents()`；`sanitizeFtsQuery()` 限幅 `4,096` 字符、单词元 `64` 字符、去重词元 `32` 个。
- **原子 `readOnly: true` WAL 快照与幂等关闭（`W68-SQLITE-01`）**：`SqliteStateStore.open({ readOnly: true })` 配置 `PRAGMA busy_timeout = 5000` 并校验 `user_version` 不高于代码架构版本：
  - 先执行 `BEGIN;` 钉住 WAL 快照再采集内存哨兵；只读 `runInShortTx()` 仍校验哨兵（可拦截磁盘 inode 替换且不受宿主并发写入的 `data_version` 递增误扰），`close()` 先安全 `ROLLBACK;` 再幂等关闭。
- **CLI 单通道只读统一（`W68-CLI-01`）**：[bin.ts](../../../packages/cli/src/bin.ts) 为预检 `probe` 补齐 `busy_timeout = 5000`：
  - 将 `status`、`debt` 与 `export` 的全部查询（含 `listRuns()` 与 `listLedgerNotes(undefined, 'debt')` 回退）统一收口到同一条 `readOnly: true` 快照连接，移除辅助 `DatabaseSync` 实例。
- **同批引擎安全补强（`FR-01..02`、`NA-1`）**：
  - [forensics.ts](../../../packages/engines/src/forensics.ts) 启用 `--literal-pathspecs`，排除被忽略项与符号链接祖先，暂存失败即中止恢复，并为 `readTailRedacted()` 增加 `4 KB` 前视脱敏窗口与截断 PEM 清理。
  - [native-analyzers.ts](../../../packages/engines/src/native-analyzers.ts) 用 `isSafeTsconfig()` 校验 [.agents/tools/check-docs.mjs](../../../.agents/tools/check-docs.mjs)，阻断逃逸或子模块符号链接注入。

### 4. `git-workspace` 逐段链接解析、控制面校验与非目录祖先回滚（`GW-1..4`、`W68-GW-01`）

在 [git-workspace.ts](../../../packages/engines/src/git-workspace.ts) 收紧四项工作区边界：

- **符号链接与普通文件祖先回滚（`GW-1`、`W68-GW-01`）**：`clearSymAnc()` 在回滚检出前检测并解除替换锁定目录的符号链接祖先与普通文件祖先（`R2_NONDIR_ANCESTOR`），杜绝写穿禁区或触发 `EEXIST`。
- **逐段 `symlink/..` 安全路径解析（`GW-2`）**：`realpathNearest()` 改为逐段推进（带 `40` 跳环保护），消除 `path.resolve()` 预折叠导致的 `resolveSafePath()` 越界漏判。
- **Git 控制面完整性深化（`GW-3`）**：`verifyGitControlPlane()` 纳入 `.git/config.worktree` 摘要、linked worktree `.git` 指向身份校验及链式 `HEAD` 符号引用追踪（成环即故障封闭）。
- **目录硬链误报消除（`GW-4`）**：`FileSnap` 记录 `isFile` 字段，避免将受保护目录误判为硬链接或误删目录内未跟踪文件。

### 5. 单遍 O(N) `diff-guard` 词法扫描器（`DG-1..6`、`W68-DG-01..06`、`W69-DG-01..03`）

在 [diff-guard.ts](../../../packages/engines/src/diff-guard.ts) 以有状态单遍扫描器 `stripDiffLines()` 取代逐行正则剥离：

- **语境精准剥离与反混淆（`DG-1..6`）**：区分 JS / TS 正则字面量、除法与 Go 原始反引号字符串；将类型豁免理由限定于显式注释前缀；补齐空白、注释、可选链、下标访问与 Python `assert` / `skipif` / `except ... pass #` 变体检测；跨连续行追踪块注释 / JSDoc 并保留 `*/` 后代码。
- **严格 O(N) 抗 ReDoS 与跨行模板追踪（`W68-DG-01..06`）**：引入行内 `deadQ` 位掩码与 `deadRe` `Uint8Array` 记忆化，将畸形引号与未闭合正则类扫描封死在 O(N)；追踪跨行模板字面量、Go 原始串与嵌套 `${...}` 插值；捕获下标式 `NODE_ENV` 与非精确 `argv` 嗅探，并以 `oldLine` 精确追踪删除行消除删注释误报。
- **跨行 `parenCtrl` 与 JSX 文件限定（`W69-DG-01..03`）**：在连续 hunk 跨行时延续 `parenCtrl` 栈状态，并将 JSX `/>` 与 `</` 启发式严格限定在 `.[jt]sx` 文件，消除纯 `.ts` / `.js` 中的除法 / 正则误判。

### 6. v0.1.3 草稿测试规范化、`C5_DEADLOCK` 熔断与 `slice_closeout` 收口（`V013-*`）

承接并深化 [2026-11-29-greenfield-draft-test-freeze-and-firewall-breaker.md](./2026-11-29-greenfield-draft-test-freeze-and-firewall-breaker.md) 的分层冻结与熔断设计：

- **草稿测试规范化与闭包铁律（`V013-DRAFT-CANON-01`、`V013-DRAFT-CLOSURE-02`、`V013-FILTER-CLOSURE-03`）**：
  - [firewall-post-exec.ts](../../../packages/dsh-host/src/bridges/firewall-post-exec.ts) 与 [tools.ts](../../../packages/dsh-host/src/tools.ts) 经 `toCanonicalBaseRelPath()` 以 `realpathSync.native` 规范化 `lockedTestPaths` 并拒收 `*` / `?` 通配符。
  - 草稿测试仅允许归属活跃 Unit 在首绿前修改，其非草稿闭包（如测试配置）全程锁定；`filterClosureForProd()` 保留多语言测试基建配置与 `node_modules` / setup 文件，且绝不缩减已首绿 Oracle 的锁定闭包。
- **`C5_DEADLOCK` FSM 合法转换与后置回滚计数（`V013-C5-PAUSE-FSM-04`、`V013-C5-RESET-POSTEXEC-05`）**：
  - [firewall-post-exec.ts](../../../packages/dsh-host/src/bridges/firewall-post-exec.ts) 的 `pauseRunWithReason()` 保护既有 `PAUSED` 原因不被覆写，并发出合规 FSM 事件（`pause_scoping` / `breaker_or_redline` / `pause_or_stop`）。
  - 下游拒绝不重置 `consecutiveBlocks`，`wrapToolExecution()` 中的后置 `bash` 越权回滚亦计入 `6` 次熔断阈值。
- **`slice_closeout` 作用域与背书防线（`V013-SLICE-EMPTY-REQ-ORACLE-06/07/08`）**：
  - [workflow-assess-gate.ts](../../../packages/dsh-host/src/bridges/workflow-assess-gate.ts) 在部分 `slice_closeout` 保留空 `reqIds` 必检 Oracle（如 `nongoal_guard`）。
  - 配合 [workflow-templates.ts](../../../packages/dsh-host/src/bridges/workflow-templates.ts)，补救单元（`remediationUnitIds`）限定在活跃 Slice 需求内；过早 `READY_FOR_100PCT_CLOSEOUT` 归一为 `REFINE_NEXT_SLICE` 且不授终局背书。
- **同批宿主边界补齐与体量回收**：
  - 强制 `preflight-synthesizer` 只读、放行无头 `T3` 显式默认 `CLAR-*` 澄清、在 [capabilities.ts](../../../packages/dsh-host/src/capabilities.ts) 探测 `mcp__hapi__ask_user_question`、识别相对路径 `berrycode/repos` R1 越权。
  - 在 [classifier.ts](../../../packages/core/src/classifier.ts)、[coverage-graph.ts](../../../packages/core/src/coverage-graph.ts) 与 [fsm.ts](../../../packages/core/src/fsm.ts) 精简核心逻辑。
  - 同步优化 [model-router.ts](../../../packages/core/src/model-router.ts) 与 [types.ts](../../../packages/core/src/types.ts)，回收核心体量余量。

## Alternatives considered

- **继续在 `diff-guard` 中叠加负向先行正则修补边界**：在长行、嵌套模板与未闭合正则类上仍存在指数或二次方回溯与语境盲区，故改用有状态单遍 O(N) 词法扫描器。
- **对 CLI 关闭 `data_version` 哨兵检查或继续多连接各自读取**：关闭哨兵会削弱磁盘篡改检测，多连接会在宿主并发写 WAL 时读到跨快照撕裂状态，故统一以单条 `readOnly: true` + `BEGIN;` 钉住原子 WAL 快照。
- **在 `lock_plan` 对草稿测试放宽整条依赖闭包或允许通配符 `lockedTestPaths`**：会允许篡改测试运行器配置或用 `**` 反向放宽写域，违背 `R4_LOCKED_TEST` 铁律，故坚持规范化单文件路径并全程锁定配置闭包。
- **引入外部 AST / 词法解析器或第三方 CLI 脱敏库**：违背零新增运行时依赖与 `≤ 7,500 LOC` 微内核硬约束，故全部以纯 TypeScript 与 Node 内置模块零依赖实现。

## Consequences

- **安全面与并发稳定性显著提升**：Waves 64–70 闭环了引擎层、CLI 只读 WAL 层与 `v0.1.3` 宿主层的全部已发现 P0 / P1 安全绕过、ReDoS 与并发误报，且核心五包仍守住 `≤ 7,500 LOC` 预算红线与零新增运行时依赖。
- **实测证据单点归属**：基线 `9b20d7f` 的精确 LOC、全量套件 / 消融 / 示例 / 自检 / 类型检查实测计数与 `v0.1.3` 线上发版记录单点归档于 [2026-11-29-v013-hardening-verification-snapshot.md](../../research/2026-11-29-v013-hardening-verification-snapshot.md)，本笔记不重复抄录易变计数。
- **后续回归盯防套件**：修改测试执行器、WAL 哨兵、工作区回滚、Diff-Guard 或 `v0.1.3` 锁定逻辑时，须同步维护以下对抗回归套件：
  - [curia27-export-and-migration-rollback.test.ts](../../../evals/curia27-export-and-migration-rollback.test.ts)
  - [judge-oracle-edge-cases.test.ts](../../../evals/judge-oracle-edge-cases.test.ts)
  - [sqlite-sentinel-and-forensics-adversarial.test.ts](../../../evals/sqlite-sentinel-and-forensics-adversarial.test.ts)
  - [t3-headless-clarification-and-wal-concurrency.test.ts](../../../evals/t3-headless-clarification-and-wal-concurrency.test.ts)
  - [diff-guard-and-analyzers-adversarial.test.ts](../../../evals/diff-guard-and-analyzers-adversarial.test.ts)
  - [wal-readonly-and-symlink-escape-matrix.test.ts](../../../evals/wal-readonly-and-symlink-escape-matrix.test.ts)
  - [v013-greenfield-draft-lock-and-c5-breaker.test.ts](../../../evals/v013-greenfield-draft-lock-and-c5-breaker.test.ts)

## Related

- [2026-11-29-v013-hardening-verification-snapshot.md](../../research/2026-11-29-v013-hardening-verification-snapshot.md)
- [2026-11-29-greenfield-draft-test-freeze-and-firewall-breaker.md](./2026-11-29-greenfield-draft-test-freeze-and-firewall-breaker.md)
- [2026-11-29-dsh-022rc5-alignment-and-hardening-sprint.md](./2026-11-29-dsh-022rc5-alignment-and-hardening-sprint.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
