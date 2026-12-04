---
name: berry-review
description: Run VERIFYING checkpoints and T3 host-authoritative assessments via berry_step(action='assess') with 4-proof attestation, handle remediation, and enforce closeout invariants.
---

# Berry Review (`VERIFYING` & Assessment)

Use this skill during `VERIFYING`, at T3 UltraCode assessment checkpoints, and before closing any T2/T3 run.

## 1. Host-Authoritative Assessment (`berry_step(action='assess')`)

Always call `berry_step(action='assess', checkpoint)`. The host directly invokes the authoritative read-only `ultracode-progress-assessment` workflow via `workflowEngine.start()` with SQLite truth injected.

- **Never substitute the generic `workflow` tool**: Model-authored workflow runs are never accepted as UltraCode assessment receipts.
- **Mandatory Synchronous LLM Checkpoints** (Layer 1 deterministic bundle + 2 orthogonal read-only auditors: `requirement-100pct-auditor` & `evidence-architecture-examiner`):
  - **A1 (`slice_closeout`)**: Required after all tasks in a slice pass, before marking the slice `done` or refining the next sketch slice.
  - **A5 (`manual`)**: Triggered by human `/berry assess`.
  - **A6 (`final_100pct`)**: Mandatory hard gate before closing a T3 run (`outcome = 'completed'`).
- **Deterministic-First Checkpoints** (`<50ms` 0-token SQLite+Git gate; auto-escalates to LLM on `stale_by_ripple`, drift, anomalies, or `>= 12` units without LLM audit):
  - **A2 (`periodic`)** every `N` done units (default 4), **A3 (`amendment`)** after `/berry amend`, **A4 (`recovery`)** after crash/resume.

## 2. Four-Proof Anti-Shell Attestation (`AttestationEnvelope`)

Every LLM assessment must pass all 4 host proofs (a P1/P2/P4 failure returns `SHELL_WORKFLOW_REJECTED`; P3 overrides the verdict):

1. **P1 (Read-Only Subagent Count)**: `>= 2` real read-only auditors ran with zero write violations.
2. **P2 (Real Evidence Reads)**: Auditors invoked actual read/search tools (`read`/`grep`/`glob`) against repository files.
3. **P3 (SQLite Truth Override)**: `verifyAssessmentTruth` checks 100% coverage of active `REQ`/`EDGE`/`CLAR`, all bound Oracles `proven` with `proven_epoch >= dirty_epoch`, and zero `planMandatedDefects` / `remediationTasks`.
   - On any gap the host overrides a declared verdict to `REMEDIATION_REQUIRED`; only a declared `PAUSE_FOR_HUMAN` is kept as-is. Overriding is a verdict change, never a `SHELL_WORKFLOW_REJECTED`.
   - Rung 3 closure is relocked only by a successful build-then-test run, and only for `dist/`/`build/`/`out/` (or `.gitignore`d) `UNRESOLVED:` specs; other `UNRESOLVED:` entries stay blocking.
4. **P4 (Disk `file:line` & `evidenceSymbol` Verification)**: Every `VERIFIED_100` `evidenceRef` points to an existing file and valid line number on disk, with a mandatory non-keyword literal `evidenceSymbol` (`>= 4` chars) present within `±3` lines of `evidenceRef`.

## 3. Remediation & Closeout Gate

- **Scope Freeze on Remediation**: When `verdict === 'REMEDIATION_REQUIRED'`, fix only the reported blocking gaps without introducing regressions or unrelated refactors. Reaching `maxRemediationRounds` (default 3) or repeating an identical `gapSignature` pauses the run (`REMEDIATION_LIMIT_REACHED`).
- **Persist Rulings & Debt**: Record architectural rulings with `berry_step(action='record_ruling')` and tracked debt with `berry_recall(action='record_debt')`.
- **Close Only When 100% Green**: Call `berry_step(action='close', finalSummary)` only when:
  1. All 5 invariants (I1–I5) pass: 100% active `REQ`/`EDGE`/`CLAR` bound to `done` units and fresh `proven` Oracles, zero pending amendments, clean firewall/diff/analyzers.
  2. For T3: `ultracode_clarified === 1`, `last_assess_epoch >= workspace_tree_epoch`, and `last_assess_verdict === 'READY_FOR_100PCT_CLOSEOUT'` backed by passing 4-proof attestation.
- Never call `update_goal(complete)` until `berry_step(action='close')` succeeds (`tools/pre-execute` denies premature completion).
