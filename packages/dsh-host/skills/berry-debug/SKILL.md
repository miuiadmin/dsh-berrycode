---
name: berry-debug
description: Triage verification failures across the 3-bucket model (ENV_INFRA, DETERMINISTIC_CODE_DEFECT, SUSPECTED_FLAKE) and safely recover PAUSED or crashed runs.
---

# Berry Debug (Failure Triage & Crash Recovery)

Use this skill when verification fails, a circuit breaker or sentinel halts the run, or a `PAUSED` / crashed run is resumed.

## 1. Three-Bucket Failure Triage

Never treat all failures identically. Follow the deterministic 3-bucket classifier:

1. **`ENV_INFRA`** (`EADDRINUSE`, OOM exit `137`, transient container/network/registry timeout):
   - Auto-heal up to **2** retries **without spending `retry_rung`**.
   - If still unhealthy after 2 heals, the engine emits `INFRA_UNHEALTHY` and transitions to `PAUSED`. Do not mask infra faults by weakening tests or code.
2. **`DETERMINISTIC_CODE_DEFECT`** (real assertion, type, analyzer, diff-guard, or coverage failure):
   - Deduplicated by structured failure signature; escalates strictly **`R1 → R2 → R3`**:
     - **R1**: Diagnose root cause from machine report and fix cleanly within unit scope.
     - **R2**: Dispatch a **fresh isolated subagent** (frontier tier, orthogonal model family when available) seeded with the prewarm pack—drop stale assumptions.
     - **R3**: Circuit breaker trips → run transitions to `PAUSED` and downstream DAG units become `blocked_by_upstream` pending human ruling.
3. **`SUSPECTED_FLAKE`** (non-deterministic failure):
   - Engine executes **2 isolation probes** against changed surface vs. baseline:
     - Touches changed surface → reclassified as **`FLAKY_REGRESSION`** and routed to **R1** to fix the race or state leak.
     - Unrelated pre-existing flake → isolated and logged as tracked debt (hard cap **`<= 3` per run**). Exceeding 3 emits `FLAKY_STORM_EXCEEDED` and transitions to `PAUSED`.

## 2. High-Signal Error Codes

- `ZERO_TESTS_EXECUTED`: Machine report recorded 0 executed tests or skipped cases; fix test discovery/filter—never add `--passWithNoTests`.
- `WORKSPACE_MUTATED_DURING_VERIFY`: Background process mutated files during verification; kill orphan writers before re-submitting.
- `CONTROL_PLANE_TAMPERED` / `SCHEMA_VERSION_TOO_NEW`: Fail-closed `PAUSED`; stop all writes immediately and escalate to the human operator. `CONTROL_PLANE_TAMPERED` refuses `/berry resume` until an offline `berrycode rollback --reanchor` (human TTY; clears the pause) or `/berry abort`.
- `UNCLOSED_RUN_STALL`: Turn stopping occurred twice without a valid `berry_step(close)`; resolve remaining unmet invariants before retrying closeout.

## 3. `PAUSED` & Crash Recovery Procedure

1. **Read `RecoveryBriefing` first** (`<= 1.5KB`, pre-redacted): inspect `runId`, `state`, `activeUnitId`, `crashRef`, `restoredPaths`, `preservedWipPaths`, `lastEventsSummary`, and `redactedLogTail`.
2. **Inspect `refs/berrycode/crash/<run>/<ts>`**: Use read-only git inspection (`git show` / `git diff`) to verify what dirty state was snapshotted versus restored.
   - Never run `git reset --hard` or overwrite `preservedWipPaths` (pre-run human WIP is preserved losslessly).
3. **Who may resume or abort**: every Run records an owner session, persisted in `state.db` plus the `state.db.owner` credential (`0600`, pid + process start time).
   - A host that restarts with the same credential re-adopts its own Run on open and keeps writing it without a resume dance, so a restart alone does not mean "resume required".
   - Another live session cannot `resume` this PAUSED Run (`RUN_LOCKED_BY_OTHER_SESSION`, wall clock resets nothing), but `abort` is the deliberate pause-stuck escape hatch: a new session may abort it, and `/berry start` in that workspace supersedes it. A stale host that lost ownership is fenced out of both.
4. **Resume cleanly**: after a human ruling, `/berry resume` re-takes the lease, runs the A4 `recovery` checkpoint (read-only; escalates to the LLM auditors on tree drift, stale-oracle ripple, `>= 12` units or `>= 2` slices since the last assessment) and only then continues `EXECUTING` or `SCOPING`. `/berry abort` releases it instead; `CONTROL_PLANE_TAMPERED` refuses resume until the human clears it (see §2).
