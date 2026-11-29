# dsh-berrycode v0.1.3 发版与 Wave 70 加固验证快照（9b20d7f）

Type: evidence
Status: current
Updated: 2026-11-29

一句话说明：记录 `dsh-berrycode` 在 `v0.1.3` 线上发版（GitHub Release `46286366967`）与 Wave 70 加固收口提交 `9b20d7f` 后的独立时间序列实测验证快照。

## 采集内容

### 1. 快照坐标与线上 v0.1.3 Release 信息

- **加固收口基线提交**：`9b20d7f`（Wave 70 收口 `v0.1.3` 与 Wave 69 全部 P0 / P1 发现，覆盖草稿测试规范化与闭包锁、`C5_DEADLOCK` FSM / 后置回滚计数、`slice_closeout` 作用域及 JSX Diff-Guard）。
- **对应线上发版**：GitHub Release `v0.1.3`（Release ID `46286366967`，Tag `v0.1.3` 指向 `6e44a62`），由 [.github/workflows/release.yml](../../.github/workflows/release.yml) 与 [scripts/pack-release.mjs](../../scripts/pack-release.mjs) 自动校验、打包并发布。
- **线上 `v0.1.3` 产物清单**：
  - `dsh-berrycode-0.1.3.tgz`：自包含 DSH 插件包，零运行时 `workspace:*`，内联 `@berrycode/core`、`@berrycode/engines`、经典浏览器客户端、`cordis.patch.yml` 与 4 个按需 Skill。
  - `berrycode-cli-0.1.3.tgz`：独立零 `node_modules` 运维 CLI 包，延迟加载 `node:sqlite` 并采用原子只读 WAL 快照。
  - `SHA256SUMS.txt`：双 Tarball SHA-256 校验和清单。

### 2. 核心五包源码体量（9b20d7f 实测）

| 模块包 | 源码文件数 | 实测体量（LOC） | 说明 |
| --- | ---: | ---: | --- |
| `packages/core` | `8` | `1,557` | Layer 0 纯领域微内核（零 Node I/O） |
| `packages/engines` | `12` | `2,638` | Layer 1 确定性执行引擎、单遍 O(N) 扫描与仓外 SQLite |
| `packages/dsh-host` | `14` | `2,915` | Layer 2 DSH 宿主适配（含 [dsh-types.ts](../../packages/dsh-host/src/dsh-types.ts) `105 LOC`） |
| `packages/client` | `1` | `117` | Layer 3a 浏览器单行 `BerryDock` 客户端 |
| `packages/cli` | `1` | `188` | Layer 3b 运维 CLI（延迟加载 `node:sqlite` + 只读 WAL 统一） |
| **核心五包合计** | **`36`** | **`7,415`** | **严守 `≤ 7,500 LOC` 硬红线；余量 `85 LOC`；纯运行态 `7,310 LOC`** |

### 3. 全量验证结果汇总

| 验证维度 | 实测结果 | 覆盖说明与关联入口 |
| --- | --- | --- |
| 单元 / 集成 / E2E 测试 | `94` 组套件 / `1,299+` 条测试全绿 | 覆盖核心五包单测与全仓 E2E / 对抗加固套件 |
| 消融评测套件 | `1` 组套件 / `3` 条测试（`96` 次隔离运行）全绿 | [ablation.test.ts](../../evals/ablation-suite/ablation.test.ts)（16 项 × `n = 3` 对照与实验隔离运行） |
| 总已验证测试数 | `1,302+` 条测试全绿 | `1,299+` 条单元 / E2E 测试 + `3` 条消融测试 = `1,302+` 条总实证测试 |
| 实运行示例矩阵 | `12/12` 全部通过 | 覆盖 `T0`–`T3`、四大语言 Monorepo、安全闯关与熔断救援，见 [examples/README.md](../../examples/README.md) |
| 编译态 CLI 自检 | `12/12` 全部通过 | 12 腿合成检测器自检全绿，零异常退出 |
| 工作区严格类型检查 | `8/8` 工作区包全绿 | 核心 5 包 + 3 个官方可选扩展统一严格 `tsc --noEmit` 通过 |
| Curia 2.7.0 文档自检 | `0` 告警通过 | [check-docs.mjs](../../.agents/tools/check-docs.mjs) `--strict` 与 `--health` 全绿 |

Waves 64–70 关键对抗与加固实证套件定位：

- **Curia 2.7.0 导出脱敏与迁移回滚**：[curia27-export-and-migration-rollback.test.ts](../../evals/curia27-export-and-migration-rollback.test.ts)
- **Live DSH 斜杠与健康门禁**：[dsh-live-slash-and-health-gate.test.ts](../../evals/dsh-live-slash-and-health-gate.test.ts)
- **Oracle 反走私、闭包符号链接与孤儿回收**：[judge-oracle-edge-cases.test.ts](../../evals/judge-oracle-edge-cases.test.ts)
- **SQLite 读路径哨兵、FTS5 DoS 与取证脱敏**：[sqlite-sentinel-and-forensics-adversarial.test.ts](../../evals/sqlite-sentinel-and-forensics-adversarial.test.ts)
- **无头 T3 澄清与 WAL 并发**：[t3-headless-clarification-and-wal-concurrency.test.ts](../../evals/t3-headless-clarification-and-wal-concurrency.test.ts)
- **单遍 O(N) Diff-Guard 与静态分析器对抗**：[diff-guard-and-analyzers-adversarial.test.ts](../../evals/diff-guard-and-analyzers-adversarial.test.ts)
- **原子 WAL 只读快照与符号链接逃逸矩阵**：[wal-readonly-and-symlink-escape-matrix.test.ts](../../evals/wal-readonly-and-symlink-escape-matrix.test.ts)
- **v0.1.3 草稿测试锁、`C5_DEADLOCK` 与 Slice 收口**：[v013-greenfield-draft-lock-and-c5-breaker.test.ts](../../evals/v013-greenfield-draft-lock-and-c5-breaker.test.ts)

## 采集方式

### 1. 标准全量验证命令

```bash
pnpm run check:docs
node .agents/tools/check-docs.mjs --health
pnpm run typecheck
pnpm run build
pnpm run test
pnpm run test:ablation
pnpm run demo:all
node --no-warnings packages/cli/lib/bin.js selftest
```

等价一键门禁入口（对应 [package.json](../../package.json) 的 `scripts.verify`）：

```bash
pnpm run verify
```

### 2. 核心五包 LOC 精确复测命令（锚定 9b20d7f）

```bash
node -e '
const { execFileSync } = require("node:child_process");
const pkgs = ["packages/core", "packages/engines", "packages/dsh-host", "packages/client", "packages/cli"];
let total = 0;
for (const p of pkgs) {
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "9b20d7f", `${p}/src`], { encoding: "utf8" })
    .trim().split("\n").filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
  let loc = 0;
  for (const f of files) {
    const s = execFileSync("git", ["show", `9b20d7f:${f}`], { encoding: "utf8" });
    loc += s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
  }
  total += loc;
  console.log(p, loc, `(${files.length} files)`);
}
console.log("TOTAL:", total, "HEADROOM:", 7500 - total);
'
```

### 3. 关联权威文档与决策记录

- 总体架构标准：[docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)
- 12 个实运行示例索引：[examples/README.md](../../examples/README.md)
- Waves 64–70 安全、WAL 与 `v0.1.3` 加固决策笔记：[2026-11-29-engines-v013-security-and-wal-hardening.md](../notes/implemented/2026-11-29-engines-v013-security-and-wal-hardening.md)
- `v0.1.3` 草稿测试分层冻结与熔断首轮决策笔记：[2026-11-29-greenfield-draft-test-freeze-and-firewall-breaker.md](../notes/implemented/2026-11-29-greenfield-draft-test-freeze-and-firewall-breaker.md)

## 适用边界

- 本文件为 `v0.1.3` Release（`46286366967`）及 Wave 70（`9b20d7f`）时点的独立时间序列证据快照，彼此不建立 `Superseded-by` 链，也不覆写历史快照：
  - [2026-11-29-v011-post-release-verification-snapshot.md](./2026-11-29-v011-post-release-verification-snapshot.md)
  - [2026-11-28-wave1-15-hardening-and-release-readiness.md](./2026-11-28-wave1-15-hardening-and-release-readiness.md)
- 表中 LOC 与测试条数仅代表本快照采集口径；后续版本若有实质变动，应另建新日期快照，不回改本文件数值。
- 真机相关测试（[dsh-live-host.test.ts](../../evals/dsh-live-host.test.ts) 与 [dsh-live-slash-and-health-gate.test.ts](../../evals/dsh-live-slash-and-health-gate.test.ts)）依赖本机已安装真实 `dsh` 二进制：
  - 无 `dsh` 环境下，离线运行时与加固契约由 [v011-dsh-runtime-compat.test.ts](../../evals/v011-dsh-runtime-compat.test.ts) 与 [v013-greenfield-draft-lock-and-c5-breaker.test.ts](../../evals/v013-greenfield-draft-lock-and-c5-breaker.test.ts) 等套件保障。
