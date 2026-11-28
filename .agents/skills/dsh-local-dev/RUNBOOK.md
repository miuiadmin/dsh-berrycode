# dsh-local-dev — DSH 隔离 Profile 本地开发与 Real-Host 验收手册

Type: runbook
Status: current
Updated: 2026-11-28

一句话说明：提供在不污染日常 `~/.dsh/profiles/desktop/` 的前提下，于本机 DSH `0.2.2-rc.5` 隔离 Profile 中以 `add link:` 链接、热调试与 Real-Host 自动化验收 `dsh-berrycode` 的标准步骤。

## 前置条件

- 本机已安装 DeepSeek Harness CLI（`which dsh` 可达，DSH `0.2.2-rc.5`）与 `pnpm`。
- 本仓已完成构建（`pnpm build` 产出 `packages/dsh-host/lib/index.js`、`packages/dsh-host/lib/client.js`，且 `packages/dsh-host/package.json` 含 `dsh.bundle`、`dsh.client` 对象、`exports['./client']` 与零 runtime `workspace:*`），并通过 `pnpm test` 与 `node .agents/tools/check-docs.mjs --strict`。
- 严禁修改日常 `~/.dsh/profiles/desktop/`，严禁把 `cordis.patch.yml` 的 `insert` 块手工复制到 profile 级 `cordis.patch.yml`。

## 步骤

### 1. 创建独立隔离 DSH Profile 并以 `add link:` 挂载自包含宿主包

```bash
dsh --profile berry-dev --from-default-profile headless --dump-default-config > /dev/null
dsh plugin --profile berry-dev add link:/Users/80417957/Documents/code/dsh-berrycode/packages/dsh-host
```

若需同时验收 Web Profile（Preset 子作用域动态探测与单行 Dock 胶囊），另建 `berry-web-dev`：

```bash
dsh --profile berry-web-dev --from-default-profile web --dump-default-config > /dev/null
dsh plugin --profile berry-web-dev add link:/Users/80417957/Documents/code/dsh-berrycode/packages/dsh-host
```

注：使用 `add link:` 可在 `pnpm build` 后直接生效；若改用 `add file:`，每次构建后须重跑安装命令。

### 2. 验证配置树装配与技能发现

```bash
dsh --profile berry-dev --dump-config | rg -n "dsh-berrycode|berrycode"
dsh --profile berry-web-dev --dump-config | rg -n "dsh-berrycode|berrycode"
```

预期：两个 Profile 均出现单个 `dsh-berrycode` 节点，无重复 ID，无 `non-object dsh.client` 报错，且 `berry-dev`（headless）未强注 `settings` 或前端服务。

### 3. 运行 12 腿自检与 T0 零开销验收

```bash
node packages/cli/lib/bin.js selftest
DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" dsh --profile berry-dev --approval-policy never "请用一句话解释当前仓库目录结构"
```

预期：`selftest` 全部 12 腿通过退出码 0；T0 纯问答后目标仓无任何新增点文件，且 `$DSH_HOME/berrycode/repos/` 下不创建该仓的 `state.db`。

### 4. 运行 M1/M2 Real-Host 对抗验收（临时测试仓）

在 `/tmp/berrycode-realhost-test` 新建临时 Git 仓库，依次验证：

1. **仓外 DB 外部篡改拦截**：在活跃 Run 期间用外部 `sqlite3` 修改 `$DSH_HOME/berrycode/repos/<hash>/state.db`，验证下一次工具/跃迁立即触发 `CONTROL_PLANE_TAMPERED` 并 fail-closed 切入 `PAUSED`；
2. **写盘抛错逃逸与硬链接拦截**：诱导 `bash`/MCP 写锁定测试后以非零退出抛错，或创建 POSIX 硬链接指向锁定测试，验证 `tools/execute` 无条件对账精准还原且拦截；
3. **空壳评估与自调 `amend` 防绕过**：验证模型自调通用 `workflow` 工具不计入 UltraCode 关单回执、模型无人类令牌自调 `berry_plan(amend)` 返回 `GUARD_BLOCKED`；
4. **0 用例空集必红与 `update_goal(complete)` 阻断**：配置零命中测试过滤验证返回 `ZERO_TESTS_EXECUTED`；未闭合五大不变量调 `update_goal(complete)` 被硬拒绝；
5. **Web Profile Preset 探测与崩溃 < 10s 续跑**：在 `berry-web-dev` 实测 `ctx.tools.get(name, agent)` 正常识别 Preset 内工具；模拟 `SIGKILL` 后 `/berry resume` 自动存 `refs/berrycode/crash/`、保留人类 WIP 并在 10 秒内恢复。

## 验证

- `dsh --profile berry-dev --dump-config` 与 `dsh --profile berry-web-dev --dump-config` 退出码均为 0。
- 12 腿 `selftest` 退出码 0；5 项 Real-Host 对抗验收全部按预期拦截或恢复；结束后 `/tmp/berrycode-realhost-test` 已清理。

## 失败与恢复

- **Profile 损坏或插件重复 ID**：重刷隔离 Profile `dsh --profile berry-dev --from-default-profile headless --dump-default-config`，不手改全局 `~/.dsh/cordis.patch.yml`。
- **Headless 凭据报错**：确认已导出 `DEEPSEEK_API_KEY`（`headless` Profile 默认不继承 Desktop 凭据）并显式传入 `--approval-policy never`（或 `--permission-mode danger-full-access`）。
- **测试仓或仓外测试库残留**：删除 `/tmp/berrycode-realhost-test` 与 `$DSH_HOME/berrycode/repos/` 中对应临时仓哈希目录即可。
