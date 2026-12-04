---
name: berry-scope
description: "Scope T2/T3 runs during SCOPING: run tiered preflight and receipt-backed clarification, Wave 0 + slice/task + behavioral oracle decomposition, and lock_plan."
---

# Berry Scope (`SCOPING` Phase)

Use this skill whenever an active BerryCode run is in `SCOPING` (initial T2/T3 planning, refining a sketch slice, or re-scoping after a human `/berry amend`).

## 1. Preflight & Tiered Clarification

For an initial plan or a new human-approved objective revision, call `berry_plan(action='preflight')` before locking. Resolve facts from relevant source, tests, and current specs (follow Curia status and supersession links). Do not ask about reversible choices that do not change the deliverable.

- **T2**: Do the read-only check yourself; don't start another workflow or agent. Pass `evidence: string[]` (1–8 brief, relevant references) and `blockingQuestions: []` when nothing is blocked, or supply the blocking questions. Each question has `{id, header, question, options: [{id, label, description}], recommendedOptionId}`. Ask only about decisions affecting scope, compatibility, data, or acceptance. At most 1 round and 2 questions; if over capacity, ask the user to narrow the goal or explicitly choose UltraCode. Do not drop questions or upgrade the tier yourself.
- **T3**: Call preflight without caller-supplied questions. The host runs its read-only `ultracode-preflight-discovery`. Default to 0 or 1 round; only a verified choice can unlock a dependent follow-up. The host allows at most 3 rounds and 8 issued questions per revision.

Follow `clarification.status` from the tool result:

- **`awaiting`**: If the result's `canAskUser` is true, pass `clarification.nativeRequest` verbatim as the arguments to `ask_user_question`. Do not rename, relabel, reorder, or otherwise change any descriptor. If false, show the questions in your reply with their IDs, option IDs, one-line consequences and recommendations; include the returned `clarification.textReplyExample` with its actual token (format: `berry reply <token> Q1=A`). End the turn and wait for one standalone user reply; do not poll or block the current request. The example is not a selection. An unanswered or skipped question, a permission prompt, or a recommendation is not authorization; stay in `SCOPING`.
- **`record`**: Call `berry_plan(action='record_clarification')` **without `items`**. Do the same after verified replies; the host issues the next round or closes clarification without asking again if no questions remain.
- **`blocked`**: Explain the returned reason and unresolved question IDs. Do not lock the plan or start implementation.
- **`closed`**: Reference the returned `clarityReqIds` in work units and behavioral oracles as applicable. Only the host creates `CLAR`; don’t manually add or rewrite these requirements in planning calls.

## 2. Decomposition & Plan Lock (T2 & T3)

1. **Wave 0 first**: Place shared contracts, types, schemas, and cross-slice interfaces in acyclic `wave = 0` units before Wave 1+ implementation units.
2. **Vertical slices & atomic tasks**:
   - Break work into ordered `slice` and `task` units with tight `allowedWriteGlobs` (governance/prompt files never), explicit `reqIds`, and acyclic `dependsOn`.
   - Distant slices may remain `is_sketch = 1` with static `reqIds`; later refine them via `berry_plan(action='refine_sketch')` ensuring `refinedReqIds ⊇ sketchReqIds` (which also compiles the frozen L1 Living Reuse Catalog).
3. **Behavioral Oracles (Mandatory)**:
   - Bind every non-doc/non-config active `REQ`, `EDGE`, and `CLAR` to `>= 1` behavioral Oracle (`unit` or `integration`) and `>= 1` work unit.
   - Specify strict `argv` (no `node -e`, `sh -c`, or `--passWithNoTests`) and explicit `lockedTestPaths` so the host freezes the transitive test closure hashes at lock time.
   - An unresolvable specifier is frozen as `UNRESOLVED:` and blocks Rung 3; after a successful build-then-test, only `dist/`/`build/`/`out/` (or `.gitignore`d) build outputs are re-locked. Never plan on adding `src/`/`tests/` files to resolve one.
   - Define Non-Goals (`NG`) with `forbiddenGlobs` to enforce write isolation.
4. **Lock the plan**: Call `berry_plan(action='lock_plan')` to transition `SCOPING -> EXECUTING`. The lock persists in `state.db`, so a host restart is covered by the owner credential (`state.db.owner`) and needs no resume; only a paused/tampered Run does.

## 3. Hard Guardrails

- **Never self-call `amend`**: `berry_plan(action='amend')` requires a human-issued one-time memory token from `/berry amend`. Model self-calls are rejected with `GUARD_BLOCKED`.
- **No repo-wide write globs (`REPO_WIDE_WRITE_SCOPE`)**: Broad globs (`**`, `/*`, `*`) in `allowedWriteGlobs` are rejected by default at `lock_plan` / `refine_sketch`; keep write leases tight.
- **Explicit pause/cancel**: Use `berry_step(cancel|pause)` (`action='cancel'` or `action='pause'`) if the run must be paused or cancelled cleanly. The own session may resume it; another session only gets the pause-stuck `abort` escape hatch.
- **Zero silent scope drops**: Never waive, omit, or weaken active `REQ`/`EDGE`/`CLAR` items to make locking easier.
- **No direct workflow substitution**: Always use `berry_plan(action='preflight')` rather than authoring ad-hoc discovery workflows.
