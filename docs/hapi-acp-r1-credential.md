# Hapi / ACP 重开会话后仍报 `R1_CREDENTIAL`

## 先确认 Hapi 实际加载的版本

Hapi 启动的 DSH ACP 宿主与桌面端使用不同的 profile。若 Hapi 使用 `--profile acp`，默认配置在 `~/.dsh/profiles/acp/`，不会继承 `desktop` 的插件升级或停用设置。换会话、换 PID 都不会改变 profile 的加载清单。

复盘（2026-12-03）：桌面已装包含 W112 修复（`517ce7b`）的本机 `2.0.14` 产物。该修复收紧 shell 的路径识别，避免普通词被当成凭据路径。Hapi 的新宿主仍加载 ACP 中的 `0.1.16`，所以普通会话重开后仍遇到拦截。版本号和启动时间都不能替代对**实际 profile 和组合配置**的检查。

1. 先确认目标 Hapi 子进程的 profile 和是否使用自定义 `DSH_HOME` 或额外配置层；不要导出进程的完整环境。以下以默认路径和 `acp` 为例。
2. 在 `~/.dsh/profiles/acp/package.json` 检查 `dsh.profile.bundles` 是否列出 `dsh-berrycode`；在 `~/.dsh/profiles/acp/node_modules/dsh-berrycode/package.json` 核对实际安装版本。安装在磁盘上和被宿主加载是两回事。
3. 回读组合配置，只输出相关节点 ID，不打印整份配置：

   ```bash
   set -o pipefail
   dsh --profile acp --dump-config | awk '/^- id: (acp-app-startup|dsh-berrycode)$/'
   ```

   命令成功并出现 `dsh-berrycode` 才说明该配置仍挂载插件。连 `acp-app-startup` 都没有时，先排查 profile 或命令错误，不要据此判定停用成功。

## 只恢复目标 ACP 会话

1. **该 ACP profile 不需要 BerryCode 时**，先备份 profile 的 `package.json`，再从 `dsh.profile.bundles` 仅移除 `dsh-berrycode`。不删安装包、锁文件或会话状态，不改桌面端，也不需要重启 Hapi 父进程。停用会让**后续从该 profile 启动的所有 ACP 宿主**都不加载 BerryCode；有其他会话依赖它时，不应直接停用共享 profile。
2. 重跑组合配置检查，预期保留 `acp-app-startup`、没有 `dsh-berrycode`。这是配置验证；已启动的 ACP 子进程不会因此自动卸载插件。等目标会话下次拉起新 ACP 子进程，再重试原本无害的操作，不批量重启其他会话。
3. 本次独立 ACP 进程的 `initialize` 握手通过，Hapi 随后也拉起了新 ACP 子进程，用户反馈原会话看起来已恢复。握手只验证启动链，不能代替原操作复测。

如需回退，将 `dsh-berrycode` 恢复到原 bundle 列表位置（参考备份，不覆盖之后的其他配置改动），再检查组合配置。若确实要在 ACP 使用 BerryCode，应按目标 profile 管理版本并验证；不要通过放宽全局凭据规则来消除误报。确实访问敏感凭据的拦截不属于本故障。
