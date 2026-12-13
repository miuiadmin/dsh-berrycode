# dsh-berrycode

[简体中文](./README.md) | English

A long-horizon coding guardrail plugin for **DeepSeek Harness (DSH)**.

When you are just asking questions, reading code, or tweaking a couple of files, `dsh-berrycode` stays completely invisible—zero prompt bloat, zero extra tools, zero latency hit. When you kick off a multi-file feature, a serious refactor, or an unattended build with `/berry` or `/ultracode`, it steps in to lock down scope, protect tests, verify every unit against real test runs, and leave you with a clean, traceable delivery report.

## Why Use It

Long coding sessions with AI agents usually break down in three predictable ways:

- **Silent scope drift and dropped requirements**: `/berry` turns your goal into explicit requirements and scoped work units. Each step can only touch its allowed files, and the run cannot close until every requirement has passing test proof.
- **Reward hacking and weak tests**: Existing tests are locked before edits begin, and newly written tests lock as soon as they first pass. Built-in checks catch common shortcuts—empty `catch` blocks, unjustified `as any`, skipped tests, zero-test passes, and leaked secrets—before they land.
- **Everyday chat slowdown**: Nothing is injected into normal conversations. Tools and state storage only activate when you explicitly start a managed run.

## Four Progressive Modes

| Scenario | How to Trigger | What Happens |
| --- | --- | --- |
| Q&A and reading code | Normal chat | 0 B prompt; only the `berry_plan` start entry is visible, no tools are latched |
| Small edits (1–3 files) | Normal chat | Silent protection against sensitive-file and destructive mistakes |
| Features and refactors | `/berry <objective>` | Structured plan, scoped edits, real test & diff checks (15 min to hours) |
| Large autonomous delivery | `/berry superctx <objective>` or `/superctx <objective>` | Read-only codebase preflight, one-shot clarification, multi-slice execution, and independent audit before closeout |

## Installation (DSH)

Requires **DeepSeek Harness `0.2.x`** and **Node.js `>= 22.19.0`**. Install the prebuilt tarball directly from GitHub Releases—no npm account or local build needed:

```bash
# DeepSeek Harness Desktop app (recommended; includes the single-line progress bar)
dsh plugin --profile desktop add https://github.com/miuiadmin/dsh-berrycode/releases/download/v2.1.49/dsh-berrycode-2.1.49.tgz

# Web profile (includes the single-line progress bar above the input box)
dsh plugin --profile web add https://github.com/miuiadmin/dsh-berrycode/releases/download/v2.1.49/dsh-berrycode-2.1.49.tgz

# Headless or TUI profile
dsh plugin --profile headless add https://github.com/miuiadmin/dsh-berrycode/releases/download/v2.1.49/dsh-berrycode-2.1.49.tgz
```

> For DeepSeek Harness Desktop, launch the app at least once (so `~/.dsh/profiles/desktop` is initialized) with the `dsh` CLI installed, run the `--profile desktop` command above, and **restart DeepSeek Harness Desktop** (or restart `dsh web`).

After restarting, use these slash commands in chat:

- **Start a run**: `/berry <objective>`, `/berry ultracode <objective>` (T3 without amplification), `/berry superctx <objective>` (alias `/superctx`, with context amplification)
- **Inspect & report**: `/berry status`, `/berry review`, `/berry export`
- **Steer a run**: `/berry assess`, `/berry pause`, `/berry resume`, `/berry amend`
- **Health check**: `/berry selftest` (runs a 17-part protection self-test in seconds)

To uninstall:

```bash
dsh plugin --profile desktop remove dsh-berrycode
dsh plugin --profile web remove dsh-berrycode
dsh plugin --profile headless remove dsh-berrycode
```

**Local-only & private**: Everything runs inside your local DSH process with zero telemetry, zero outbound network calls, and no extra API key (it reuses your existing DSH model). State is stored outside your repository under `$DSH_HOME/berrycode/`, keeping your Git tree clean.

## Typical Workflow

Suppose you want to add idempotent retries and full test coverage to an order service:

```text
/berry Add idempotent retries, timeout cancellation, and unit tests to the order service without breaking existing exports
```

1. It maps out the requirements, allowed file scope, and verification tests before changing production code.
2. Each unit is verified with real test runs and diff checks; failures trigger targeted fixes instead of silently moving on.
3. Need to change direction mid-run? Run `/berry amend <change>`. Need to step away? Run `/berry pause` and pick up later with `/berry resume`.
4. When everything passes, `/berry export` produces a delivery report with changed files, verification receipts, and an immutable audit log.

## Configuration

Set these in the plugin config of your DSH profile. All are optional; the table shows defaults.

| Field | Default | Purpose |
| --- | --- | --- |
| `bootstrapPlanTool` | `'auto'` | Expose `berry_plan(start)` when no run is active: `auto` only on hosts without slash commands (ACP, headless); also `always` / `never` |
| `minDiffCoverage` | `0.8` | Minimum coverage for new production files; `false` disables |
| `coverageEnforcement` | `'strict'` | Coverage gate level: `strict` / `warn` / `off` |
| `requireRedReceipt` | `'passive'` | Red-before-green: `passive` records red on the first failure; `always` / `t3-only` require a separate red submit; `never` disables |
| `runBuildBeforeTest` | `true` | Build before running tests |
| `autoFlakyProbe` | `true` | Probe for flakiness when an unrelated test fails for the first time |
| `runAnalyzers` | `true` | Run native static analyzers on the changed files (TS / Go / Rust / Python) |
| `baselineAttribution` | `false` | Opt-in: at `lock_plan`, on a clean tree, record failure signatures of pre-existing regression tests (`existing_regression`); at `submit_unit`, a failure with the same signature whose tests and closure do not overlap the unit's changed paths is listed in `baselineAttributed` instead of failing the unit (the oracle stays `failed`, visible to the assessor). New TDD tests are never attributed |
| `allowRepoWideLeases` | `false` | Whether repo-wide write scopes (`**`, `/*`, `*`) are allowed: `false` makes `lock_plan` / `refine_sketch` reject them; `true` keeps only a non-blocking scope warning (v2.0.12) |
| `archFitnessMode` | `'warn'` | Architecture checks: `warn` / `strict` (blocking) / `off` |
| `nativeToolRestrict` | `true` | Restrict tools for read-only review subagents at creation |
| `enablePreStepGate` | `true` | Stop and command interception before each model step |
| `contextPressureHandoffPct` | `0.7` | Write a handoff checkpoint when context use reaches this ratio |
| `modelOverrides` | none | Per-tier `{ provider, model }` for cross-model review |

Config is pinned per run generation (since v2.0.7): policy keys are snapshotted when a run starts and a config change made mid-run does not affect it — a new config takes effect immediately when no run is active, otherwise only after every run active at that moment has ended; to change policy, start a new run.

## Local Development & CLI

To build and verify from source:

```bash
pnpm install
pnpm run build
pnpm test packages/core  # run only this directory's fast tests; use the path of the package you changed
pnpm test            # default fast tier: inner loop, all correctness and security invariants
pnpm run test:heavy  # full heavy tier (CI and releases run the heavy-a + heavy-b shards instead; use this for the whole tier locally)
pnpm run test:heavy-a  # heavy CI shard a (complement of b; the two shards union to the full heavy tier)
pnpm run test:heavy-b  # heavy CI shard b
pnpm run test:all    # full suite: fast ∪ heavy, item-for-item identical to the pre-tier suite
pnpm run verify      # full verification gate: docs + typecheck + build + test:all + ablation
node packages/cli/lib/bin.js selftest
```

The suite is split into two tiers whose union is the full suite: `fast` is the default inner loop and `heavy` holds the expensive real-scale proofs. CI runs three unconditional parallel jobs — `fast` (which also executes the ablation suite), `heavy-a`, and `heavy-b`; the latter two are complementary shards assigned by a static longest-processing-time-first (LPT) split over the measured per-file cost, and their union is still the full `heavy` tier. The guard recomputes that assignment from the costs and checks it against the true lower bound `max(largest single file, total/2)`. The balance principle is explicit: correctness and security invariants live in the fast tier so a broken build or a security regression is caught in the inner loop, while expensive real-scale proofs live in the heavy tier so they inform releases without taxing every edit. The tier list, shard rule and drift guard are owned by [evals/helpers/test-tiers.ts](./evals/helpers/test-tiers.ts) and [evals/test-tier-integrity.test.ts](./evals/test-tier-integrity.test.ts), with the full contract in [ARCHITECTURE.md](./docs/ARCHITECTURE.md) §8.3.

> ⚠️ Note: bare `pnpm test` is **no longer the full suite** — it runs the `fast` tier only. Use `pnpm run test:all` for everything; scripts and CI must not rely on bare `pnpm test` for full coverage.

The standalone CLI (`packages/cli`) provides `check / status / debt / rollback / selftest / export / migrate / auth-token` for terminal inspection and CI pipelines.

After building, start with `pnpm run demo:core` to see the core workflow end to end. To see how an interrupted run recovers, use `pnpm run demo:crash`. Browse the [example catalog](./examples/README.md) for other scenarios, or run `pnpm run demo:all` for the full set.

To link a local build into an isolated DSH profile:

```bash
dsh --profile berry-dev --from-default-profile headless --dump-default-config > /dev/null
dsh plugin --profile berry-dev add link:"$(pwd)/packages/dsh-host"
```

## Further Reading

- [Architecture Whitepaper](./docs/ARCHITECTURE.md) — state machine, guardrails, verification engines, and optional extensions.
- [UltraCode Protocol Spec](./docs/ULTRACODE_SPEC.md) — preflight discovery, multi-slice execution, and independent auditing.
- [Runnable Examples](./examples/README.md) — end-to-end demonstrations across real project scales.
- [MIT License](./LICENSE)
