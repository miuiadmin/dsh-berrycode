---
name: write-doc
description: 在 Curia 工作区新建或大改超过 10 行文档（plans / research / docs / README / 模块设计）时使用；决定文档放哪、套哪种头块、翻状态或精简审校文档时触发。
---

# 文档写作与审校（write-doc）

写决策因果请走 [write-note](../write-note/SKILL.md)；规范唯一权威在[规范全文](../../README.md)。

## 第一步：定家定型（4+1 核心起步）

- **没做的 → `plans/`**：`spec`（长期契约，含可选 `plans/<模块>/design.md`）、`plan`（实施步骤与未完成事项；立项草案可写 `plan` 的 `draft` 或 `proposal`）。
- **做完的 → `research/`**：`survey`（调研与结论）、`evidence`（原始实测快照，保持原样；发版/波次等时间序列一快照一文件，不覆写旧日期文件也不互串取代链）。`postmortem` / `reference` 按需选用。
- **为什么 → `notes/`**：走 [write-note](../write-note/SKILL.md)，不放进 `research/`。
- **Agent 技能 → `skills/<name>/SKILL.md`**；独立的人读运维/值班手册推荐放 `docs/`（避免经软链污染 CLI 技能目录；仅与特定技能配套的 `RUNBOOK.md` 同住技能目录）。
- **外部事实与现行标准 → `docs/`**：外部事实与说明直接写自由 Markdown（无头块）；确需「现行第几版」的跨模块契约加 `Type: standard`、`Status:`、`Updated:`、`Version:`。

## 第二步：落盘与防膨胀铁律

1. **先核事实，再写字**：每条命令、路径、默认值、行为都跑过或读过原文；核不到的明写「未核实 + 核实归属」。
2. **落头块**：类型化文档标题后紧跟 `Type:` / `Status:` / `Updated:` 三行（顺序固定，`Updated:` 改今天）；无 `<占位符>`；相对链接不得逃出仓库根。
3. **写够合约，删掉废话（四条反膨胀自查）**：
   - **反千字巨行**：段落短小，长枚举或迭代记录拆条目/列表，严禁把多轮更新拼成超长单行墙；
   - **反易变计数双写**：LOC、测试条数、文档篇数、sha256 只留单点证据或校验命令，严禁手抄进 `README.md`、`AGENTS.md`、标准正文与多篇审计；
   - **反过程垃圾**：只写当前状态，推理走查与被否方案分别去 git 与 `notes/`；
   - **格式底线**：中英之间留半角空格，中文全角标点，禁 emoji。

## 第三步：翻状态、退役与自检

- **任务完结立即翻态**：计划做完同批把 `Status:` 从 `active` 翻 `done`；调研过时翻 `historical`；被替代翻 `superseded` 并补 `Superseded-by: <相对链接>`。
- **原地翻态优先于物理搬家**：日常退役原地翻态即可；确需改全仓入链或物理搬入 `archive/` 时，先跑只读入链查询：

```bash
node .agents/tools/check-docs.mjs --links-to <文件路径>
```

- **改完自检**：跑 `node .agents/tools/check-docs.mjs`（严格校验用 `--strict`，工作区体检用 `--health`）；报错就地修文档，不要改脚本。
