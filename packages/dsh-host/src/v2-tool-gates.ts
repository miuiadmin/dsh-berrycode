/**
 * BerryCode 2.0 tool-layer gates extracted from tools.ts (Layer 2, M4):
 * - Lock-plan diff-guard on newly authored tests (RT-04)
 * - Claim-unit hygiene & T3 prior-slice A1 gate
 * - Host-config-driven Rung 4 aggregated diff coverage (V2-R06 / V2-R13 / P-10)
 * - Zero-deadlock Red Receipt classification & enforcement (V2-R05 / V2-R16 / P-07 / P-11)
 * - Positive-only C5 firewall track reset (V2-R07 / P-17)
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  C5_POSITIVE_FSM_EVENTS,
  RECALL_PREWARM_MAX_BYTES,
  globMatches,
  normalizePosixPath,
  resetC5FirewallOnPositiveProgress,
  truncateUtf8,
  type BerryErrorCode,
  type LedgerNote,
  type OracleExecutionReceipt,
  type OracleRecord,
  type RunEventType,
  type RunRecord,
  type WorkUnitRecord,
} from '@berrycode/core';
import {
  ControlPlaneTamperedError,
  decodeDiffBytes,
  evaluateAggregatedUnitCoverage,
  runDiffGuard,
  type AggregatedCoverageDecision,
  type SqliteStateStore,
  type UpsertOracleInput,
} from '@berrycode/engines';
import type { DshPluginConfig, DshToolResult } from './dsh-types.js';
import { asStr, type BerrycodeRuntimeState, type SessionRunBinding } from './service.js';
import { classifyOracleForRedReceipt } from './v2-enforcement.js';

const BUILD_MANIFEST_RE = /(?:^|\/)(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod|tsconfig\.json)$/i;

export function resetC5IfPositiveTransition(
  state: BerrycodeRuntimeState,
  runId: string,
  event: RunEventType,
  mode?: string,
  nextEpoch?: number,
): void {
  const isPositive =
    C5_POSITIVE_FSM_EVENTS.has(event) || (event === 'retry_or_advance' && mode === 'advance');
  if (!isPositive) return;
  const cur = state.c5Tracks.get(runId);
  if (cur) state.c5Tracks.set(runId, resetC5FirewallOnPositiveProgress(cur, nextEpoch));
}

/** Lock-time blocking rules: hollow bodies, `.only`, skipped/disabled/placeholder/tautological tests, secrets, dead-code-only assertions. */
const LOCK_BLOCKING_RULES: ReadonlySet<string> = new Set(['EMPTY_TEST_BODY', 'FOCUSED_TEST', 'SECRET_EXPOSURE']);
/** Only the placeholder/disabled half of TEST_SKIP_OR_TAUTOLOGY blocks at lock time; tautological `expect(x).toBe(x)` stays a submit-time finding. */
const PLACEHOLDER_TEST_RE = /skipped test block|disabled xit\/xdescribe block|todo test placeholder|skip\/xfail decorator|Go t\.Skip\(\)|Rust #\[ignore\]/i;

const blocksAtLock = (f: { readonly ruleId: string; readonly message: string }): boolean =>
  LOCK_BLOCKING_RULES.has(f.ruleId) || (f.ruleId === 'TEST_SKIP_OR_TAUTOLOGY' && PLACEHOLDER_TEST_RE.test(f.message));
const DEAD_CODE_TEST_RE = /\b(?:it|test)(?![\w$.])\s*\(/g;
const DEAD_GUARD_RE = /\b(?:if|while)\s*\(\s*(?:false|0n?|!0n?|!true|!1)\s*\)\s*\{/g;
const ASSERTION_RE =
  /\b(?:expect|assert(?:\s*\(|\.\w+\s*\()|should|verify[A-Z]\w*|check[A-Z]\w*|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\()/;

/** Blanks string/template/comment spans so lexical probes never fire inside literals. */
function maskLiterals(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    const next = src[i + 1];
    let end = -1;
    if (ch === '/' && next === '/') end = src.indexOf('\n', i + 2);
    else if (ch === '/' && next === '*') end = src.indexOf('*/', i + 2) < 0 ? -2 : src.indexOf('*/', i + 2) + 2;
    else if (ch === '"' || ch === "'" || ch === '`') {
      for (let j = i + 1; j < src.length; j += 1) {
        if (src[j] === '\\') j += 1;
        else if (src[j] === ch) {
          end = j + 1;
          break;
        }
      }
      if (end === -1) end = -2;
    }
    if (end === -1) {
      out += ch;
      continue;
    }
    if (end === -2) return out;
    out += src.slice(i, end).replace(/[^\n]/g, ' ');
    i = end - 1;
  }
  return out;
}

/** Matching-index of the brace at `open`, or -1. */
function matchBrace(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '{') depth += 1;
    else if (ch === '}' && (depth -= 1) === 0) return i;
  }
  return -1;
}

/** Removes `if (false) {…}` / `if (0) stmt;` blocks (lexical only, no AST) from a masked test body. */
function stripDeadCode(maskedBody: string): string {
  let out = maskedBody;
  DEAD_GUARD_RE.lastIndex = 0;
  for (let guard = DEAD_GUARD_RE.exec(out); guard; guard = DEAD_GUARD_RE.exec(out)) {
    const close = matchBrace(out, guard.index + guard[0].length - 1);
    if (close < 0) break;
    out = `${out.slice(0, guard.index)}${' '.repeat(close + 1 - guard.index)}${out.slice(close + 1)}`;
    DEAD_GUARD_RE.lastIndex = 0;
  }
  return out.replace(/\b(?:if|while)\s*\(\s*(?:false|0n?|!0n?|!true|!1)\s*\)\s*[^;{}]*;/g, '');
}

/**
 * V2-R6 lexical probe (NOT an AST parser): block-bodied `it(…)` / `test(…)` cases whose every assertion sits inside a
 * lexically dead guard (`if (false) {…}`, `if (0) …;`). A body with no assertion at all is already EMPTY_TEST_BODY.
 */
export function findDeadCodeOnlyTests(sourceText: string, filePath: string): readonly { readonly line: number; readonly name: string }[] {
  if (!/\.[cm]?[jt]sx?$/.test(filePath)) return [];
  const masked = maskLiterals(sourceText);
  const lineStarts = [0];
  for (let i = 0; i < sourceText.length; i += 1) if (sourceText[i] === '\n') lineStarts.push(i + 1);
  const toLine = (off: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const out: { line: number; name: string }[] = [];
  for (const m of masked.matchAll(DEAD_CODE_TEST_RE)) {
    const start = m.index ?? 0;
    if (start > 0 && /[\w$.]/.test(masked[start - 1]!)) continue;
    const callParen = masked.indexOf('(', start + m[0].length - 1);
    const open = masked.indexOf('{', callParen);
    if (callParen < 0 || open < 0) continue;
    // A `)` closing the call before any `{` means an expression-bodied arrow: nothing to strip.
    let depth = 0;
    let expressionBodied = false;
    for (let i = callParen; i < open; i += 1) {
      if (masked[i] === '(') depth += 1;
      else if (masked[i] === ')' && (depth -= 1) === 0) {
        expressionBodied = true;
        break;
      }
    }
    if (expressionBodied) continue;
    const close = matchBrace(masked, open);
    if (close < 0) continue;
    const body = masked.slice(open + 1, close);
    if (ASSERTION_RE.test(body) && !ASSERTION_RE.test(stripDeadCode(body))) {
      const name = /(['"])(.*?)\1/.exec(sourceText.slice(callParen + 1, open))?.[2] ?? 'unnamed';
      out.push({ line: toLine(start), name });
    }
  }
  return out;
}

export function validateLockPlanTestsWithDiffGuard(
  repoRoot: string,
  oracles: readonly UpsertOracleInput[],
  baseFiles: ReadonlySet<string> | null,
): string | null {
  const newTests = new Set<string>();
  for (const o of oracles) {
    if (o.kind !== 'unit' && o.kind !== 'integration') continue;
    for (const lp of o.lockedTestPaths ?? []) {
      const norm = normalizePosixPath(lp);
      if (!baseFiles || !baseFiles.has(norm)) newTests.add(norm);
    }
  }
  if (newTests.size === 0) return null;
  const parts: string[] = [];
  const deadCode: string[] = [];
  for (const rel of newTests) {
    const full = resolve(repoRoot, rel);
    if (!existsSync(full)) continue;
    try {
      if (!lstatSync(full).isFile()) continue;
      const text = decodeDiffBytes(readFileSync(full));
      if (!text) continue;
      for (const dead of findDeadCodeOnlyTests(text, rel)) deadCode.push(`HOLLOW_TEST@${rel}:${dead.line} Test "${dead.name}" only asserts inside dead code.`);
      const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
      parts.push(
        `diff --git a/${rel} b/${rel}\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`,
      );
    } catch {
      // ignore unreadable file
    }
  }
  if (parts.length === 0) return null;
  const dg = parts.length > 0 ? runDiffGuard({ repoRoot, changedPaths: [...newTests], diffText: parts.join('\n') }) : null;
  const blocking = [
    ...(dg?.findings ?? []).filter(blocksAtLock).map((f) => `${f.ruleId}@${f.path}:${f.line ?? 0} ${f.message}`),
    ...deadCode,
  ];
  if (blocking.length === 0) return null;
  return `lock_plan rejected hollow/invalid test files: ${blocking.join('; ')}`;
}

export function validateClaimUnitHygiene(
  run: RunRecord,
  units: readonly WorkUnitRecord[],
  unit: WorkUnitRecord,
): string | null {
  if (unit.kind === 'slice') {
    return `Unit ${unit.unitId} is a slice container; claim an atomic task unit instead`;
  }
  if (unit.status === 'sketch' || unit.status === 'retired' || unit.status === 'blocked_by_upstream') {
    return `Unit ${unit.unitId} has status "${unit.status}" and cannot be claimed`;
  }
  if (run.tier >= 3 && unit.parentId) {
    const mySlice = units.find((u) => u.unitId === unit.parentId && u.kind === 'slice');
    if (mySlice) {
      const blockingSlice = units.find(
        (u) =>
          u.kind === 'slice' &&
          u.unitId !== mySlice.unitId &&
          u.status === 'verifying' &&
          (u.seq < mySlice.seq || (u.seq === mySlice.seq && u.wave < mySlice.wave)),
      );
      if (blockingSlice) {
        return `Preceding slice ${blockingSlice.unitId} is awaiting A1 slice_closeout assessment before claiming ${unit.unitId}`;
      }
    }
  }
  return null;
}

export function hasUnitTargetStub(
  workspaceRoot: string,
  unit: WorkUnitRecord,
  oracles: readonly OracleRecord[],
): boolean {
  const hasUnproven = oracles.some(
    (o) => o.proofStatus !== 'retired' && o.provenEpoch === null && o.reqIds.some((id) => unit.reqIds.includes(id)),
  );
  if (!hasUnproven) return false;
  return unit.allowedWriteGlobs.some((g) => {
    const n = g.replace(/^(?:\.\/)+/, '');
    const i = n.search(/[*?[{}]/);
    const base = (i < 0 ? n : n.slice(0, i)).replace(/\/+$/, '');
    return existsSync(resolve(workspaceRoot, base || '.'));
  });
}

export function collectShadowCheckDirs(lockedTestPaths: readonly string[]): readonly string[] {
  const dirs = new Set<string>();
  for (const p of lockedTestPaths) {
    const d = dirname(normalizePosixPath(p));
    if (d && d !== '.') dirs.add(d);
  }
  return [...dirs];
}

export function unitDependsOnWave0Setup(unit: WorkUnitRecord, allUnits: readonly WorkUnitRecord[]): boolean {
  const byId = new Map(allUnits.map((u) => [u.unitId, u]));
  const visited = new Set<string>();
  const queue = [...unit.dependsOn];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const dep = byId.get(id);
    if (!dep) continue;
    if (dep.wave === 0 && dep.allowedWriteGlobs.some((g) => BUILD_MANIFEST_RE.test(g))) {
      return true;
    }
    for (const next of dep.dependsOn) queue.push(next);
  }
  return false;
}

export function evaluateHostRung4Coverage(input: {
  readonly config: DshPluginConfig | undefined;
  readonly receipts: readonly OracleExecutionReceipt[];
  readonly unit: WorkUnitRecord;
  readonly changedPaths: readonly string[];
  readonly baseFiles: ReadonlySet<string> | null;
  readonly diffText: string;
}): AggregatedCoverageDecision {
  const minCovCfg = input.config?.minDiffCoverage;
  const enforcementCfg = input.config?.coverageEnforcement ?? 'strict';
  if (minCovCfg === false || enforcementCfg === 'off') {
    return { ok: true, enforcement: 'off', exempted: true, degradedReason: 'coverage_disabled_by_config' };
  }
  const minDiffCoverage = typeof minCovCfg === 'number' && Number.isFinite(minCovCfg) ? minCovCfg : 0.8;
  const globs = input.unit.allowedWriteGlobs.map((g) => g.replace(/^(?:\.\/)+/, ''));
  const scopedChanged =
    globs.length > 0
      ? input.changedPaths.filter((p) => globs.some((g) => globMatches(g, normalizePosixPath(p))))
      : input.changedPaths;
  const newProdPaths = new Set(
    scopedChanged.filter((p) => input.baseFiles !== null && !input.baseFiles.has(normalizePosixPath(p))),
  );
  return evaluateAggregatedUnitCoverage({
    receipts: input.receipts,
    changedProdPaths: scopedChanged,
    newProdPaths,
    diffText: input.diffText,
    wave: input.unit.wave,
    minDiffCoverage,
    enforcement: enforcementCfg,
  });
}

export function checkHostRedReceiptRequirement(input: {
  readonly config: DshPluginConfig | undefined;
  readonly tier: number;
  readonly unit: WorkUnitRecord;
  readonly oracle: OracleRecord;
  readonly lockedTestPaths: readonly string[];
  readonly redReceiptSha: string | null;
  readonly baseFiles: ReadonlySet<string> | null;
  readonly preRunWip: ReadonlySet<string>;
  readonly allUnits: readonly WorkUnitRecord[];
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const mode = input.config?.requireRedReceipt ?? 'passive';
  if (mode === 'passive' || mode === 'never' || (mode === 't3-only' && input.tier < 3)) return { ok: true };
  if (input.oracle.mode === 'characterization') return { ok: true };
  const cls = classifyOracleForRedReceipt({
    kind: input.oracle.kind,
    wave: input.unit.wave,
    lockedTestPaths: input.lockedTestPaths,
    baseFiles: input.baseFiles,
    preRunWip: input.preRunWip,
  });
  if (cls !== 'new_behavioral') return { ok: true };
  // A `deferred:wave0_setup` marker (written at lock_plan, re-run at claim_unit) or a real red satisfies the gate.
  if (input.redReceiptSha !== null && input.redReceiptSha.length > 0) return { ok: true };
  return {
    ok: false,
    reason: `Red Receipt required for new behavioral oracle ${input.oracle.oracleId} (observe failing red test or deferred:missing_symbol before passing green)`,
  };
}

/** V2-R11: the 1,536 B recall cap is the shared `RECALL_PREWARM_MAX_BYTES` from @berrycode/core. */
export const RECALL_CAP_BYTES = RECALL_PREWARM_MAX_BYTES;
const RECALL_FALLBACK_TOKENS = 16;
const RECALL_FALLBACK_MIN_TOKEN = 2;

/** Plain word tokens for the degraded scan: split on every non letter/mark/number code point, so no FTS/SQL operator survives. */
export function recallWordTokens(query: string): readonly string[] {
  return [
    ...new Set(
      query
        .slice(0, 4096)
        .split(/[^\p{L}\p{M}\p{N}]+/u)
        .map((t) => t.toLowerCase())
        .filter((t) => t.length >= RECALL_FALLBACK_MIN_TOKEN),
    ),
  ].slice(0, RECALL_FALLBACK_TOKENS);
}

/**
 * V2-R6: `searchLedgerNotes` (FTS5 MATCH, parameter-bound, sanitised) with a defence-in-depth fallback: any non-tamper
 * store error (FTS5 syntax / schema drift) degrades to a bounded plain substring scan over `listLedgerNotes` and the
 * result is flagged `degraded`. Control-plane tampering is never swallowed — it keeps failing closed.
 */
export function searchLedgerWithFallback(
  store: SqliteStateStore,
  query: string,
  scopePath: string | undefined,
  limitBytes: number,
  workspaceRoot: string,
): { readonly notes: readonly LedgerNote[]; readonly degraded: 'fts_unavailable_like_scan' | null } {
  try {
    return { notes: store.searchLedgerNotes(query, scopePath, limitBytes, workspaceRoot), degraded: null };
  } catch (err) {
    if (err instanceof ControlPlaneTamperedError) throw err;
  }
  const tokens = recallWordTokens(query);
  const scope = (scopePath ?? '').replace(/\/+$/, '');
  const notes: LedgerNote[] = [];
  let used = 0;
  for (const note of store.listLedgerNotes(workspaceRoot)) {
    if (scope && note.scopePath !== scope && !note.scopePath.startsWith(`${scope}/`)) continue;
    const hay = `${note.title}\n${note.summary}\n${note.scopePath}`.toLowerCase();
    if (!tokens.some((t) => hay.includes(t))) continue;
    const size = Buffer.byteLength(JSON.stringify(note), 'utf8');
    if (used + size > limitBytes) break;
    notes.push(note);
    used += size;
  }
  return { notes, degraded: 'fts_unavailable_like_scan' };
}

export function executeRecallAction(
  args: Record<string, unknown>,
  rc: { readonly run: RunRecord; readonly store: SqliteStateStore; readonly binding: SessionRunBinding },
  state: BerrycodeRuntimeState,
  deps: {
    readonly okRes: (d: Record<string, unknown>) => DshToolResult;
    readonly errRes: (code: BerryErrorCode, detail: string) => DshToolResult;
    readonly inspectLocFile: (ws: string, scopePath: string) => { ok: true; loc: number } | { ok: false; reason: string };
    readonly logEv: (s: SqliteStateStore, id: string, k: string, p: Record<string, unknown>) => void;
  },
): DshToolResult {
  const { run, store, binding } = rc;
  if (run.tier < 3) return deps.errRes('GUARD_BLOCKED', 'berry_recall is only available for T3 UltraCode runs');
  const action = asStr(args.action);
  if (action === 'search') {
    const query = asStr(args.query);
    const scopePath = asStr(args.scopePath) || undefined;
    const rawMax = typeof args.maxBytes === 'number' && args.maxBytes > 0 ? Math.floor(args.maxBytes) : RECALL_CAP_BYTES;
    const limitBytes = Math.min(rawMax, RECALL_CAP_BYTES);
    let found: { readonly notes: readonly LedgerNote[]; readonly degraded: 'fts_unavailable_like_scan' | null };
    try {
      found = searchLedgerWithFallback(store, query, scopePath, limitBytes, binding.workspaceRoot);
    } catch (err) {
      // CONTROL_PLANE_TAMPERED keeps failing closed (rethrown); any other store failure is a bounded tool error, never a thrown 500.
      if (err instanceof ControlPlaneTamperedError) throw err;
      return deps.errRes('GUARD_BLOCKED', `ledger search failed: ${(err as Error).message}`);
    }
    return deps.okRes({ action, query, limitBytes, notes: found.notes, ...(found.degraded ? { degraded: found.degraded } : {}) });
  }
  if (action === 'record_debt') {
    const scopePath = asStr(args.scopePath);
    const title = asStr(args.title);
    const summary = truncateUtf8(asStr(args.summary), 400);
    const ceiling = asStr(args.ceiling);
    const upgradePlan = asStr(args.upgradePlan);
    if (!scopePath || !title || !summary || !ceiling || !upgradePlan) {
      return deps.errRes('GUARD_BLOCKED', 'record_debt requires scopePath, title, summary, ceiling, and upgradePlan');
    }
    const note: LedgerNote = {
      noteId: `debt-${randomUUID().slice(0, 8)}`,
      kind: 'debt',
      scopePath,
      title,
      summary,
      ceiling,
      dueAt: typeof args.dueAt === 'number' ? args.dueAt : null,
      maxFileLoc: typeof args.maxFileLoc === 'number' ? args.maxFileLoc : null,
      upgradePlan,
      status: 'active',
    };
    store.upsertLedgerNote(binding.workspaceRoot, note);
    deps.logEv(store, run.runId, 'checkpoint', { action, noteId: note.noteId, scopePath, title });
    return deps.okRes({ action, noteId: note.noteId, kind: note.kind, scopePath, title, ceiling, dueAt: note.dueAt, maxFileLoc: note.maxFileLoc, upgradePlan });
  }
  if (action === 'retire_debt') {
    return executeRetireDebt(args, rc, state, deps);
  }
  return deps.errRes('GUARD_BLOCKED', `Unknown berry_recall action: ${action}`);
}

function executeRetireDebt(
  args: Record<string, unknown>,
  rc: { readonly run: RunRecord; readonly store: SqliteStateStore; readonly binding: SessionRunBinding },
  state: BerrycodeRuntimeState,
  deps: {
    readonly okRes: (d: Record<string, unknown>) => DshToolResult;
    readonly errRes: (code: BerryErrorCode, detail: string) => DshToolResult;
    readonly inspectLocFile: (ws: string, scopePath: string) => { ok: true; loc: number } | { ok: false; reason: string };
    readonly logEv: (s: SqliteStateStore, id: string, k: string, p: Record<string, unknown>) => void;
  },
): DshToolResult {
  const { run, store, binding } = rc;
  const noteId = asStr(args.noteId);
  if (!noteId) return deps.errRes('GUARD_BLOCKED', 'retire_debt requires noteId');
  const note = store.listLedgerNotes(binding.workspaceRoot, 'debt').find((n) => n.noteId === noteId);
  if (!note) return deps.errRes('GUARD_BLOCKED', `Debt note ${noteId} not found`);
  if (note.maxFileLoc != null) {
    const locCheck = deps.inspectLocFile(binding.workspaceRoot, note.scopePath);
    if (!locCheck.ok) return deps.errRes('GUARD_BLOCKED', `Debt ${noteId} invalid scopePath (${locCheck.reason}): ${note.scopePath}`);
    if (locCheck.loc > note.maxFileLoc) {
      return deps.errRes('GUARD_BLOCKED', `Debt ${noteId} still exceeds maxFileLoc (${locCheck.loc} > ${note.maxFileLoc}) at ${note.scopePath}`);
    }
  }
  const needsHumanAuth = note.dueAt != null || note.noteId.startsWith('flake-') || (note.status === 'upgrade_due' && note.maxFileLoc == null);
  if (needsHumanAuth && !state.consumeHumanDebtRetireToken(run.runId, noteId)) {
    return deps.errRes('GUARD_BLOCKED', `Retiring debt ${noteId} requires human authorization via /berry retire-debt ${noteId}`);
  }
  store.upsertLedgerNote(binding.workspaceRoot, { ...note, status: 'retired' });
  deps.logEv(store, run.runId, 'checkpoint', { action: 'retire_debt', noteId: note.noteId, scopePath: note.scopePath, status: 'retired' });
  return deps.okRes({ action: 'retire_debt', noteId: note.noteId, status: 'retired', scopePath: note.scopePath });
}
