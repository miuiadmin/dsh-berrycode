# dsh-berrycode v0.1.1 发版后实测验证快照（d9030ee）

Type: evidence
Status: current
Updated: 2026-11-29

一句话说明：记录 `dsh-berrycode` 在 `v0.1.1` 线上发版（GitHub Release `46248217467`）之后、基线提交 `d9030ee`（Wave 60 零缺陷认证与第 85 组多 Slice E2E 套件合入）的独立时间序列实测验证快照。

## 采集内容

### 1. 快照坐标与线上 v0.1.1 Release 资产

- **采集基线提交**：`d9030ee`（Wave 60 零缺陷认证 + 第 85 组多 Slice `T3` UltraCode + 真实 Vitest + 延后集成 Oracle + 跨 Slice 波纹失效 E2E 套件 [t3-multi-slice-vitest-real-world.test.ts](../../evals/t3-multi-slice-vitest-real-world.test.ts)）。
- **对应线上发版**：GitHub Release `v0.1.1`（Release ID `46248217467`，Tag `v0.1.1` 指向 `bd24a57`），由 [.github/workflows/release.yml](../../.github/workflows/release.yml) 与 [scripts/pack-release.mjs](../../scripts/pack-release.mjs) 自动构建发布。
- **线上 `v0.1.1` 资产清单**：
  - `dsh-berrycode-0.1.1.tgz`：自包含 DSH 插件包，零运行时 `workspace:*`，内联 `@berrycode/core`、`@berrycode/engines`、经典浏览器 `lib/client.js`、`cordis.patch.yml` 与 4 个按需 Skill。
  - `berrycode-cli-0.1.1.tgz`：独立零 `node_modules` 运维 CLI 包，延迟加载 `node:sqlite`。
  - `SHA256SUMS.txt`：双 Tarball SHA-256 校验和清单，经 `sha256sum -c SHA256SUMS.txt` 复验通过。
  - 配套仓内商店资产：[icon-180.png](../../assets/icon-180.png)、[overview.png](../../assets/screenshots/overview.png) 与 [screenshots.json](../../packages/dsh-host/screenshots.json)。

### 2. 核心五包源码体量（d9030ee 实测）

| 模块包 | 源码文件数 | 实测体量（LOC） | 说明 |
| --- | ---: | ---: | --- |
| `packages/core` | `8` | `1,639` | Layer 0 纯领域微内核（零 Node I/O） |
| `packages/engines` | `12` | `2,534` | Layer 1 确定性执行引擎与仓外 SQLite |
| `packages/dsh-host` | `14` | `2,892` | Layer 2 DSH 宿主适配（含 `dsh-types.ts` `117 LOC`） |
| `packages/client` | `1` | `117` | Layer 3a 浏览器单行 `BerryDock` 客户端 |
| `packages/cli` | `1` | `202` | Layer 3b 运维 CLI（延迟加载 `node:sqlite`） |
| **核心五包合计** | **`36`** | **`7,384`** | **严守 `≤ 7,500 LOC` 硬红线；余量 `116 LOC`；纯运行态 `7,267 LOC`** |

### 3. 全量验证结果汇总

| 验证维度 | 实测结果 | 覆盖说明与关联套件 |
| --- | --- | --- |
| 单元 / 集成 / E2E 测试 | `85` 组套件 / `1,211` 条测试全绿 | `packages/` 28 组 + `evals/` 57 组（含第 85 组 [t3-multi-slice-vitest-real-world.test.ts](../../evals/t3-multi-slice-vitest-real-world.test.ts)） |
| 消融评测套件 | `1` 组套件 / `3` 条测试 / `96` 次隔离运行全绿 | [evals/ablation-suite/ablation.test.ts](../../evals/ablation-suite/ablation.test.ts)（16 项 × `n = 3` 对照与实验隔离运行） |
| 总已验证测试数 | `1,214` 条测试全绿 | `1,211` 条单元 / E2E 测试 + `3` 条消融测试 = `1,214` 条总实证测试 |
| 实运行示例矩阵 | `12/12` 全部通过 | 覆盖 `T0`–`T3`、四大语言 Monorepo、安全闯关与熔断救援，见 [examples/README.md](../../examples/README.md) |
| 编译态 CLI 自检 | `12/12` 全部通过 | 12 腿合成检测器自检全绿，零异常退出 |
| 工作区严格类型检查 | `8/8` 工作区包全绿 | 核心 5 包 + 3 个官方可选扩展统一严格 `tsc --noEmit` 通过 |
| 仓外独立解包 Tarball | `5/5` 可发布包全绿 | `dsh-berrycode`、`@berrycode/cli` 及 3 个官方扩展均完成无 `node_modules` 仓外解包实测 |
| Curia 2.7 文档自检 | `0` 告警通过 | `check-docs.mjs --strict` 与 `--health`（上游载荷 `10/10`、三桥 `symlink-ok`）全绿 |

关键专项实证套件定位：

- **真机与运行时契约**：[dsh-live-host.test.ts](../../evals/dsh-live-host.test.ts)、[v011-dsh-runtime-compat.test.ts](../../evals/v011-dsh-runtime-compat.test.ts)、[real-dsh-snapshotjson-and-berrydock.test.ts](../../evals/real-dsh-snapshotjson-and-berrydock.test.ts)
- **跨单元与多 Slice E2E**：[cross-unit-integration-oracle.test.ts](../../evals/cross-unit-integration-oracle.test.ts)、[t3-multi-slice-vitest-real-world.test.ts](../../evals/t3-multi-slice-vitest-real-world.test.ts)
- **独立解包 Tarball 实测**：[cli-standalone-pack.test.ts](../../evals/cli-standalone-pack.test.ts)、[extensions-pack-and-load.test.ts](../../evals/extensions-pack-and-load.test.ts)
- **自动化发版与互操作**：[release-workflow-and-checksums.test.ts](../../evals/release-workflow-and-checksums.test.ts)、[end-to-end-release-artifact-smoke.test.ts](../../evals/end-to-end-release-artifact-smoke.test.ts)
- **长会话零泄漏与 Git 防线**：[memory-and-long-session-endurance.test.ts](../../evals/memory-and-long-session-endurance.test.ts)、[hostile-git-config-gauntlet.test.ts](../../evals/hostile-git-config-gauntlet.test.ts)
- **真实 Monorepo 自举**：[dogfood-self-hosting.test.ts](../../evals/dogfood-self-hosting.test.ts)

## 采集方式

### 1. 标准全量验证命令

```bash
pnpm run check:docs
pnpm run typecheck
pnpm run build
pnpm run test
pnpm run test:ablation
pnpm run demo:all
node --no-warnings packages/cli/lib/bin.js selftest
pnpm run release:pack
```

等价一键门禁入口（对应 [package.json](../../package.json) 的 `scripts.verify`）：

```bash
pnpm run verify
```

### 2. 核心五包 LOC 精确复测命令（锚定 d9030ee）

```bash
node -e '
const { execFileSync } = require("node:child_process");
const pkgs = ["packages/core", "packages/engines", "packages/dsh-host", "packages/client", "packages/cli"];
let total = 0;
for (const p of pkgs) {
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "d9030ee", `${p}/src`], { encoding: "utf8" })
    .trim().split("\n").filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
  let loc = 0;
  for (const f of files) {
    const s = execFileSync("git", ["show", `d9030ee:${f}`], { encoding: "utf8" });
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
- Waves 43–61 冲刺决策笔记：[2026-11-29-dsh-022rc5-alignment-and-hardening-sprint.md](../notes/implemented/2026-11-29-dsh-022rc5-alignment-and-hardening-sprint.md)

## 适用边界

- 本文件为 `d9030ee` 时点的独立时间序列证据快照，不覆写历史快照 [2026-11-28-wave1-15-hardening-and-release-readiness.md](./2026-11-28-wave1-15-hardening-and-release-readiness.md)，彼此不建立 `Superseded-by` 链。
- 表中 LOC 与测试条数仅代表提交 `d9030ee`（承接 `v0.1.1` Release `46248217467`）的实测基线；后续版本若有实质变动，应另建新日期快照，不回改本文件数值。
- 真机测试 [dsh-live-host.test.ts](../../evals/dsh-live-host.test.ts) 依赖本机已安装真实 `dsh` 二进制。
- 无 `dsh` 的纯 CI 环境中，运行时契约仍由 [v011-dsh-runtime-compat.test.ts](../../evals/v011-dsh-runtime-compat.test.ts) 与 [real-dsh-snapshotjson-and-berrydock.test.ts](../../evals/real-dsh-snapshotjson-and-berrydock.test.ts) 保障。
