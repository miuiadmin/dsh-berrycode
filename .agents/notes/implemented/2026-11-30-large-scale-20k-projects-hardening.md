# Agent Note: Waves 73–80 超大规模 20k 项目工程化、多工作树符号链接统一与安全加固

Status: implemented

## Problem

在将微内核推向跨语种、多工作树、真实打包 `git gc` 与两万级文件规模工程验证（Waves 73–80）期间，暴露出四类规模瓶颈与安全边界缺口：

- **万级至两万级文件性能退化**：
  - 传统 `git ls-files -v` 扫描大索引易触及子进程输出瓶颈，全仓架构检查在数十万层对下线性扫描工作树开销陡增。
  - 在刚检出的两万文件 linked `git worktree` 中，racy-git 索引项与 `git status` 的 `--no-optional-locks` 叠加，阻止 Git 回写已刷新的 stat 缓存，导致每次状态查询重复哈希数千文件。
- **多工作树与符号链接工作区控制面盲区（`W79-01`、`W79-03`、`W79-04`）**：
  - 仅按 `realpathSync(ws)` 与原始 `ws` 做 SQL `IN` 过滤时，规范路径或第二条符号链接打开的库会漏收历史符号链接路径下的活跃 Run 与 `ledger_notes`。
  - 既导致内存哨兵对被恢复的旧 Run 产生哈希盲区（绕过 `CONTROL_PLANE_TAMPERED`），也使 `evaluateDebtLedger`、`/berry retire-debt` 与 `/berry export` 漏检逾期债务或误导其他工作树的较新 Run。
  - 若路径尚不存在或所在目录已删除但位于符号链接父目录下，直接回退原始字符串会导致规范化失配。
- **自定义守卫缓存复用漏洞（`W79-02`）**：
  - `GUARD_EVAL_CACHE` 仅按 `exec.token` 缓存且在预执行阶段只比对 `cached.args === exec.arguments` 引用相等。
  - 缺失或空 `token`、早退 / 拒绝未清旧项，以及调用间原地篡改 `exec.arguments`，均可造成过期 `ALLOW` 跨工具、跨路径或跨 Run 复用。
- **跨平台 Windows CRLF 与 UTF-8 BOM 解析边界**：
  - 首行 `\uFEFF` 未在词法扫描、YAML 清单解析与公开导出提取前统一剥离，引发首行正则含 `//` 被误判为注释、Python `except` 缩进偏移漏检 `EMPTY_CATCH`、顶层 `layers:` 整节丢失及首行导出静默丢弃。

## Decision

在严守核心五包 `≤ 7,500 LOC` 硬预算与零新增运行时外部依赖的前提下，按四条主线收口上述规模与安全问题：

### 1. 万级至两万级仓库确定性快路径与 Worktree Stat 缓存刷新

- **纯 Node 索引扫描与控制面快路径**：[git-workspace.ts](../../../packages/engines/src/git-workspace.ts) 通过 `scanIndexClean()` 直接解析 DIRC v2 / v3 索引头校验 `assume-unchanged` / `skip-worktree` 标志，仅在索引格式不支持（如 v4）或异常时回退 `git ls-files -v -z`。
- **打包 `HEAD` `git grep` 与增量合并**：[arch-fitness.ts](../../../packages/engines/src/arch-fitness.ts) 在存在 `.pack` 文件时优先通过 `git grep -l -z -a -F ... HEAD` 过滤命中文件，再与脏文件及未忽略清单合并，并完整覆盖多行导入与多行动态 `import()`。
- **Git 索引加速类型检查摘要**：[native-analyzers.ts](../../../packages/engines/src/native-analyzers.ts) 的 `tscRepoDigest()` 复用 `HEAD` 特殊项缓存与 `git status` 增量哈希，支持无根 `tsconfig.json` 的多包 JSONC 发现与并发检查。
- **允许 `git status` 非致命可选锁刷新 stat 缓存**：在 [git-workspace.ts](../../../packages/engines/src/git-workspace.ts)、[arch-fitness.ts](../../../packages/engines/src/arch-fitness.ts) 与 [native-analyzers.ts](../../../packages/engines/src/native-analyzers.ts) 的 `status --porcelain=v2 -z` 调用中移除 `--no-optional-locks`。
  - Git 的 `wt-status` 采用非致命可选锁：新检出 linked worktree 跨秒后自动刷新一次 stat 缓存，此后稳态查询不再写索引；若 `.git/index.lock` 已存在或 `.git` 只读，则静默跳过写索引且不触碰现有锁文件。

### 2. 最近存在祖先规范化与多工作树哨兵闭环（`W79-01`、`W79-03`、`W79-04`）

- **统一导出 `canonWs()`**：[sqlite-store.ts](../../../packages/engines/src/sqlite-store.ts) 导出 `canonWs()`，在 `realpathSync(ws)` 遇 `ENOENT` 时沿父目录向上回溯至最近存在的祖先执行 `realpathSync` 并拼接尾部路径。
- **工作区范围扩展与创建后自动纳管**：
  - `SqliteStateStore` 构造与 `addWorkspaceScope()` 通过 `#expandWs()` 纳入 `runs` 与 `ledger_notes` 中全部满足 `canonWs(row) === canonWs(ws)` 的既有 `workspace_root`。
  - `createRun()` 与 `upsertLedgerNote()` 经 `#trackWs()` 在路径新建或符号链接落地后自动把规范路径并入 `#workspaces`，避免新建 Run 落入哨兵盲区。
  - `getActiveRun()`、`searchLedgerNotes()` 与 `listLedgerNotes()` 统一走 `#expandWs()`，同时覆盖历史符号链接行、规范路径行与已删除工作区行。
- **命令面恢复与导出对齐**：[commands.ts](../../../packages/dsh-host/src/commands.ts) 在 `/berry resume` 接管后调用 `store.addWorkspaceScope(taken.workspaceRoot)`，并在 `readLatestRun()` 中复用 `canonWs()` 对 `(run_id, workspace_root)` 按时间倒序精确匹配同工作区最新 Run。

### 3. `GUARD_EVAL_CACHE` 强校验与写前防火墙加固（`W79-02`）

- **严格 Token 与条目清理**：[firewall-post-exec.ts](../../../packages/dsh-host/src/bridges/firewall-post-exec.ts) 仅在 `exec.token` 为 `symbol` 或非空 `string` 时允许缓存；`evaluateToolGuard()` 入口即删除同 `token` 旧条目，杜绝早退或拒绝残留过期 `ALLOW`。
- **五元组与序列化快照校验**：缓存项记录 `{ runId, tool, pathsKey, args, argsSnap, results }`（序列化抛错即跳过缓存），`evaluateToolPreExecute()` 仅在五元组与 `JSON.stringify` 快照全部匹配时复用结果，阻断原地参数篡改与跨上下文复用。
- **路径与内容边界同步收紧**：POSIX 路径拼接保留字面反斜杠段，向自定义守卫透传 `WriteIntent.content`；[git-workspace.ts](../../../packages/engines/src/git-workspace.ts) 与 [forensics.ts](../../../packages/engines/src/forensics.ts) 统一使用 `--literal-pathspecs` 并保护双 `160000` 子模块与嵌套 `.gitignore` 否定项。

### 4. Windows CRLF 与 UTF-8 BOM 确定性兼容

- **[diff-guard.ts](../../../packages/engines/src/diff-guard.ts)**：`stripDiffLines()` 在首行剥离前导 `\uFEFF`，并在行内将 `\uFEFF` 视为空白分隔符，消除首行正则 `//` 误判注释与 Python `except` 缩进偏移。
- **[arch-fitness.ts](../../../packages/engines/src/arch-fitness.ts)**：`parseArchManifest()` 在分行与 JSON 解析前统一去除前导 `\uFEFF`，避免顶层 `layers:` 缩进误算为 `1` 而整节丢弃。
- **[context-prewarmer.ts](../../../packages/engines/src/context-prewarmer.ts)**：`extractExportEntries()` 与 `resolveCuriaEndpoint()` 对齐，在分行前剥离前导 `\uFEFF`，保障首行 TS / Python / Go 导出完整入账。

## Alternatives considered

- **在 `git status` 中保留 `--no-optional-locks` 并引入独立后台索引刷新命令**：会增加额外子进程与显式锁竞争窗口，且在检出同一秒内单次刷新仍可能遗留 racy-git 项；直接依赖 Git 内置非致命可选锁零代码膨胀且跨秒即自动收敛。
- **在 `searchLedgerNotes` / `listLedgerNotes` 中仅于 SQL 返回空集时回退全表规范化**：当工作区同时存在历史符号链接行与新规范路径行时，空集回退会漏掉历史逾期债务并击穿不变量 I5，故采用 `#expandWs()` 统一展开所有规范等价 `workspace_root`。
- **彻底取消 `GUARD_EVAL_CACHE`**：会让同步与异步自定义守卫在 `tools.guard` 与 `tools/pre-execute` 间无条件双次执行，违背单次调用契约；保留缓存并绑定强 Token、入口清旧与快照校验兼顾安全与性能。

## Consequences

- **两万级文件双工作树与跨平台稳健收敛**：控制面校验、O(dirty) 对账、全仓架构适应度与增量 `tsc` 在真实 `git gc` 打包库及 linked worktree 上保持低延迟，且 Windows CRLF / UTF-8 BOM 文件与清单不再触发静默漏检。
- **不变量与预算守恒**：核心五包继续满足 `≤ 7,500 LOC` 硬红线与四层单向依赖门禁；实时测试、类型检查与全量端到端示例状态以现场执行 `pnpm run verify` 与 `pnpm run demo:all` 为准，本笔记不手抄易变计数。
- **配套回归盯防**：涉及工作区规范化、守卫缓存、BOM 解析或大规模 Git 快路径的改动须持续覆盖 [wave78-audit-and-demo31-33-regression.test.ts](../../../evals/wave78-audit-and-demo31-33-regression.test.ts) 与 [wave79-audit-and-demo34-36-regression.test.ts](../../../evals/wave79-audit-and-demo34-36-regression.test.ts)。

## Related

- [2026-11-29-engines-v013-security-and-wal-hardening.md](./2026-11-29-engines-v013-security-and-wal-hardening.md)
- [2026-11-29-dsh-022rc5-alignment-and-hardening-sprint.md](./2026-11-29-dsh-022rc5-alignment-and-hardening-sprint.md)
- [2026-11-28-architecture-v1-2-resilience-upgrade.md](./2026-11-28-architecture-v1-2-resilience-upgrade.md)
- [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md)
- [docs/ULTRACODE_SPEC.md](../../../docs/ULTRACODE_SPEC.md)
