---
name: berry-execute
description: Execute one atomic work unit during EXECUTING under R1-R4 firewall guardrails, passive Red-Green behavioral testing, anti-slop hygiene, and submit_unit verification.
---

# Berry Execute (`EXECUTING` Phase)

Use this skill during `EXECUTING` to implement and verify one atomic `work_unit` at a time.

## 1. Atomic Unit Workflow

1. **Claim exactly one unit**: Call `berry_step(action='claim_unit', unitId)` for a `pending` unit whose `dependsOn` are all `done`.
2. **Load scope & reuse context**:
   - Check the unit's `allowedWriteGlobs`, bound `REQ`/`EDGE`/`CLAR` statements, and bound Oracles.
   - Reuse existing shared primitives from the L1 Living Reuse Catalog or prewarm pack; in T3, use `berry_recall(action='search')` before inventing new helpers.
3. **Write failing behavioral test first (Passive Red Receipt)**:
   - Author or extend the unit's `unit`/`integration` behavioral test; `red_receipt_sha` is recorded passively during `submit_unit` oracle runs on first non-syntax failure (manual `bash` runs do not record it; there is no separate manual red-receipt action).
   - Default `requireRedReceipt: 'passive'` permits green-first submissions; strict Red-before-Green enforcement requires `requireRedReceipt: 'always'` or `'t3-only'` (pure static/config/refactor/Wave 0 type-only units are exempt).
4. **Implement clean production code**:
   - Stay strictly inside `allowedWriteGlobs` and implement the minimal, cohesive change satisfying the bound requirements.
5. **Submit for 5-Rung verification**:
   - Ensure zero write-capable background jobs or subagents remain running (`BACKGROUND_JOB_ACTIVE` blocks submission).
   - Call `berry_step(action='submit_unit', unitId, summary)`. The host freezes `candidateTreeDigest` and runs Rung 1 (`diff-guard`) → Rung 2 (native analyzers) → Rung 3 (closure-verified in-place Oracles with machine report) → Rung 4 (V8/LCOV coverage `>= 80%` & `dep_index` backfill) → commit.
   - Rung 3 closure is strict: an unresolved `UNRESOLVED:` specifier, or a newly resolvable one outside `dist/` `build/` `out/` (or `.gitignore`d build output), fails `FIREWALL_BLOCKED`. Only a successful build-then-test relock may drop a build-output `UNRESOLVED:` entry; it never vouches for `src/`/`tests/` additions.

## 2. Hard Write-Time Guardrails (R1–R4)

Enforced before every write and reconciled unconditionally after every non-read-only tool call (even when a tool errors; violations roll back with `FIREWALL_BLOCKED`):

- **R1 (Control Plane & Secrets)**: Never read or write `$DSH_HOME/berrycode/**`, `~/.ssh/**`, `~/.aws/**`, `~/.oppo-agent/**`, `*USER-TOKEN.txt`, or `**/.env*`.
  - **R1 Governance (R13)**: Governance/prompt files (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`, `SKILL.md`, `.agents/**`, `.berrycode/**`, `.dsh/**`, `.claude/**`, `.cursor/**`, `.github/copilot-instructions.md`) are rejected by the `write` tool **and by shell writes** (redirection targets, `cp`/`mv`/`tee`/`ln`/`rm`/`install`/`dd` destinations), matched case-insensitively after folding `..`. The only exception is `.agents/notes/**` (with write-note). If a unit needs a governance edit, say so and let the human do it outside the run.
- **R2 (Lease & Non-Goal Boundaries)**: Never write outside `allowedWriteGlobs`, into `NG` `forbiddenGlobs`, through symlink escapes, or into nested git submodules. The owner lease does not bound step length (owner-identity renewal), but staleness beyond `MAX_LEASE_MS` still fails `RUN_LOCKED_BY_OTHER_SESSION`; if a step is that long, stop and let the host renew the lease.
- **R3 (Destructive & Obfuscated Ops)**: No irreversible DB/FS destruction, obfuscated shell pipelines (e.g. `base64 -d | sh`), or dangerous newly created scripts.
- **R4 (Locked Test Closure & Hard Links)**: Never modify locked test files, their transitive test harness closure (`package.json`, `tsconfig*.json`, test configs, `setupFiles`, `conftest.py`, helpers, runner entries), or create hard links (`nlink !== 1`).

## 3. Anti-Slop Code Discipline (Rung 1 Diff Guard)

- Zero empty `catch` blocks; handle or propagate errors explicitly.
- Zero unjustified `as any` or `@ts-ignore` / `@ts-expect-error` suppressions.
- Zero production test-sniffing backdoors (`VITEST`, `JEST`, `NODE_ENV`, `process.argv`, `import.meta.vitest`, `globalThis.expect`, `process.exit(0)`).
- Zero skipped or tautological tests (`xit`, `it.todo`, `xfail`, `t.Skip`, `#[ignore]`), net-deleted security checks, or hardcoded secret/token prefixes.
