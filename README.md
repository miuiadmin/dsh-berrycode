# dsh-berrycode

简体中文 | [English](./README.en.md)

给 **DeepSeek Harness（DSH）** 用的长程编程插件。

平时问答、解释代码、顺手改两三个文件时，它完全隐身，不注入任何额外提示词，也不增加工具开销；当你要做一个跨多文件的大功能、大型重构，或者让 Agent 自己稳稳跑完一整块项目时，用 `/berry` 或 `/ultracode` 唤醒它——它会先帮你理清需求和边界、把测试护住、按步骤实现并真跑验收，避免模型做到一半忘需求、改歪范围，或者为了“过测试”偷偷删断言。

## 它解决什么问题

用 AI 写长任务时，最常见的翻车基本就这三类：

- **做到一半忘需求、越改越偏**：开启 `/berry` 后，任务会被拆成清晰的需求和工作单元，每次只动当前单元允许改的文件，所有需求都有真实测试兜底，没全跑通不能草草结案。
- **为了过关“糊弄测试”**：已有测试一旦锁定就改不了；新增测试在首次跑通后同样锁定。同时自动拦截 `as any`、空 `catch`、跳过测试、泄露密钥等常见注水写法，也禁止用 0 条测试用例的空跑蒙混过关。
- **装完插件把日常聊天拖慢**：你不主动触发时，它不会往对话里塞提示词，也不会挂载额外工具或建数据库，平时该怎么聊还怎么聊。

## 四种使用方式

| 场景 | 怎么触发 | 它会做什么 |
| --- | --- | --- |
| 日常问答、读代码 | 正常对话 | 零提示词注入；只露出一个启动入口 `berry_plan`，不锁存任何工具 |
| 局部小修（1–3 个文件） | 正常对话 | 静默守护敏感文件与误删操作，零额外打扰 |
| 中大型功能与重构 | `/berry <目标>` | 先查需求边界，只问会影响交付的决定（最多 1 轮、2 项），再逐单元实现并跑测试 |
| 超大型全自动交付 | `/berry superctx <目标>` 或 `/superctx <目标>` | 先只读调研，通常不提问或只问一轮，必要时按答案追问（最多 3 轮、8 项），再分阶段推进并交叉验收 |

新澄清协议下，需求明确就不会弹卡；遇到关键未决项，Berry 会先等你拍板，不会把跳过或推荐项当成同意。如果没有提问卡，按对话中给出的格式单独回复一条消息，例如 `berry reply <token> Q1=A`：使用实际显示的标识与自己选定的选项 ID，不要夹带其他文字。详见[分层澄清与锁盘](./docs/ARCHITECTURE.md#54-分层澄清与锁盘)。

## 安装插件（DSH）

要求 **DeepSeek Harness `0.2.x`** 与 **Node.js `>= 22.19.0`**。直接从 GitHub Release 安装预构建包即可，无需 npm 账号，也不用本地编译：

```bash
# DeepSeek Harness Desktop 桌面客户端（推荐，带输入框上方单行进度条）
dsh plugin --profile desktop add https://github.com/miuiadmin/dsh-berrycode/releases/download/v2.1.49/dsh-berrycode-2.1.49.tgz

# Web 版（带输入框上方单行进度条）
dsh plugin --profile web add https://github.com/miuiadmin/dsh-berrycode/releases/download/v2.1.49/dsh-berrycode-2.1.49.tgz

# Headless 或 TUI 版
dsh plugin --profile headless add https://github.com/miuiadmin/dsh-berrycode/releases/download/v2.1.49/dsh-berrycode-2.1.49.tgz
```

> 使用 Desktop 桌面客户端时，先启动过一次客户端（自动初始化 `~/.dsh/profiles/desktop`），在终端执行上面的 `--profile desktop` 命令后，**完全退出并重启 DeepSeek Harness Desktop** 即可生效（Web 版重启 `dsh web`）。

重启后，即可在对话里直接使用以下命令：

- **开始任务**：`/berry <目标>`、`/berry ultracode <目标>`（无放大的 T3）、`/berry superctx <目标>`（别名 `/superctx`，带上下文放大）
- **顶层命令**：`/berry`（管理与 T2）、`/ultracode`（T3，无放大）、`/superctx`（T3，带上下文放大）
- **查看与复盘**：`/berry status`（看当前进度）、`/berry review`（看审查与待办）、`/berry export`（导出完整交付报告）
- **过程控制**：`/berry assess`（立即验收）、`/berry pause`（暂停）、`/berry resume`（断点继续）、`/berry amend`（中途改需求）
- **环境自检**：`/berry selftest`（几秒内跑完 17 项核心防护自检）

需要卸载时：

```bash
dsh plugin --profile desktop remove dsh-berrycode
dsh plugin --profile web remove dsh-berrycode
dsh plugin --profile headless remove dsh-berrycode
```

**隐私与本地运行**：插件 100% 在本机 DSH 进程内运行，不发任何遥测数据，不需要额外 API Key（直接复用 DSH 当前模型）。运行状态存放在仓库之外的 `$DSH_HOME/berrycode/` 目录中，不会往你的代码仓库里塞杂物。

Hapi / ACP 重开会话后仍报 `R1_CREDENTIAL`？先确认 Hapi 实际加载的 profile 和插件版本：[ACP 误拦截排障手册](./docs/hapi-acp-r1-credential.md)。

## 日常上手示例

比如你要给订单服务加上幂等重试和完整测试，直接在 DSH 对话框输入：

```text
/berry 给订单服务加上幂等重试、超时取消和完整的单元测试，不要改动现有对外导出签名
```

接下来会发生这些事：

1. 它会先整理出需求清单、待改文件范围和验收测试，再开始动代码。
2. 每完成一个模块就自动跑真实测试和反注水检查；如果写挂了，会先定位原因修复，而不是硬往下糊。
3. 中途你想加需求或改方案，发一句 `/berry amend <新要求>` 即可；临时要停下来，发 `/berry pause`，下次 `/berry resume` 从断点无缝接着干。
4. 全部通过并收口后，你可以用 `/berry export` 拿到一份带改动清单、测试结果和审计链的交付报告。

## 配置项

在 DSH profile 的插件配置里设置（全部可选，下表为默认值）：

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `bootstrapPlanTool` | `'auto'` | 无运行中 run 时是否露出 `berry_plan(start)`：`auto` 只在没有斜杠命令的宿主（ACP、Headless）露出，也可设 `always` / `never` |
| `minDiffCoverage` | `0.8` | 新建生产文件的最低覆盖率；`false` 关闭 |
| `coverageEnforcement` | `'strict'` | 覆盖率门禁级别：`strict` / `warn` / `off` |
| `requireRedReceipt` | `'passive'` | 先红后绿要求：`passive` 首次失败即记红；`always` / `t3-only` 强制先提交红再提交绿；`never` 关闭 |
| `runBuildBeforeTest` | `true` | 跑测试前先构建 |
| `autoFlakyProbe` | `true` | 改动面以外首次失败时自动做不稳定测试探测 |
| `runAnalyzers` | `true` | 对改动范围跑原生静态分析器（TS / Go / Rust / Python） |
| `baselineAttribution` | `false` | 可选：`lock_plan` 时在干净树上记下既有回归测试（`existing_regression`）的失败签名；`submit_unit` 时同签名、且与本单元改动路径不重叠的失败记入结果的 `baselineAttributed`，不算本单元失败（预言机仍为 `failed`，审计可见）。新 TDD 测试永不归因 |
| `allowRepoWideLeases` | `false` | 是否允许仓库级写域（`**`、`/*`、`*`）：`false` 时 `lock_plan` / `refine_sketch` 直接拒绝；`true` 只给非阻断的范围警告（v2.0.12） |
| `archFitnessMode` | `'warn'` | 架构检查：`warn` / `strict`（阻断）/ `off` |
| `nativeToolRestrict` | `true` | 只读审计子代理创建时裁剪工具 |
| `enablePreStepGate` | `true` | 模型每步执行前的停机与指令拦截 |
| `contextPressureHandoffPct` | `0.7` | 上下文占用达到该比例时落盘交接检查点 |
| `modelOverrides` | 无 | 按档位指定 `{ provider, model }`，用于跨模型审计 |

配置按 Run 世代钉死（v2.0.7 起）：策略键在 Run 启动时取快照，Run 进行中改配置不会影响它——新配置在没有活跃 Run 时立即生效，否则等当时活跃的 Run 全部结束后才生效；要换策略请开新 Run。

## 本地开发与命令行

如果你想从源码运行测试，或给仓库提 PR：

```bash
pnpm install
pnpm run build
pnpm test packages/core  # 改一个包时，只跑该目录的 fast 测试；把路径换成你改的包
pnpm test            # 默认 fast 层：日常开发内循环，覆盖全部正确性与安全不变量
pnpm run test:heavy  # 完整 heavy 层（CI 与发版走 heavy-a + heavy-b 两个分片；本地要整层时用这条）
pnpm run test:heavy-a  # heavy 的 CI 分片 a（与 b 互补，并集等于完整 heavy）
pnpm run test:heavy-b  # heavy 的 CI 分片 b
pnpm run test:all    # 全量：fast ∪ heavy，与分层前的完整套件逐项相等
pnpm run verify      # 完整验证门禁：docs + typecheck + build + test:all + ablation
node packages/cli/lib/bin.js selftest  # 需先 pnpm run build：packages/cli/lib 是构建产物，不在 git 跟踪范围内
```

测试分两层：`fast` 是默认内循环，`heavy` 是真实大规模集成；两层并集恒等于全量、不删任何测试。CI 是三个无条件并行 job——`fast`（额外执行消融套件）、`heavy-a`、`heavy-b`；后两者是 `heavy` 按实测单文件成本做 LPT（最长优先）静态分配的两条互补分片，并集仍等于完整 `heavy`，守卫会按成本重算并对照理论下界 `max(最大单文件, 总成本/2)` 校验平衡。层清单、分片规则与漂移守卫的唯一归属分别是 [evals/helpers/test-tiers.ts](./evals/helpers/test-tiers.ts) 与 [evals/test-tier-integrity.test.ts](./evals/test-tier-integrity.test.ts)，完整口径见[架构文档](./docs/ARCHITECTURE.md) §8.3。平衡原则：正确性与安全不变量留在 `fast` 层，让坏构建或安全回归在内循环就被抓住；昂贵的真实尺度证明留在 `heavy` 层，让它们服务发版而不拖累每次编辑。

> ⚠️ 注意：**裸 `pnpm test` 已不等同于全量**——它只跑 `fast` 层。要全量请用 `pnpm run test:all`，脚本与 CI 也不得依赖裸 `pnpm test` 拿全量覆盖。

仓库自带独立命令行工具（`packages/cli`），提供 `check / status / debt / rollback / selftest / export / migrate / auth-token` 八个子命令，方便在终端或 CI 里直接查看状态、跑检查、升级数据库、签发带外授权令牌和导出报告。

构建后先运行 `pnpm run demo:core`，看一次完整的核心流程。要看中断后如何恢复，运行 `pnpm run demo:crash`。其他场景见[示例目录](./examples/README.md)；需要按顺序运行全部示例时，再用 `pnpm run demo:all`。

本机联调开发插件时，可用隔离 Profile 挂载本地构建目录：

```bash
dsh --profile berry-dev --from-default-profile headless --dump-default-config > /dev/null
dsh plugin --profile berry-dev add link:"$(pwd)/packages/dsh-host"
```

## 延伸阅读

- [架构设计文档](./docs/ARCHITECTURE.md)——想深入了解状态机、隔离防火墙、校验引擎和可选扩展机制看这篇。
- [UltraCode 模式规范](./docs/ULTRACODE_SPEC.md)——想了解前置调研、分阶段推进和独立验收流程看这篇。
- [示例目录](./examples/README.md)——各类真实场景的端到端演示脚本。
- [开源协议（MIT）](./LICENSE)
