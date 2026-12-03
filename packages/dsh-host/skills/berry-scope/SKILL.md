---
name: berry-scope
description: "Scope T2/T3 runs during SCOPING: run host-authoritative preflight discovery, single-shot clarification, Wave 0 + slice/task + behavioral oracle decomposition, and lock_plan."
---

# Berry Scope (`SCOPING` Phase)

Use this skill whenever an active BerryCode run is in `SCOPING` (initial T2/T3 planning, refining a sketch slice, or re-scoping after a human `/berry amend`).

## 1. T3 UltraCode Discovery & Single-Shot Clarification

1. **Run preflight first**: Call `berry_plan(action='preflight')`.
   - The host directly invokes the authoritative read-only `ultracode-preflight-discovery` workflow (`codebase-mapper`, `requirement-decomposer`, `ambiguity-triager`).
   - Do not ask shallow upfront questions before preflight completes.
2. **Ask at most 1 blocking round**:
   - Auto-decide anything answerable from the codebase or active specs (following Curia headers and `Superseded-by:` chains).
   - If `blockingQuestions` is empty, ask **0** questions and move straight to `record_clarification`.
   - If `blockingQuestions` is non-empty (`<= 8` items), ask **1** consolidated structured round (prefer native `ask_user_question` with `multi_select`; include a `(Recommended)` option and one-line trade-off per question).
3. **Lock rulings**: Call `berry_plan(action='record_clarification')` to persist `CLAR-*` requirements (and `autoResolvedDecisions` as `ruling_precedent`) and set `ultracode_clarified = 1`.

## 2. Decomposition & Plan Lock (T2 & T3)

1. **Wave 0 first**: Place shared contracts, types, schemas, and cross-slice interfaces in acyclic `wave = 0` units before Wave 1+ implementation units.
2. **Vertical slices & atomic tasks**:
   - Break work into ordered `slice` and `task` units with tight `allowedWriteGlobs`, explicit `reqIds`, and acyclic `dependsOn`.
   - Distant slices may remain `is_sketch = 1` with static `reqIds`; later refine them via `berry_plan(action='refine_sketch')` ensuring `refinedReqIds ⊇ sketchReqIds` (which also compiles the frozen L1 Living Reuse Catalog).
3. **Behavioral Oracles (Mandatory)**:
   - Bind every non-doc/non-config active `REQ`, `EDGE`, and `CLAR` to `>= 1` behavioral Oracle (`unit` or `integration`) and `>= 1` work unit.
   - Specify strict `argv` (no `node -e`, `sh -c`, or `--passWithNoTests`) and explicit `lockedTestPaths` so the host freezes the transitive test closure hashes at lock time.
   - Define Non-Goals (`NG`) with `forbiddenGlobs` to enforce write isolation.
4. **Lock the plan**: Call `berry_plan(action='lock_plan')` to transition `SCOPING -> EXECUTING`.

## 3. Hard Guardrails

- **Never self-call `amend`**: `berry_plan(action='amend')` requires a human-issued one-time memory token from `/berry amend`. Model self-calls are rejected with `GUARD_BLOCKED`.
- **No repo-wide write globs (`REPO_WIDE_WRITE_SCOPE`)**: Broad globs (`**`, `/*`, `*`) in `allowedWriteGlobs` are rejected by default at `lock_plan` / `refine_sketch`; keep write leases tight.
- **Explicit pause/cancel**: Use `berry_step(cancel|pause)` (`action='cancel'` or `action='pause'`) if the run must be paused or cancelled cleanly.
- **Zero silent scope drops**: Never waive, omit, or weaken active `REQ`/`EDGE`/`CLAR` items to make locking easier.
- **No direct workflow substitution**: Always use `berry_plan(action='preflight')` rather than authoring ad-hoc discovery workflows.
