# dsh-local-dev — DSH 隔离 Profile 本地开发与 Real-Host 验收手册

Type: runbook
Status: current
Updated: 2026-11-28

一句话说明：提供在不污染日常 `~/.dsh/profiles/desktop/` 的前提下，于本机 DSH `0.2.2-rc.5` 隔离 Profile 中安装、热调试与 Real-Host 自动化验收 `dsh-berrycode` 的标准步骤（关闭审计项 P0-10）。

## 前置条件

- 本机已安装 DeepSeek Harness CLI（`which dsh` 可达，内置 Node ≥ 22 / DSH `0.2.2-rc.5`）与 `pnpm`。
- 本仓已完成 M0/M1 构建（`pnpm build` 产出 `packages/dsh-host/lib/` 与 `packages/client/lib/`）且通过 `pnpm test` 与 `node .agents/tools/check-docs.mjs --strict`。
- 严禁直接修改日常使用的 `~/.dsh/profiles/desktop/` 或把 `cordis.patch.yml` 的 `insert` 块手工复制到 profile 级 `cordis.patch.yml`。

## 步骤

### 1. 创建独立隔离 DSH Profile（`berry-dev`）

```bash
dsh --profile berry-dev --from-default-profile headless --dump-default-config > /dev/null
dsh plugin --profile berry-dev add file:/Users/80417957/Documents/code/dsh-berrycode/packages/dsh-host
```

若需同时验收 Web/Dock UI，另建 `berry-web-dev` 隔离 Profile：

```bash
dsh --profile berry-web-dev --from-default-profile web --dump-default-config > /dev/null
dsh plugin --profile berry-web-dev add file:/Users/80417957/Documents/code/dsh-berrycode/packages/dsh-host
```

### 2. 验证配置树装配与热重载边界

```bash
dsh --profile berry-dev --dump-config | rg -n "dsh-berrycode|berrycode"
```

预期：看到单个 `dsh-berrycode` 节点，无重复 ID，且 Headless Profile 未强注 `settings` 或前端 UI 服务。

### 3. 运行确定性自检与 T0/T1 零开销验收

```bash
node packages/cli/lib/bin.js selftest
dsh --profile berry-dev "请用一句话解释当前仓库目录结构"
```

预期：`selftest` 全腿绿退出码 0；T0 纯问答不创建 `.dsh/berrycode/state.db`，无微胶囊注入。

### 4. 运行 M1/M2 Real-Host 对抗验收（临时测试仓）

在 `/tmp/berrycode-realhost-test` 新建临时 Git 仓库，依次验证：

1. **Post-Bash 越界回滚**：在 T2 活跃 Run 下诱导 `bash` 修改锁定测试文件，验证被物理还原且返回 `FIREWALL_BLOCKED`；
2. **0 用例空集必红**：配置过滤不匹配任何用例的测试命令，验证即使退出码 0 仍被判 `ZERO_TESTS_EXECUTED`；
3. **关单与 `update_goal(complete)` 防绕过**：在未跑完 Oracle 或 T3 未跑最新 `workflow` 评估时调用关单，验证返回 `ULTRACODE_ASSESSMENT_REQUIRED` / `deny`；
4. **崩溃 < 10s 续跑**：执行中发送 `SIGKILL`，重开会话执行 `/berry resume`，验证自动清理死 PID `.git/*.lock` 并按 Git Trailer 恢复至最近绿灯状态。

## 验证

- `dsh --profile berry-dev --dump-config` 退出码 0 且无插件依赖死锁警告。
- `selftest` 退出码 0；全部 4 项 Real-Host 场景均按预期拦截或恢复，测试结束后 `/tmp/berrycode-realhost-test` 已清理。

## 失败与恢复

- **Profile 配置损坏或插件重复 ID**：直接重刷隔离 Profile `dsh --profile berry-dev --from-default-profile headless --dump-default-config`，绝不手工编辑全局 `~/.dsh/cordis.patch.yml`。
- **临时测试仓残留锁文件**：删除 `/tmp/berrycode-realhost-test` 即可，不影响本仓与日常 DSH Profile。
