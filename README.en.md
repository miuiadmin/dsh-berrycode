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
| Large autonomous delivery | `/berry ultracode <objective>` or `/ultracode <objective>` | Read-only codebase preflight, one-shot clarification, multi-slice execution, and independent audit before closeout |

## Installation (DSH)

Requires **DeepSeek Harness `0.2.x`** and **Node.js `>= 22.19.0`**. Install the prebuilt tarball directly from GitHub Releases—no npm account or local build needed:

```bash
# DeepSeek Harness Desktop app (recommended; includes the single-line progress bar)
dsh plugin --profile desktop add https://github.com/miuiadmin/dsh-berrycode/releases/download/v0.1.16/dsh-berrycode-0.1.16.tgz

# Web profile (includes the single-line progress bar above the input box)
dsh plugin --profile web add https://github.com/miuiadmin/dsh-berrycode/releases/download/v0.1.16/dsh-berrycode-0.1.16.tgz

# Headless or TUI profile
dsh plugin --profile headless add https://github.com/miuiadmin/dsh-berrycode/releases/download/v0.1.16/dsh-berrycode-0.1.16.tgz
```

> For DeepSeek Harness Desktop, launch the app at least once (so `~/.dsh/profiles/desktop` is initialized) with the `dsh` CLI installed, run the `--profile desktop` command above, and **restart DeepSeek Harness Desktop** (or restart `dsh web`).

After restarting, use these slash commands in chat:

- **Start a run**: `/berry <objective>`, `/berry ultracode <objective>` (alias `/ultracode`)
- **Inspect & report**: `/berry status`, `/berry review`, `/berry export`
- **Steer a run**: `/berry assess`, `/berry pause`, `/berry resume`, `/berry amend`
- **Health check**: `/berry selftest` (runs a 12-part protection self-test in seconds)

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

## Local Development & CLI

To build and verify from source:

```bash
pnpm install
pnpm run build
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

The standalone CLI (`packages/cli`) provides `check / status / debt / rollback / selftest / export` for terminal inspection and CI pipelines.

To explore end-to-end runnable showcases across polyglot monorepos, crash recovery, and red-team defense, see [`examples/README.md`](./examples/README.md) or run them all:

```bash
pnpm run demo:all
```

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
