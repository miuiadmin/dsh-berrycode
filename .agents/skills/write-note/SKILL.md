---
name: write-note
description: 准备 git commit 前，只要本次改动涉及架构、契约、行为、安全、流程或工具变更，或用户说「记一笔 / 写笔记 / 记录决策」时触发，在 .agents/notes/ 新增或更新决策笔记（Agent Note）。
---

# 写决策笔记（write-note）

细则见 [.agents/notes/README.md](../../notes/README.md)；格式权威在[规范全文](../../README.md)的「笔记」节。

## 什么时候写（务实边界）

- **必写**：改变架构、接口契约、运行行为、安全边界、流程或格式的变更——同次任务/PR 内新增或更新笔记（允许紧邻的 `code` + `docs` 成对提交；连续重构冲刺可在收口批次合并落 1 篇汇总决策笔记，避免多批零记也避免一小时灌 20 篇碎笔记）。
- **免写**：纯 lint/格式化/拼写修正、机械改名、无宿主规则变动的常规工具小升级。
- **一笔记一决策**：不同步落地的决定拆成两篇，不要捆绑在同一篇 `proposed/` 笔记里。

## 五步

1. **先搜（含 `rejected/`）**：

```bash
rg --hidden -g '!.agents/notes/archived/**' <关键词> .agents/notes/
```

2. **落位**：`notes/{proposed|implemented|rejected}/[<category>/]yyyy-mm-dd-topic-title.md`——日期取首次落笔日；多数已落地决策直接写 `implemented/`，`proposed/` 仅留确实尚未实施的提案。
3. **两行头块（紧随标题）**：

```markdown
# Agent Note: <标题>

Status: <proposed | implemented | rejected — 一行静态原因>
```

   - **严禁**给笔记加 `Type:` / `Updated:` / `Date:` / `Owner:` 等多余头行；
   - `Status:` 尾缀只记静态裁定或否决理由，**不写易变进度**（如「双栈并行中，生产仍走旧版」）；
   - 正文四节默认：`Problem` / `Decision`（提案用 `Proposal`）/ `Alternatives considered`（只记真实考虑过的选项，禁编造）/ `Consequences`，可加 `Related`。
4. **旧决策处理**：旧笔记被新决策推翻时，不改写旧篇正文——新开一篇互链，并在旧篇 `Status:` 行后补一行可选 `Superseded-by: [新决策](<相对链接>)`。
5. **自检**：改完跑 `node .agents/tools/check-docs.mjs`；链接必须存在且不逃出本仓根。

## 禁止

- 禁止删除旧笔记；过时提案原地改 `rejected` 并移入 `rejected/`（或归档至 `archived/`）。
- 禁止建全局 `INDEX.md`。
