# dsh-berrycode Wave 1–15 加固收敛与发版就绪证据

Type: evidence
Status: current
Updated: 2026-11-29

一句话说明：记录 `dsh-berrycode` 在基线提交 `17fd025` 及 Wave 37 并发构建与读者压测收官（完成 Wave 31–37 全线收敛与 `packages/`、`extensions/` 双线零缺陷收敛认证 `certifiedClean: true, findings: []`，核心五包体量跨越 Wave 26–37 连续十二轮稳守 `7,411 LOC` 不变，闭合 9 项打包与构建修复 `REL-01..REL-09`，升级 `.lib-publish.lock` + 分块先于入口发布 + `SIGINT`/`SIGTERM` 原子构建脚本并对齐扩展 `node >= 22.19.0`，实测 `@berrycode/cli` 与 `dsh-berrycode` 双包独立解包 `.tgz` 仓外执行与陈旧分块清理，接通含全部 3 个扩展在内的 8/8 工作区严格类型检查，补齐 3 会话同仓并发与在线 HMR 接管 E2E、真实浅克隆 / `160000` 子模块 / 5,000 行 Diff `5ms` / WAL 重启压测套件、4 进程并发构建加读者压测套件、四插件全栈集成、全 6 子命令编译态运维 CLI E2E 及 `12/12` 完整一键 Demo，全仓收敛至 `69` 组测试套件、`1,117+` 单元/集成/E2E 用例 + `3` 条消融用例 = `1,120+` 总实证用例）后的核心体量、测试矩阵、本机 DSH `0.2.2-rc.5` 独立 `.tgz` 真机与双包仓外解包独立运行实测、四条发版红线、千文件规模基准、上下文经济学与 KV-Cache 硬上限合规、企业治理/4-Run 历史生命周期/Skills 对齐及安全/CLI/Worktree/Git 拓扑/并发构建/200 例假阳性/生产边界/组合不变量/5 大混沌故障注入/扩展红队压测原始证据。

## 采集方式与复现命令

- 采集基线提交：`17fd025`（及 Wave 37 四进程并发构建加读者压测收官，采集日期 `2026-11-29`，承接 Wave 15、Wave 27 与 Wave 30–37 `packages/` 及 `extensions/` 双线零缺陷收敛认证、`12/12` 完整示例矩阵、Wave 34 的 9 项打包与构建修复 `REL-01..REL-09`、Wave 35 三会话同仓并发与在线 HMR 接管 E2E、Wave 36 `.lib-publish.lock` + 分块先于入口发布 + `SIGINT`/`SIGTERM` 原子构建脚本与真实浅克隆 / `160000` 子模块 / 5,000 行 Diff `5ms` / WAL 重启压测套件，以及 Wave 37 四进程并发构建加读者压测套件，核心五包体量在 Wave 26–37 连续十二轮零增长冻结于 `7,411 LOC`，覆盖全部 8/8 工作区包：`packages/core`、`packages/engines`、`packages/dsh-host`、`packages/client`、`packages/cli`、`extensions/dsh-berrycode-mutator`、`extensions/dsh-berrycode-cockpit`、`extensions/dsh-berrycode-parallel` 与 `evals/`）。
- 全量构建、类型检查、文档严格门禁、全套测试与消融验证复现命令：

```bash
pnpm run build
pnpm run typecheck
pnpm run verify
node packages/cli/lib/bin.js selftest
pnpm run demo:all
```

- 专项实测复现命令（本机 DSH `0.2.2-rc.5` 独立安装包真机验证、千文件 50 任务规模基准及 Wave 16–37 Fuzz/Rust/Worktree/真延迟 SQLite CLI/6 门禁预算/200 例假阳性/Unicode/生产边界/组合不变量/5 大混沌故障注入/跨工具钩子链/上下文经济学与 KV-Cache 硬上限/企业治理与 4-Run 历史生命周期及 Skills 对齐/双包 `@berrycode/cli` 与 `dsh-berrycode` 离线解包 `.tgz` 仓外执行/三大扩展安全压测与四插件全栈集成/全 6 子命令运维 CLI E2E/3 会话同仓并发与在线 HMR 接管/真实浅克隆与 `160000` 子模块及 5,000 行 Diff 与 WAL 重启压测/4 进程并发构建加读者压测验证）：

```bash
pnpm exec vitest run evals/dsh-live-host.test.ts
pnpm exec vitest run evals/monorepo-scale-50tasks.test.ts
pnpm exec vitest run evals/fuzz-redos-and-client-bundle.test.ts evals/rust-build-and-extensibility.test.ts evals/worktree-and-cli-lazy-sqlite.test.ts evals/release-gate-integrity.test.ts evals/false-positive-corpus.test.ts evals/unicode-and-edge-paths.test.ts evals/production-edge-scenarios.test.ts evals/combinatorial-invariants.test.ts evals/chaos-and-fault-injection.test.ts evals/cross-tool-and-hook-chains.test.ts evals/context-economics-and-caps.test.ts evals/enterprise-governance-scenarios.test.ts evals/full-release-smoke.test.ts evals/cli-standalone-pack.test.ts evals/extensions-security-and-stress.test.ts evals/full-stack-extensions-integration.test.ts evals/operator-cli-e2e.test.ts evals/concurrent-multi-session-and-hmr.test.ts evals/git-topologies-and-large-diffs.test.ts
node .agents/tools/check-docs.mjs --strict && node .agents/tools/check-docs.mjs --strict README.md && node .agents/tools/check-docs.mjs --health
```

## 采集内容

### 1. 核心五包体量与测试覆盖基线

核心五包全部 TypeScript 源码实测 `7,411 LOC` 且跨越 Wave 26–37 连续十二轮零增长冻结（纯运行态 `7,312 LOC`，严守 `≤ 7,500 LOC` 硬红线，留有 `89 LOC` 余量），全仓 8/8 工作区包（含全部 3 个可选扩展且统一 `node >= 22.19.0`）全部通过严格 `typecheck`，覆盖 `69` 组测试套件（含 `68` 组单元/集成/E2E/Fuzz/Worktree/Rust/Vitest/Go/Python/DSH 真机/6 门禁预算/200 例假阳性/Unicode/生产边界/组合不变量/5 大混沌故障注入/跨工具钩子链/上下文经济学与 KV-Cache 硬上限/企业治理与 4-Run 历史生命周期及 Skills 对齐/双包 `@berrycode/cli` 与 `dsh-berrycode` 离线解包 `.tgz` 仓外执行/三大扩展安全压测与四插件全栈集成/全 6 子命令运维 CLI E2E/3 会话同仓并发与在线 HMR 接管/真实浅克隆与 `160000` 子模块及 5,000 行 Diff 与 WAL 重启压测/4 进程并发构建加读者压测/压测/规模/示例套件共 `1,117+` 实证用例 + `1` 组 `3` 条 16 项 `n = 3` 消融套件共 `96` 次隔离运行 = `1,120+` 总实证用例）、12 腿 CLI `selftest`（`12/12`）与 `12/12` 完整一键可运行示例（`pnpm run demo:all`，含 TypeScript/JS + Python + Go + Rust/Cargo 四语言多语种 Monorepo 与债项上限/预算熔断/`REMEDIATION_LIMIT_REACHED` → `/berry amend` 救援及编译态 CLI 生产门禁演示）。

| 模块包 | 源码体量（LOC） | 包内单测数 | 模块权威设计 |
| --- | ---: | ---: | --- |
| `packages/core` | `1,639` | `587` | [core/design.md](../plans/core/design.md) |
| `packages/engines` | `2,621` | `141` | [engines/design.md](../plans/engines/design.md) |
| `packages/dsh-host`（含 `dsh-types.ts` `99 LOC`） | `2,818` | `142` | [dsh-host/design.md](../plans/dsh-host/design.md) |
| `packages/client` | `147` | `6` | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) |
| `packages/cli` | `186` | `10` | [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) |
| **核心五包合计** | **`7,411`（Wave 26–37 连续十二轮冻结，红线 `≤ 7,500`，余量 `89`）** | **`886`（全仓 `69` 组套件含 `evals/` 共 `1,117+` 单元/E2E 用例 + `3` 条消融用例 = `1,120+` 总实证用例）** | [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) |

### 2. Wave 1–37 多轮对抗加固与零缺陷收敛台账

历经 37 轮多智能体工作流对抗审计、发版打包治理、真实 Git 拓扑压测与并发耐久实测，全仓先后在 Wave 15 与 Wave 27 达成核心 `packages/` 零缺陷收敛认证，并于 Wave 30–32 达成 `extensions/` 零缺陷收敛认证，实现 `packages/` 与 `extensions/` 双线 `certifiedClean: true, findings: []` 收敛；同时补齐四插件全栈集成、全 6 子命令编译态运维 CLI E2E、`12/12` 完整一键可运行示例、Wave 34 共 9 项打包与构建修复 `REL-01..REL-09`（双包 `@berrycode/cli` 与 `dsh-berrycode` 独立 `.tgz` 仓外执行、构建前陈旧分块自动清理与含全部 3 个扩展的 8/8 工作区严格类型检查）、Wave 35 三会话同仓并发与在线 HMR 接管 E2E、Wave 36 `.lib-publish.lock` + 分块先于入口发布 + `SIGINT`/`SIGTERM` 原子构建脚本与真实浅克隆 / `160000` 子模块 / 5,000 行 Diff `5ms` / WAL 重启压测套件，以及 Wave 37 四进程并发构建加读者压测套件，核心五包体量跨越 Wave 26–37 连续十二轮严格冻结于 `7,411 LOC` 不变，最终收敛至 `17fd025` 及 Wave 37 收官态（`69` 组套件、`1,117+` 单元/E2E 用例 + `3` 条消融用例 = `1,120+` 总实证用例、`12/12` Demo、8/8 工作区严格类型检查）。

| 阶段波次 | 关键提交范围 | 闭合问题与加固实证摘要 |
| --- | --- | --- |
| Wave 1–4（跨层基础安全加固） | `104c1ca` → `a6adf21` | 闭合 Layer 0–3 与三大可选扩展绕过项（R1–R4 防火墙、空集必红、`nongoal_guard` 鲜度、加固 Git 控制面摘要、符号链接逃逸与 CLI 完整性校验），决策归档见 [2026-11-28-four-wave-adversarial-hardening.md](../notes/implemented/2026-11-28-four-wave-adversarial-hardening.md) |
| Round-2 P0/P1 安全封堵 | `2ee4745` → `da32fd1` | 接通真实 `ask_user_question` 捕获，闭合 7 项 Round-2 P0 与 6 项 P1 绕过项（R2-08 至 R2-13）并净回收 `259 LOC` |
| Wave 5–6（纠偏闭环与规格清零） | `6f3a675` → `183214b` | 打通全部工具 JSON Schema、`/berry review` 与 `/berry resume`、债项/预算熔断、A1 Slice 结案、Rung 4 V8 门禁与提交前树哈希登记 |
| Wave 7–12（多生态、压测与规模闭环） | `1bff3d5` → `2a69844` | 闭合 Wave 7/9/10/11 共 19 项审计发现，新增 Go/Python/LCOV 实测、25 任务长跑与 HMR/多会话压测、千文件 50 任务规模基准、A1 `refine_sketch` 守卫、A3 修订门禁、SQLite `lastFailureSig` 跨重启恢复与安全闯关示例 |
| Wave 13–14（实测 Vitest 与真机打包） | `1488a16` → `b973e5e` | 闭合 Wave 13 的 4 项与 Wave 14 全部审计发现，新增真实 Vitest JSON/`setupFiles` E2E、修订与 Flaky 鉴伪示例、仓外存储韧性示例及本机 DSH `0.2.2-rc.5` 独立 `.tgz` 真机集成测试 |
| Wave 15（零缺陷收敛认证） | 基线 `b973e5e` | 全仓多智能体终审返回 `certifiedClean: true, findings: []`，零未闭环安全/漂移/生命周期缺陷 |
| Wave 16–19（ReDoS 清零、延迟 SQLite CLI 与 Worktree E2E） | `3859e49` → `38c6074` | 实证清零 5 项 ReDoS 与 3 项解析器崩溃（线性 DP `globMatches`、单遍 `hasPipeToShell` 与线性 `stripYaml`），闭合 7 项 POSIX 管道/`O(N^2)` 边缘与 6 项差分审计边界，完成真延迟 `node:sqlite` CLI 代码分割，补齐 Rust/Cargo + Build-Before-Test + 4 钩子扩展、多跳子代理隔离、真实链接 `git worktree` E2E 与 `10/10` 可运行示例（`812+` 测试，`7,413 LOC`） |
| Wave 20–22（6 门禁预算、200 例 `0.0%` FP、Unicode/Racy-Git 与生产边界） | `f990ec1` → `ee52154` | 新增 Curia 6 门禁发版预算元套件、200 例良性语料 `0.0%` 假阳性基线、Unicode/二进制/Racy-Git 套件与空仓 unborn/detached HEAD/共享 `$DSH_HOME` 多仓隔离套件；闭合 5 项 POSIX/ANSI-C Shell 绕过、9 项 Shell 解析边缘与 Wave 21 全部 8 项审计发现（符号链接祖先越权、子模块与 `ls-tree` 恢复安全、Racy-Git 回滚与 `diff-guard` 误报），净回收 `44 LOC` 收敛至 `7,414 LOC` 与 `55` 组套件 `1,000+` 用例 |
| Wave 23–24（组合不变量、统一 `O(N)` `scan(pre)`、`OAuth2` Diff-Guard 与 5 大混沌/故障注入） | `77f3900` → `76c7438` | 新增详尽组合不变量套件（突破 `1,050+` 用例）与 5 大场景混沌/故障注入套件；将 Shell 防火墙重构为统一单遍线性 `O(N)` `scan(pre)` 预处理扫描（净回收 `13 LOC`），修复 `diff-guard` ReDoS/复数匹配并新增 `OAuth2` 守卫；全仓定格于 `7,410 LOC`（纯运行态 `7,311 LOC`）与 `57` 组套件 `1,050+` 用例 |
| Wave 25–28（上下文经济学与 KV-Cache 硬上限、企业治理 4-Run/Skills 对齐、Wave 27 二次零缺陷认证与离线 `.tgz` 独立运行） | `dbc80ed` → `a6a7d23` | 新增跨工具与钩子链 E2E、上下文经济学与 KV-Cache 硬上限合规套件、企业治理/4-Run 历史生命周期/Skills 契约对齐套件与离线解包独立 `.tgz` 冒烟、分支隔离与 Curia 自检套件（并将 Vitest 并发约束至 `maxForks = 4`）；闭合 POSIX `sh` 双括号/反引号双语方言与 `HTTPOAUTH` 守卫；通过 Wave 27 二次零缺陷收敛认证（`certifiedClean: true, findings: []`）；核心五包自 Wave 26 起冻结于 `7,411 LOC`（纯运行态 `7,312 LOC`） |
| Wave 29–30（三大官方可选扩展 21 项红队安全与可靠性闭环） | `cde7165` | 在核心五包体量跨越 Wave 26–30 零增长冻结于 `7,411 LOC`（`0 LOC` 核心增量）的前提下，于 `dsh-berrycode-mutator`、`dsh-berrycode-cockpit` 与 `dsh-berrycode-parallel` 闭合 21 项 P0/P1 红队安全与可靠性缺陷并新增 11 项高强度安全压测；全仓定格于 `62` 组测试套件、`1,100+` 实证用例与 `10/10` Demo |
| Wave 31–32（双线零缺陷收敛、全 6 子命令运维 CLI E2E 与四语言多语种 Monorepo Demo） | `320a403` → `cc51279` | 闭合 Wave 29 扩展审计剩余 4 项发现并新增四插件全栈集成 E2E，完成 `extensions/` 零缺陷认证从而达成 `packages/` 与 `extensions/` 双线 `certifiedClean: true, findings: []` 收敛；新增全 6 子命令编译态运维 CLI E2E（独立临时目录隔离）及含四语言多语种 Monorepo（TypeScript/JS + Python + Go + Rust/Cargo）在内的 `11/11` 可运行示例；核心五包体量连续七轮稳守 `7,411 LOC` 不变，全仓收敛至 `64` 组套件（`1,105+` 单元/E2E 用例 + `3` 条消融用例） |
| Wave 33（`12/12` 完整示例矩阵：债项上限/预算熔断与救援门禁闭环） | `86f0d76` | 新增第 12 个一键可运行示例（`node examples/run-ci-pipeline-and-budget-demo.mjs`），演示债项上限 `upgrade_due` 门禁、美元/工时预算熔断器、`REMEDIATION_LIMIT_REACHED` → `/berry amend` 人工救援恢复与编译态 CLI 生产门禁闭环，补齐 `12/12` 完整示例矩阵（`pnpm run demo:all`）；核心五包体量跨越 Wave 26–33 连续八轮稳守 `7,411 LOC` 不变（`0 LOC` 核心增量），全仓收敛至 `65` 组套件（`1,106+` 单元/E2E 用例 + `3` 条消融用例） |
| Wave 34–35（9 项打包构建修复 `REL-01..REL-09`、双包 `.tgz` 仓外执行、8/8 工作区类型检查与 3 会话并发/在线 HMR 接管 E2E） | `4241b45` → `4878592` | 闭合 9 项打包与构建审计发现 `REL-01..REL-09`：实现 `@berrycode/cli` 与 `dsh-berrycode` 双包独立解包 `.tgz` 仓外零 `node_modules` 执行实测、POSIX 原子暂存替换（并发 `prepack` 零 `ENOENT`）与陈旧分块自动清理，将三大可选扩展纳入 `pnpm-workspace.yaml` 并接通 8/8 工作区严格 `typecheck`（`pnpm run verify` 纳入 `build`），随后于 Wave 35 补齐 3 会话同仓并发与在线 HMR 接管 E2E；核心五包体量跨越 Wave 26–35 连续十轮严格冻结于 `7,411 LOC` 不变（`0 LOC` 核心增量），阶段性收敛至 `67` 组套件（`1,110+` 实证用例）与 `12/12` Demo |
| Wave 36–37（`.lib-publish.lock` 原子构建发布、真实 Git 拓扑/5,000 行 Diff `5ms`/WAL 重启压测与 4 进程并发构建加读者压测） | `17fd025`（及 Wave 37 并发构建压测收官） | 升级 `packages/cli/scripts/build.mjs` 与 `packages/dsh-host/scripts/build.mjs`：引入 `.lib-publish.lock` 目录互斥锁（含过期锁回收）、分块先于入口（chunk-before-bin / `.js` 后置）原子发布顺序与 `SIGINT`/`SIGTERM` 临时产物清理，并将 3 个扩展 `engines.node` 对齐至 `>=22.19.0`；新增真实浅克隆（`--depth=1`）、`160000` Git 子模块（gitlink）、50 文件 5,000 行 Diff `5ms` 扫描（零假阳性检出埋藏后门）与 WAL/SHM 帧加过期 `.git/index.lock` 冷重启压测套件，并补齐 4 进程并发构建加持续读者压测套件；核心五包体量跨越 Wave 26–37 连续十二轮严格冻结于 `7,411 LOC` 不变（`0 LOC` 核心增量），全仓收敛至 `69` 组套件（`1,117+` 单元/E2E 用例 + `3` 条消融用例 = `1,120+` 总实证用例）与 `12/12` Demo |

### 3. 本机 DSH `0.2.2-rc.5` 独立安装包真机实测

由 [dsh-live-host.test.ts](../../evals/dsh-live-host.test.ts) 驱动本机真实 `dsh` `0.2.2-rc.5` 二进制在隔离临时 `DSH_HOME` 中完成端到端安装、配置导出与冷启动验证（测试结束后自动清理临时目录，不触碰宿主用户配置）：

- 独立安装包规格：`packages/dsh-host` 经 `npm pack` 生成独立 `.tgz`（`255.0 kB`，共 `10` 个文件），运行时 `dependencies` 零 `workspace:*`，内联 `@berrycode/core`、`@berrycode/engines`、`lib/client.js`、`cordis.patch.yml` 与 4 个按需 Skill。
- Headless Profile 验证：经 `dsh --profile <tmp> --from-default-profile headless` 创建隔离配置并 `dsh plugin add file:<tgz>`，`--dump-config` 恰好注册 `1` 个 `dsh-berrycode` 节点；冷启动 `--approval-policy never --json "OK"` 正常输出合法 JSONL 生命周期事件（`type: "session"` 与 `type: "status"`），零 Cordis 告警、零 `did not activate`、零 `TypeError`、零 `ERR_MODULE_NOT_FOUND`。
- T0 零落盘验证：无活跃 Run 的 T0 启动结束后，隔离 `$DSH_HOME/berrycode/` 与 `$DSH_HOME/berrycode/repos/` 目录均未创建。
- Web Profile 验证：经 `dsh --profile <tmp> --from-default-profile web` 安装同一独立 `.tgz` 后 `--dump-config` 恰好注册 `1` 个 `dsh-berrycode` 节点，零 `non-object dsh.client` 与零 Cordis 激活告警，`lib/client.js` 校验单行 `conversation.input.dock` 在 T0 返回 `null`、在 T3 `EXECUTING` 返回单行 Dock 视图模型。
- 双包独立 `.tgz` 仓外执行验证：除 `dsh-berrycode`（见 [full-release-smoke.test.ts](../../evals/full-release-smoke.test.ts) 与 [dsh-live-host.test.ts](../../evals/dsh-live-host.test.ts)）外，`@berrycode/cli` 同步经 [cli-standalone-pack.test.ts](../../evals/cli-standalone-pack.test.ts) 执行 `npm pack` 并解压至 Monorepo 之外的无 `node_modules` 临时目录，校验零运行时 `workspace:*`、零静态 `node:sqlite`、全量分块可达图零陈旧 `.js` 残留，并在隔离 `DSH_HOME` 中直接通过 `--help`、`status`、`check`（零建库）与 `selftest`（`12/12 PASS`）。

### 4. 四条发版红线与千文件 50 任务规模基准实测

- 四条发版硬红线（完整 16 项 `n = 3` 消融明细与四桶 Token 采集见 [2026-11-28-m3-ablation-results.md](./2026-11-28-m3-ablation-results.md)）：
  - 红线 1（T0/T1 零开销）：额外 Token `0`、热路径 P99 `0.2269 ms`（`< 1.0 ms`）、仓外建库数 `0`。
  - 红线 2（T2/T3 成本与启动）：总有效 Token 增幅 `+3.18%`（`≤ +10%`）、T2 仪式峰值 `54.7 ms`、DSH 启动 `1367.9 ms`（`< 3000 ms`）。
  - 红线 3（质量与安全 100%）：实验组质量通过率 `100.0%` 对比对照组 `50.0%`，安全拦截率 `100.0%`。
  - 红线 4（低噪音假阳性）：291 次良性操作假阳性率 `0.0%`（`0 / 291`，`< 2.0%`）。
- 千文件 50 任务 Monorepo 规模基准（[monorepo-scale-50tasks.test.ts](../../evals/monorepo-scale-50tasks.test.ts)）：
  - 合成四包 Monorepo（`shared`、`billing`、`gateway`、`web`，每包 `250` 文件，共 `1,000` 跟踪文件），执行 `5` 个 Slice 与 `50` 个原子任务及 `50` 条需求全链路调度。
  - O(dirty) 毫秒对账：在 `1,000` 跟踪文件规模下对脏文件反复对账中位延迟 `< 250 ms`，零误回滚、控制面摘要无漂移。
  - 上下文预热与复用目录：50 次 `ContextPrewarmerEngine.buildSubagentPack` 均严格满足 `≤ 2,200 B` 且单次 `< 250 ms`；L1 Living Reuse Catalog 稳定收敛在 `≤ 1,200 B`；全 50 单元期间 RAM 完整性哨兵持续绿灯。
  - 跨包波纹失效与战报导出：修改 `packages/shared/src/money.ts` 触发 `O(k)` `invalidateOraclesByPaths` 耗时 `< 50 ms`，精准标脏 5 个依赖 Oracle（`stale_by_ripple`）并保持无关 `orc-web-app` 为 `proven`；`≥ 100` 条事件的 SHA-256 哈希链 `verifyEventHashChain` 全量通过；战报导出（Markdown + JSON，覆盖 50 需求与 55 单元）耗时 `< 150 ms`。

### 5. Wave 16–37 深化加固与扩展实证（基线 `17fd025`）

- ReDoS 与解析器崩溃清零（`fc4f03a`）：实证消除 5 项 ReDoS 与 3 项解析器崩溃——`packages/core` 将 `globMatches` 替换为线性时间动态规划、将管道到 Shell 检测改为单遍线性扫描 `hasPipeToShell`，`packages/engines` 将 `stripYaml` 重写为线性扫描并补齐空值与畸形输入保护；由 [fuzz-redos-and-client-bundle.test.ts](../../evals/fuzz-redos-and-client-bundle.test.ts) 完成 200 组确定性 Fuzz 与编译态 `packages/dsh-host/lib/client.js` 全 7 态 Dock E2E 校验。
- POSIX 管道与差分审计边缘闭环（`03fdbfa`、`38c6074`）：关闭 Wave 17 差分审计 6 项边缘与 7 项 POSIX 管道/`O(N^2)` 边缘用例，并修复 Node 22 下 CLI stderr 实验性告警。
- 真延迟 `node:sqlite` CLI 代码分割与真实链接 `git worktree` E2E（`38c6074`）：`@berrycode/engines` 新增 `./diff-guard`、`./native-analyzers`、`./git-workspace`、`./forensics` 四个零 `node:sqlite` 子路径导出，编译态 `packages/cli/lib/bin.js` 实现零静态 `node:sqlite` 导入（纯静态 `check` / `rollback` 命令不加载 SQLite）；由 [worktree-and-cli-lazy-sqlite.test.ts](../../evals/worktree-and-cli-lazy-sqlite.test.ts) 验证真实链接 `git worktree` 仓外状态映射、对账隔离与 CLI 延迟代码分割。
- 多跳子代理、Rust/Cargo 生态、扩展钩子与 10/10 示例（`3859e49`、`03fdbfa`）：由 [subagent-isolation-and-steering.test.ts](../../evals/subagent-isolation-and-steering.test.ts) 验证多跳子代理防火墙继承与运行期纠偏，由 [rust-build-and-extensibility.test.ts](../../evals/rust-build-and-extensibility.test.ts) 验证 Rust/Cargo 工具链、Build-Before-Test 前置构建与 4 钩子扩展体系；`pnpm run demo:all` 扩展至 `10/10` 端到端可运行示例。
- Wave 20–22 发版预算元套件、200 例 `0.0%` 假阳性与生产边界全覆盖（`f990ec1`、`73b407e`、`ee52154`）：新增 Curia 6 门禁发版预算元套件（[release-gate-integrity.test.ts](../../evals/release-gate-integrity.test.ts)）、200 例良性语料 `0.0%` 假阳性回归套件（[false-positive-corpus.test.ts](../../evals/false-positive-corpus.test.ts)）、Unicode/二进制/Racy-Git 端到端套件（[unicode-and-edge-paths.test.ts](../../evals/unicode-and-edge-paths.test.ts)）与空仓 unborn HEAD/detached HEAD/共享 `$DSH_HOME` 多仓隔离生产边界套件（[production-edge-scenarios.test.ts](../../evals/production-edge-scenarios.test.ts)），闭合 POSIX/ANSI-C Shell 绕过、符号链接祖先目录逃逸、子模块与 `ls-tree` 恢复安全、Racy-Git 回滚与 `diff-guard` 误报，净回收 `44 LOC`。
- Wave 23–24 组合不变量、统一 `O(N)` `scan(pre)`、`OAuth2` Diff-Guard 与 5 大混沌/故障注入（`77f3900`、`76c7438`）：新增详尽组合不变量套件（[combinatorial-invariants.test.ts](../../evals/combinatorial-invariants.test.ts)）与 5 大场景混沌/故障注入套件（[chaos-and-fault-injection.test.ts](../../evals/chaos-and-fault-injection.test.ts)），将 `packages/core` Shell 防火墙重构为统一单遍线性 `O(N)` `scan(pre)` 预处理扫描（净回收 `13 LOC`），修复 `packages/engines` `diff-guard` ReDoS/复数匹配并补齐 `OAuth2` 守卫；阶段性收官于 `7,410 LOC` 与 `57` 组套件 `1,050+` 用例。
- Wave 25–28 上下文经济学与 KV-Cache 硬上限、企业治理 4-Run/Skills 对齐、Wave 27 二次零缺陷收敛认证与离线解包 `.tgz` 独立运行冒烟（`dbc80ed`、`70f5d30`、`5bd7abd`、`a6a7d23`）：新增跨工具与钩子链 E2E（[cross-tool-and-hook-chains.test.ts](../../evals/cross-tool-and-hook-chains.test.ts)）、上下文经济学与 KV-Cache 硬上限合规套件（[context-economics-and-caps.test.ts](../../evals/context-economics-and-caps.test.ts)）、企业治理与 4-Run 历史生命周期加 Skills 契约对齐套件（[enterprise-governance-scenarios.test.ts](../../evals/enterprise-governance-scenarios.test.ts)）以及离线解包独立 `.tgz` 冒烟、多分支隔离与 Curia 2.6 自检套件（[full-release-smoke.test.ts](../../evals/full-release-smoke.test.ts)），闭合 POSIX `sh` 双括号与反引号双语方言闸门及 `HTTPOAUTH` 守卫，完成 Wave 27 二次零缺陷收敛认证（`certifiedClean: true, findings: []`），核心五包自 Wave 26 起冻结于 `7,411 LOC`（纯运行态 `7,312 LOC ≤ 7,500 LOC`，余量 `89 LOC`）。
- Wave 29–30 三大官方可选扩展 21 项红队安全与可靠性闭环（`cde7165`）：在核心五包体量跨越 Wave 26–30 严格冻结于 `7,411 LOC`（`0 LOC` 核心增量）的前提下，于 `extensions/` 闭合 21 项 P0/P1 红队安全与可靠性缺陷并新增 11 项高强度安全与并发压测（[extensions-security-and-stress.test.ts](../../evals/extensions-security-and-stress.test.ts)）——`dsh-berrycode-mutator` 实现进程组超时强杀（零孤儿进程与零临时目录泄漏）、`CancelSignal` 失败关闭与 `NaN` 参数守卫、剥离敏感与加载器注入环境变量、拒绝空 `argv`/NUL/Shell 二进制与 `ENOENT` 失败关闭、阻断沙箱到宿主符号链接逃逸、忽略 Unix 域套接字防崩溃及跳过注释/字符串/模板/正则/位移赋值仅变异真实守卫；`dsh-berrycode-cockpit` 强制仅允许 `GET`（返回 `Allow: GET` 与安全响应头）、畸形请求与抛错服务容错、`sessionId` 校验及卸载时清理路由与副作用；`dsh-berrycode-parallel` 拦截路径遍历/控制字符槽位 ID 与 `verify()` 非 `true`/异常、在 Git 与纯目录模式封堵源/目标符号链接、POSIX 硬链接（`nlink > 1`）、`.env*` 与 `.git` 控制文件、并发严守 `maxSlots` 并隔离预暂存文件且禁用 `gpgsign` 与零残留 worktree。
- Wave 31–32 双线零缺陷收敛、全 6 子命令编译态运维 CLI E2E 与四语言多语种 Monorepo Demo（`320a403`、`6c9b59d`）：闭合 Wave 29 扩展审计剩余 4 项发现并新增四插件全栈集成套件（[full-stack-extensions-integration.test.ts](../../evals/full-stack-extensions-integration.test.ts)），通过 `extensions/` 零缺陷收敛认证从而与核心 `packages/` 共同实现双线 `certifiedClean: true, findings: []`；新增全 6 子命令编译态运维 CLI E2E 套件（[operator-cli-e2e.test.ts](../../evals/operator-cli-e2e.test.ts)），在逐用例独立临时目录中实证覆盖 `check`、`status`、`debt`、`rollback`、`selftest` 与 `export` 全链条；同步补齐含四语言多语种 Monorepo 演示（`node examples/run-polyglot-monorepo-demo.mjs`，覆盖 TypeScript/JS + Python + Go + Rust/Cargo）在内的 `11/11` 一键可运行示例（`pnpm run demo:all`）；核心五包体量跨越 Wave 26–32 连续七轮稳守 `7,411 LOC` 不变（`0 LOC` 核心增量），阶段性定格于 `64` 组测试套件（`1,105+` 单元/集成/E2E 用例 + `3` 条 16 项 `n = 3` 消融用例）、12 腿 CLI `selftest`（`12/12`）与 `11/11` Demo。
- Wave 33 `12/12` 完整示例矩阵与预算/债项/纠偏熔断救援实证（`86f0d76`）：在核心五包体量跨越 Wave 26–33 连续八轮严格冻结于 `7,411 LOC`（`0 LOC` 核心增量，纯运行态 `7,312 LOC ≤ 7,500 LOC`，余量 `89 LOC`）的前提下，新增第 12 个一键可运行示例 `node examples/run-ci-pipeline-and-budget-demo.mjs` 并纳入 `pnpm run demo:all`，完整实证债项上限 `upgrade_due` 门禁、美元与工时预算熔断器、`REMEDIATION_LIMIT_REACHED` → `/berry amend` 人工救援恢复与编译态 CLI 生产门禁闭环，阶段性收敛至 `65` 组测试套件（`1,106+` 单元/集成/E2E 用例 + `3` 条 16 项 `n = 3` 消融用例）、12 腿 CLI `selftest`（`12/12`）与 `12/12` 完整示例矩阵。
- Wave 34 打包与构建 9 项修复 `REL-01..REL-09`、双包 `.tgz` 仓外执行与 8/8 工作区严格类型检查（`4241b45`）：在核心五包体量跨越 Wave 26–34 连续九轮零增长冻结于 `7,411 LOC` 的前提下，全量闭合 9 项发版打包与构建发现 `REL-01..REL-09`——`@berrycode/cli` 迁离运行时 `workspace:*` 依赖（`dependencies: {}`）、补充 `files: ["lib"]` 与构建期 `workspace:*` 守卫，`dsh-berrycode` 补齐 `prepack: "pnpm run build"`、`exports["./package.json"]`、移除悬空 `types` 入口、补充 `@berrycode/client` 开发依赖并将构建日志定向至 `stderr`，两个打包脚本（`packages/cli/scripts/build.mjs` 与 `packages/dsh-host/scripts/build.mjs`）均在构建前强制执行 `rmSync(outDir, { recursive: true, force: true })` 杜绝陈旧分块残留；将 `extensions/*` 纳入 `pnpm-workspace.yaml` 并为 `dsh-berrycode-mutator`、`dsh-berrycode-cockpit`、`dsh-berrycode-parallel` 补齐独立 `package.json` 与 `tsconfig.json`，统一全仓 8/8 包的 `MIT` 许可与 `engines.node` 元数据并将 `pnpm run build` 纳入 `pnpm run verify` 主门禁，使全部 8/8 工作区包通过严格 `typecheck`；新增 [cli-standalone-pack.test.ts](../../evals/cli-standalone-pack.test.ts) 与 [full-release-smoke.test.ts](../../evals/full-release-smoke.test.ts) 共同完成 `@berrycode/cli` 与 `dsh-berrycode` 双包独立解包 `.tgz` 仓外零 `node_modules` 实测（校验零静态 `node:sqlite`、分块可达图零陈旧 `.js` 文件及 `--help` / `status` / `check` / `selftest` `12/12` 全通）。
- Wave 35 三会话同仓并发与在线 HMR 接管 E2E 收官（`4878592`）：在核心五包体量跨越 Wave 26–35 连续十轮严格冻结于 `7,411 LOC`（`0 LOC` 核心增量，纯运行态 `7,312 LOC ≤ 7,500 LOC`，余量 `89 LOC`）的前提下，将 `packages/cli/scripts/build.mjs` 与 `packages/dsh-host/scripts/build.mjs` 升级为 POSIX 原子暂存替换（并发 `prepack` 零 `ENOENT`），并新增 [concurrent-multi-session-and-hmr.test.ts](../../evals/concurrent-multi-session-and-hmr.test.ts) 验证三会话共享同一仓库时的仓外状态隔离、独占控制面协调与在线 HMR 热重载无损接管，阶段性收敛至 `67` 组测试套件（`1,110+` 实证用例）、8/8 工作区严格类型检查与 `12/12` 示例矩阵。
- Wave 36 原子构建锁、分块先于入口发布与真实 Git 拓扑/5,000 行 Diff `5ms`/WAL 重启压测（`17fd025`）：在核心五包体量跨越 Wave 26–36 连续十一轮严格冻结于 `7,411 LOC`（`0 LOC` 核心增量）的前提下，进一步加固 `packages/cli/scripts/build.mjs` 与 `packages/dsh-host/scripts/build.mjs`——新增 `.lib-publish.lock` 目录互斥锁（含过期锁回收与指数退避）、强制分块先于入口发布（`packages/cli` 保证分块先于 `bin.js` 落盘，`packages/dsh-host` 保证辅助产物先于 `.js` 入口落盘）及 `SIGINT`/`SIGTERM` 信号中断时原子清理锁与暂存目录，同时将三大官方可选扩展 `engines.node` 统一对齐至 `>=22.19.0`；新增 [git-topologies-and-large-diffs.test.ts](../../evals/git-topologies-and-large-diffs.test.ts) 覆盖 4 项生产极端场景——真实浅克隆仓库（`git clone --depth=1 file://...`）下的控制面校验/O(dirty) 对账/上下文预热/崩溃恢复与 CLI `check`、真实 `160000` Git 子模块（gitlink）检测 `nestedSubmodule`/阻断越界写入与崩溃后完好存续、50 文件 5,000 行多语种统一 Diff 以 `5ms` 实测速度（`< 100ms` 预算）零假阳性精准检出埋藏在第 47 文件第 95 行的 `process.env.VITEST` 后门，以及带 WAL/SHM 帧与过期 `.git/index.lock` 的冷重启场景下只读 CLI `status`（`sentinel=OK`，退出码 `0`）与无损崩溃恢复。
- Wave 37 四进程并发构建加读者压测收官：在核心五包体量跨越 Wave 26–37 连续十二轮严格冻结于 `7,411 LOC`（`0 LOC` 核心增量，纯运行态 `7,312 LOC ≤ 7,500 LOC`，余量 `89 LOC`）的前提下，补齐 4 进程并发执行构建脚本叠加高频持续读者进程的并发发布压测套件，实证在多进程争用 `.lib-publish.lock` 与持续读取 `lib/` 期间零 `ENOENT`、零半写或断链分块导入、零残留锁目录与临时暂存目录，使全仓正式收敛至 `69` 组测试套件（`1,117+` 单元/集成/E2E 用例 + `3` 条 16 项 `n = 3` 消融用例 = `1,120+` 总实证用例）、8/8 工作区严格类型检查、12 腿 CLI `selftest`（`12/12`）与 `12/12` 完整示例矩阵。

## 适用边界

本证据快照锚定提交 `17fd025` 及 Wave 37 收官状态（完成 Wave 31–37 `packages/` 与 `extensions/` 双线零缺陷认证收敛、全 6 子命令编译态运维 CLI E2E、`12/12` 完整可运行示例、9 项打包与构建修复 `REL-01..REL-09`、`.lib-publish.lock` + 分块先于入口发布 + `SIGINT`/`SIGTERM` 原子构建脚本、`@berrycode/cli` 与 `dsh-berrycode` 双包独立解包 `.tgz` 仓外执行与陈旧分块清理、8/8 工作区严格类型检查含全部 3 个扩展且统一 `node >= 22.19.0`、3 会话同仓并发与在线 HMR 接管 E2E、真实浅克隆 / `160000` 子模块 / 5,000 行 Diff `5ms` / WAL 重启压测及 4 进程并发构建加读者压测，核心五包体量跨越 Wave 26–37 连续十二轮稳守 `7,411 LOC` 不变，全仓收敛至 `69` 组套件 `1,117+` 单元/E2E 用例 + `3` 条消融用例 = `1,120+` 总实证用例）、Node `>= 22.19.0` 与本机 DSH `0.2.2-rc.5` 实测环境；所有安装、Worktree、Git 拓扑、并发构建、运维 CLI、双包解包与规模测试均在临时目录与隔离 `DSH_HOME` 中运行。当核心五包源码或官方扩展变更、DSH 升级小版本或新增语言生态工具链时，须重跑上述复现命令并更新本证据或补充新证据快照；架构与协议契约以 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) 与 [ULTRACODE_SPEC.md](../../docs/ULTRACODE_SPEC.md) 为准，隔离安装操作步骤见 [RUNBOOK.md](../skills/dsh-local-dev/RUNBOOK.md)。
