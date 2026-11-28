# GLOSSARY — 术语表（种子）

本表统一工作区术语：**一概念一词**，用新词前先查、写进正文前先登记。条目格式：`**术语（英文）**：定义。_Avoid_: 易混叫法`；`_Avoid_` 只作命名指引，机器不查。

## 制度

**Curia（枢机院）**：本套文档管理制度的总称——两根布局、10 类文档、四句口诀与轻量自检脚本；定位为可移植到任何项目的文档管理方案。_Avoid_: 文档平台、知识库系统

**两根（two roots）**：受管文档的封顶布局——`.agents/` 装过程与过程产物，`docs/` 装外部事实、自由知识与现行标准。_Avoid_: 双目录方案

**四句口诀**：放哪的最后裁决——没做的→`plans/`、做完的→`research/`、为什么→`notes/`、过时的→翻状态或归档。_Avoid_: 目录规范

**家（home）**：类型对应的固定归属目录——`.agents/` 下五个（`plans/`、`research/`、`notes/`、`skills/`、`archive/`）；`docs/` 是 `standard` 的家。_Avoid_: 分类目录

**类型化文档（typed doc）**：带 `Type:` / `Status:` / `Updated:` 三行头块、按 10 类之一定义、住对应家或 `docs/` 的文档；`docs/` 只允许 `standard`，目录说明文件、笔记、`skill` 与 `docs/` 自由知识不适用。_Avoid_: 正式文档

**头块（header block）**：文档开头的固定字段行块——类型化文档三行固定（`standard` 另加 `Version:`），笔记两行（标题与 `Status:`），`skill` 用 frontmatter；`docs/` 自由知识无头块。_Avoid_: frontmatter（只有技能用）

**标准（standard）**：`docs/` 下带 `Type: standard`、`Version:` 与 `Status:` 的现行契约——设计规范、UI 设计系统、API/数据契约、编码约定、写作与排版约定；状态取 `current` / `historical` / `superseded`。_Avoid_: 规格（`spec` 住 `plans/`）、普通说明

**docs 自由知识（free-form docs）**：`docs/` 下没有 `Type:` 的文档——外部事实、接入说明、架构导览与 FAQ；无状态机，当前文件即真相。_Avoid_: 把所有 `docs/` 文档都叫无头文档

**标准候选（standard candidate）**：`--suggest-standards` 按文件名与头块线索列出的、可考虑升成 `docs/` `standard` 的自由知识；只是提示，升格由人确认，检查器不改写。_Avoid_: 准标准、待定标准

**契约版本（contract version）**：模块设计文档与 `docs/` 标准头块里的 `Version: MAJOR.MINOR.PATCH`——记这份文档自己的契约演进；与包版本、取代链各管一件事。_Avoid_: 文档版本、发布版本

**笔记（note）**：`notes/` 下的决策因果记录，头块两行，取值与所在 lifecycle 目录一致。_Avoid_: 日记、流水账

**桥（bridge）**：把 `.agents/` 暴露给各 CLI 的入口（`CLAUDE.md`、`.claude/skills`、`.codex/skills`）——`init` 在目标路径空闲时建符号链接，被占用时保留原物并打印手工命令。_Avoid_: 适配层、同步脚本

**工作区健康（health）**：`--health` 的只读体检——报告载荷齐全度、三条桥状态、`AGENTS.md` 合并态与 docs 标准/候选计数；不改文件，正常退出 0。_Avoid_: 自检报告、状态页

**本地补丁基线（local patch baseline）**：本地修改检查器前记录的 create-curia 版本与检查器 sha256（前 8 位），升级时用来区分上游改动与本地补丁。_Avoid_: 校验和、指纹

**技能（skill）**：`skills/<name>/SKILL.md`——按需加载的工作流；frontmatter 的 `description` 决定触发时机。_Avoid_: 提示词模板、脚本

**归档四步**：移动、加 `Archived:` 行、重写自身相对链接、修入链；第 3、4 步缺一步都会留下断链或静默错链。_Avoid_: 备份、冷存储

**取代（superseded）**：文档被取代后的终态；必须带 `Superseded-by:` 指向取代者，不得迁出。_Avoid_: 废弃、作废

**存量树只读纳管**：采用本规范时存量文档保持原样、规则不回溯、下次实质修改时自然补齐。_Avoid_: 迁移、批量修复

**原始语料豁免（raw marker）**：目录内放空标记文件 `.agents-raw` 即整目录免检，用于外部镜像等批量采集物。_Avoid_: 白名单、忽略目录

## 写作

**slop 清单**：写作自查的九类脏东西（重复规则、状态注解、推理记录等），见 [prose-standard](./skills/prose-standard/SKILL.md)。_Avoid_: 检查表

**三档示例法**：校准写作规则的方法——每条规则配「过度裁剪 / 平衡 / 过度展开」对照。_Avoid_: 正反例

## dsh-berrycode 领域

**四档体验（T0–T3）**：按任务复杂度分级的运行档位——T0 Ghost Chat（零注入问答）、T1 Silent Fast-Path（零注入局部小改）、T2 Deep-Track（`/berry` 闭环开发）、T3 UltraCode Mode（`/ultracode` 旗舰全自动闭环）。_Avoid_: 难度级别、运行模式

**UltraCode（旗舰全自动模式）**：T3 档位协议——前置 `Pre-Flight Discovery Workflow` 深研与一次性澄清、100% 闭环执行、检查点强制 `Progress Assessment Workflow` 与宿主物理防绕过回执；权威契约见 [ULTRACODE_SPEC.md](../docs/ULTRACODE_SPEC.md)。_Avoid_: 马拉松脚本、死循环模式

**传递式测试底座闭包（Transitive Test Base Closure）**：原地验证时锁定的不可变集合，包含锁定测试文件、`package.json`、`tsconfig*.json`、测试/构建配置及其 `setupFiles`/`globalSetup`、祖先目录 `conftest.py`、`.env*`、静态 `import/require` 可达 helper/fixture、lockfile 与 runner 关键入口哈希，替代核心独立裁判树 Worktree。_Avoid_: 独立裁判树 Worktree、沙盒拷贝

**单写者整合门（Single-Writer Integration Gate）**：可选并发扩展 `dsh-berrycode-parallel` 启用多槽位并行产出合并回主干时的唯一串口——按 `rebase onto HEAD → 增量验证 → fast-forward` 顺序提交；核心单工作树串行主路径零需此机制。_Avoid_: 合并脚本、并发锁

**Requirement-to-Proof 覆盖图**：将需求（`REQ-*`）、边界（`EDGE-*`）、非目标（`NG-*`）、澄清拍板（`CLAR-*`）映射到原子单元与验收 Oracle 的结构化依赖图；需求修订时由 `reconcileAmendment` 原子事务级联更新。_Avoid_: 需求清单、任务表

**微胶囊（Micro-Capsule）**：T2/T3 活跃时经 `ctx.systemPrompt.context` 注入的紧凑态势块——所有模型默认统一 ≤ 260 B（纯数据态），显式配置 `verboseCapsule: true` 时可选扩展至 ≤ 420 B，T0/T1 严格 0 B。_Avoid_: 上下文包、Prompt 模板

**工具单向锁存（One-Way Tool Latch）**：Run 启动后按档位一次性固定可见工具集（T0/T1 为 0、T2 为 2、T3 为 3），Run 结束前绝不中途增删工具，防止击穿上游 KV-Cache。_Avoid_: 动态工具开关

**验收契约（Oracle）**：绑定到 `REQ`/`EDGE`/`CLAR` 的可执行确定性验证命令（严格 `argv` 数组）及其锁定测试路径与证明态（`unverified` / `proven` / `stale_by_ripple` / `failed` / `retired`）。_Avoid_: 测试用例、验证脚本

**红灯回执（Red Receipt）**：在编写生产实现前，证明新建验收测试在基线上真实失败（且非语法损坏）的宿主记录哈希（`oracles.red_receipt_sha`）。_Avoid_: 失败日志

**工作树代次（Workspace Tree Epoch）**：`runs.workspace_tree_epoch` 单调递增整数；每次真实文件修改（含全非只读工具 `tools/execute` O(dirty) 对账检出的改动）均递增，用于判定 Oracle 与进度评估是否过期。_Avoid_: 版本号、时间戳

**零波共享契约层（Wave 0）**：Slice 规划中前置串行执行的共享类型、Schema 与跨模块接口层，用于消灭后续任务对共享文件的争用。_Avoid_: 准备任务

**轻量转向（steering）**：Run 期间人类普通追问或微调的默认通道，不冻结状态机、不取消在途规划，直接作为高优先级约束带入下一步。_Avoid_: 修订、打断

**VERIFIED_100**：`Progress Assessment Workflow` 中需求逐项对账的唯一 100% 通过枚举值（严禁加百分号写成 `VERIFIED_100%`）。_Avoid_: `VERIFIED_100%`、DONE、PASS

**活体台账（Ledger Note）**：存于 `ledger_notes`（+ FTS5）的跨会话架构决策（`decision`）、带强类型到期/行数阈值（`due_at` / `max_file_loc`）的技术债（`debt`）、裁决先例（`ruling_precedent`）与公共原语登记（`shared_primitive`）。_Avoid_: 记忆条、TODO 列表

**三阶梯修复（R1–R3）**：验证失败后的收敛自救路径——`R1` 原上下文定向修复 → `R2` 销毁原上下文派发 Fresh Subagent 换根因/升档修复 → `R3` 熔断进入 `PAUSED` 并将 DAG 下游标为 `blocked_by_upstream`。_Avoid_: 无限重试、5 轮修复环

**检测器自检律（berrycode selftest）**：零活树读写、基于合成好/坏夹具的子进程 12 腿自检模式，覆盖仓外控制面哨兵、加固 Git、硬链接拦截、Diff Guard、0 用例拦截与 `workflow-assess-gate`，任一守卫变哑即红。_Avoid_: 单元测试套件

**仓外控制面（Externalized Control Plane）**：位于 `$DSH_HOME/berrycode/repos/<sha256(realpath(git-common-dir)).slice(0,16)>/`（`0700`/`0600`）的宿主独占 SQLite、日志与导出目录，目标仓库零点文件污染。_Avoid_: `.dsh/berrycode/`

**四重物理证明（Anti-Shell-Workflow Attestation）**：宿主直调 `workflowEngine.start()` 后实施的确定性验收——`Progress Assessment` 阶段全量执行 P1–P4 四重证明（真实只读子代理数、真实只读取证工具数、SQLite 真相覆写合成 `verdict`、磁盘 `file:line` 真实存在性），`Preflight` 阶段强制执行 P1（`agentsStarted >= 3` 且 `readOnlyViolations === 0`），任一未通过均返回 `SHELL_WORKFLOW_REJECTED`。_Avoid_: Prompt 自检

**活体公共原语目录（Living Reuse Catalog）**：由 `context-prewarmer.ts` 从绿灯合入提取的新增公开导出符号登记至 `ledger_notes(kind='shared_primitive')`，并在 Slice 细化时冻结编译进 L1 前缀（≤ 1.2KB）供同 Slice Fresh Subagent 复用，防止跨 Slice 重复造轮子。_Avoid_: 代码地图、向量库
