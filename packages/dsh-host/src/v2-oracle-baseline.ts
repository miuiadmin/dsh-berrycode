/**
 * BerryCode 2.0 oracle baseline handling (V2-R05 / V2-R16):
 * - `mode: 'characterization'`: at lock_plan the oracle is run silently on the clean baseline; it must be green with
 *   real assertions, then it is R4-locked immediately (`redReceiptSha = 'characterization:<sha>'`).
 * - `deferred:wave0_setup`: new behavioral oracles whose unit depends on a Wave 0 setup unit cannot go red before the
 *   setup lands, so lock_plan writes the marker and claim_unit re-runs them silently to record the real red.
 *
 * The mode is persisted in the existing `red_receipt_sha` column (prefix `characterization:`), no new column.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isDocOrConfigGlob,
  normalizePosixPath,
  sha256Hex,
  type OracleExecutionReceipt,
  type OracleRecord,
  type TimeoutTier,
  type WorkUnitRecord,
} from '@berrycode/core';
import {
  findEmptyTestBodiesInSource,
  listDirtyPaths,
  runOracleInPlace,
  type SqliteStateStore,
  type UpsertOracleInput,
} from '@berrycode/engines';
import { listBaseCommitFiles } from './bridges/firewall-post-exec.js';
import type { DshPluginConfig } from './dsh-types.js';
import { classifyOracleForRedReceipt } from './v2-enforcement.js';
import { unitDependsOnWave0Setup } from './v2-tool-gates.js';

export const CHARACTERIZATION_PREFIX = 'characterization:';
export const DEFERRED_WAVE0_SETUP = 'deferred:wave0_setup';
const SYNTAX_ERR_RE = /\b(?:SyntaxError|IndentationError|TS\d{4}|Cannot find module)\b/i;

const isBehavioral = (o: { readonly kind: string }): boolean => o.kind === 'unit' || o.kind === 'integration';

function runSilently(
  repoRoot: string,
  o: UpsertOracleInput,
  closure: Readonly<Record<string, string>>,
  cfg: DshPluginConfig | undefined,
): Promise<OracleExecutionReceipt> {
  return runOracleInPlace(
    {
      repoRoot,
      ...(o.cwd ? { cwd: o.cwd } : {}),
      oracleId: o.oracleId,
      kind: o.kind,
      argv: o.argv,
      timeoutTier: (o.timeoutTier ?? 'fast_30s') as TimeoutTier,
      lockedClosureHashes: closure,
      candidateTreeDigest: '',
    },
    { runBuildBeforeTest: cfg?.runBuildBeforeTest ?? true },
  );
}

function findHollowLockedTest(repoRoot: string, paths: readonly string[]): string | null {
  for (const rel of paths) {
    const full = resolve(repoRoot, rel);
    if (!existsSync(full)) return `${rel} is missing`;
    const empty = findEmptyTestBodiesInSource(readFileSync(full, 'utf8'), rel);
    if (empty.length > 0) return `${rel}: test "${empty[0]!.name}" has no assertion`;
  }
  return null;
}

/** Runs characterization oracles on the baseline; returns the locked oracles or a rejection reason. */
export async function characterizeOraclesAtLock(input: {
  readonly runId: string;
  readonly repoRoot: string;
  readonly oracles: readonly UpsertOracleInput[];
  readonly config: DshPluginConfig | undefined;
}): Promise<{ readonly ok: true; readonly oracles: UpsertOracleInput[] } | { readonly ok: false; readonly reason: string }> {
  const out: UpsertOracleInput[] = [];
  for (const o of input.oracles) {
    if (o.mode !== 'characterization' || !isBehavioral(o)) {
      out.push(o);
      continue;
    }
    const hollow = findHollowLockedTest(input.repoRoot, o.lockedTestPaths ?? []);
    if (hollow) return { ok: false, reason: `Characterization oracle ${o.oracleId} needs real assertions: ${hollow}` };
    const r = await runSilently(input.repoRoot, o, o.lockedClosureHashes ?? {}, input.config);
    if (!r.ok || r.passedCount < 1) {
      return { ok: false, reason: `Characterization oracle ${o.oracleId} must be green on the clean baseline: ${r.summary}` };
    }
    const sha = sha256Hex(`${input.runId}:${o.oracleId}:characterization:${r.summary}`);
    out.push({ ...o, redReceiptSha: `${CHARACTERIZATION_PREFIX}${sha}` });
  }
  return { ok: true, oracles: out };
}

/** Writes `deferred:wave0_setup` on new behavioral oracles whose units depend on a Wave 0 setup unit. */
export function markDeferredWave0Oracles(
  oracles: readonly UpsertOracleInput[],
  allUnits: readonly WorkUnitRecord[],
): UpsertOracleInput[] {
  return oracles.map((o) => {
    if (!isBehavioral(o) || o.mode === 'characterization' || o.redReceiptSha) return o;
    const owners = allUnits.filter((u) => u.kind === 'task' && u.wave >= 1 && u.reqIds.some((id) => o.reqIds.includes(id)));
    const deferred = owners.some((u) => unitDependsOnWave0Setup(u, allUnits));
    return deferred ? { ...o, redReceiptSha: DEFERRED_WAVE0_SETUP } : o;
  });
}

function nextRedReceiptSha(runId: string, oracleId: string, r: OracleExecutionReceipt): string | null | undefined {
  if (r.ok) return null;
  const code = r.errorCode ?? 'ORACLE_FAILED';
  if (code !== 'ORACLE_FAILED') return undefined;
  if (SYNTAX_ERR_RE.test(r.summary)) return undefined;
  if ((r.failureCategory ?? 'DETERMINISTIC_CODE_DEFECT') !== 'DETERMINISTIC_CODE_DEFECT') return undefined;
  return `red:${sha256Hex(`${runId}:${oracleId}:${r.exitCode ?? 'null'}:${r.summary}`)}`;
}

/**
 * claim_unit: silently re-run `deferred:wave0_setup` oracles of the claimed unit (setup has landed).
 * Red -> `red:<sha>`; green -> null (an `always` gate then demands a real red); infra/syntax -> marker kept.
 */
export async function rerunDeferredWave0Oracles(input: {
  readonly store: SqliteStateStore;
  readonly runId: string;
  readonly repoRoot: string;
  readonly unit: WorkUnitRecord;
  readonly oracles: readonly UpsertOracleInput[];
  readonly config: DshPluginConfig | undefined;
}): Promise<void> {
  const metas = input.store.getOracleMetaMap(input.runId);
  for (const o of input.oracles) {
    const meta = metas.get(o.oracleId);
    if (meta?.redReceiptSha !== DEFERRED_WAVE0_SETUP || o.proofStatus === 'retired') continue;
    if (!o.reqIds.some((id) => input.unit.reqIds.includes(id))) continue;
    const runInput = { ...o, timeoutTier: meta.timeoutTier, ...(meta.cwd ? { cwd: meta.cwd } : {}) };
    const r = await runSilently(input.repoRoot, runInput, meta.lockedClosureHashes, input.config);
    const next = nextRedReceiptSha(input.runId, o.oracleId, r);
    if (next !== undefined) {
      input.store.upsertOracles(input.runId, [{ ...o, ...meta, redReceiptSha: next }]);
    }
    const payload = { action: 'deferred_wave0_rerun', oracleId: o.oracleId, ok: r.ok, recorded: next === undefined ? 'kept' : (next ?? 'cleared') };
    input.store.runInShortTx((tx) => {
      tx.appendEvent(input.runId, 'checkpoint', JSON.stringify(payload), input.unit.unitId);
    });
  }
}

/**
 * Failing test identifiers (name/file) and optional failure excerpt fields carried on the receipt. The runner's
 * `summary` alone only carries exit + pass/fail counts, so without `failedTestIds` and normalized error excerpt,
 * equal counts with a different failing case or mutated error type would falsely match the baseline.
 */
export interface ReceiptWithFailedTests {
  readonly failedTestIds?: readonly string[] | undefined;
  readonly detail?: string | undefined;
  readonly failureDetail?: string | undefined;
  readonly failureDigest?: string | undefined;
}

const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
const CLOCK_TIME_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|ns|us|µs|s)\b/gi;
const FILE_URL_RE = /\bfile:\/\/[^\s)]+/gi;
const PY_FILE_QUOTE_RE = /\bFile\s+"[^"]+"/g;
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s:()'"`,;]+(?::\d+(?::\d+)?)?/g;
const POSIX_ABS_PATH_RE = /(?:^|(?<=[\s(\["'=]))(?:\/[^\s:()'"`,;]+)+(?::\d+(?::\d+)?)?/g;
const REL_SLASH_PATH_RE = /(?:^|(?<=[\s(\["'=]))(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]*(?::\d+(?::\d+)?)?/g;
const FILE_LINE_RE = /\b[\w.-]+\.[A-Za-z][A-Za-z0-9]*:\d+(?::\d+)?\b/g;
const LINE_NUM_RE = /\bline\s+\d+\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]{4,}\b/gi;

const STRICT_TEST_PATH_RE =
  /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[^/]+|test_[^/]+\.py|[^/]+_test\.(?:py|go|rs))$/i;
const TEST_DIR_OR_INFRA_RE = new RegExp(
  [
    '(?:^|\\/)(?:node_modules|__tests__|tests?|spec|fixtures?|helpers?)(?:\\/|$)',
    '|(?:^|\\/)(?:conftest\\.py|pytest\\.ini|setup\\.(?:py|cfg)|go\\.(?:mod|sum|work)|Cargo\\.(?:toml|lock)',
    '|pyproject\\.toml|package(?:-lock)?\\.json|pnpm-lock\\.yaml|yarn\\.lock',
    '|tsconfig(?:\\.[^/]+)?\\.json|(?:vitest|jest)\\.(?:config|setup)\\.[^/]+|setupTests\\.[^/]+)$',
  ].join(''),
  'i',
);
const PURE_DOC_PATH_RE = /(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|README(?:\.[^/]+)?|LICENSE(?:\.[^/]+)?|[^/]+\.(?:md|mdx|txt|rst))$/i;

function normalizeFailureExcerpt(raw: string): string {
  return raw
    .replace(ISO_TS_RE, '<ts>')
    .replace(CLOCK_TIME_RE, '<time>')
    .replace(DURATION_RE, '<dur>')
    .replace(FILE_URL_RE, '<path>')
    .replace(PY_FILE_QUOTE_RE, 'File <path>')
    .replace(WIN_ABS_PATH_RE, '<path>')
    .replace(POSIX_ABS_PATH_RE, '<path>')
    .replace(REL_SLASH_PATH_RE, '<path>')
    .replace(FILE_LINE_RE, '<path>')
    .replace(LINE_NUM_RE, 'line <n>')
    .replace(HEX_ADDR_RE, '<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 512);
}

const isClosureProductionPath = (p: string, lockedSet: ReadonlySet<string>): boolean => {
  const n = normalizePosixPath(p);
  if (!n || lockedSet.has(n)) return false;
  return !(STRICT_TEST_PATH_RE.test(n) || TEST_DIR_OR_INFRA_RE.test(n) || isDocOrConfigGlob(n));
};

const isNonProductionChangePath = (p: string): boolean => {
  const n = normalizePosixPath(p);
  return PURE_DOC_PATH_RE.test(n) || STRICT_TEST_PATH_RE.test(n);
};

/** Sorted, de-duplicated failing identifiers; empty when the runner did not report any. */
function normalizeFailedTestIds(ids: readonly string[] | undefined): string[] {
  return [...new Set((ids ?? []).map((id) => id.trim()).filter((id) => id.length > 0))].sort();
}

/**
 * V2-R10 / V2-R11 baseline failure signature. Combines `runId:oracleId:errorCode:exitCode`, normalized summary and
 * normalized failure excerpt (`failureDigest` / `failureDetail` / `detail`, stripped of volatile paths/lines/timestamps/
 * durations), plus sorted `failedTestIds` when present, under the `baseline:` domain.
 */
export function baselineFailureSignature(
  runId: string,
  oracleId: string,
  r: OracleExecutionReceipt & ReceiptWithFailedTests,
): string {
  const code = r.errorCode ?? 'ORACLE_FAILED';
  // Mirror the runner cap so the hashed input is bounded (MAX_FAILED_TEST_IDS = 200).
  const ids = normalizeFailedTestIds(r.failedTestIds).slice(0, 200);
  const idsPart = ids.length > 0 ? `:${ids.length}:${ids.join('|')}` : '';
  const normSummary = normalizeFailureExcerpt(r.summary);
  const digestPart = r.failureDigest ? `:${normalizeFailureExcerpt(r.failureDigest)}` : '';
  const rawDetail = r.failureDetail || r.detail || '';
  const detailPart = !digestPart && rawDetail ? `:${normalizeFailureExcerpt(rawDetail)}` : '';
  return `baseline:${sha256Hex(`${runId}:${oracleId}:${code}:${r.exitCode ?? 'null'}:${normSummary}${digestPart}${detailPart}${idsPart}`)}`;
}

/** Pre-run WIP never counts as pre-existing here: only files in baseCommitSha make an oracle a regression oracle. */
function isExistingRegression(
  kind: OracleRecord['kind'],
  wave: number,
  lockedTestPaths: readonly string[],
  baseFiles: ReadonlySet<string> | null,
): boolean {
  const cls = classifyOracleForRedReceipt({ kind, wave, lockedTestPaths, baseFiles, preRunWip: new Set<string>() });
  return cls === 'existing_regression';
}

function ownedOnlyByRegressionUnits(
  o: UpsertOracleInput,
  units: readonly WorkUnitRecord[],
  baseFiles: ReadonlySet<string> | null,
): boolean {
  const owners = units.filter((u) => u.kind === 'task' && u.status !== 'retired' && u.reqIds.some((id) => o.reqIds.includes(id)));
  if (owners.length === 0) return false;
  return owners.every((u) => isExistingRegression(o.kind, u.wave, o.lockedTestPaths ?? [], baseFiles));
}

async function trackedTreeIsClean(repoRoot: string): Promise<boolean> {
  try {
    return (await listDirtyPaths(repoRoot)).every((d) => d.untracked);
  } catch {
    return false;
  }
}

/**
 * lock_plan (opt-in `baselineAttribution`): on a clean tracked tree, run existing_regression oracles silently and record
 * the failure signature of the ones already red on the baseline. new_behavioral oracles are never captured; off = no-op.
 */
export async function captureBaselineFailureSigs(input: {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseCommitSha: string | null;
  readonly oracles: readonly UpsertOracleInput[];
  readonly units: readonly WorkUnitRecord[];
  readonly config: DshPluginConfig | undefined;
}): Promise<UpsertOracleInput[]> {
  if (input.config?.baselineAttribution !== true) return [...input.oracles];
  const baseFiles = listBaseCommitFiles(input.repoRoot, input.baseCommitSha);
  if (!baseFiles || !(await trackedTreeIsClean(input.repoRoot))) return [...input.oracles];
  const out: UpsertOracleInput[] = [];
  for (const o of input.oracles) {
    const eligible = isBehavioral(o) && o.mode !== 'characterization' && ownedOnlyByRegressionUnits(o, input.units, baseFiles);
    if (!eligible) {
      out.push({ ...o, baselineFailureSig: null });
      continue;
    }
    const r = await runSilently(input.repoRoot, o, o.lockedClosureHashes ?? {}, input.config);
    const deterministic = (r.failureCategory ?? 'DETERMINISTIC_CODE_DEFECT') === 'DETERMINISTIC_CODE_DEFECT';
    const hasFailedIds = normalizeFailedTestIds(r.failedTestIds).length > 0;
    const red = !r.ok && (r.errorCode ?? 'ORACLE_FAILED') === 'ORACLE_FAILED' && deterministic && hasFailedIds;
    out.push({ ...o, baselineFailureSig: red ? baselineFailureSignature(input.runId, o.oracleId, r) : null });
  }
  return out;
}

/**
 * submit_unit: a failure is attributed to the baseline only when ALL hold: option on, oracle has a captured signature,
 * it is still existing_regression for this unit, the unit's changedPaths are known and disjoint from the oracle's locked
 * tests, closure and covered paths, the failure is deterministic, and the signature is identical.
 */
export function isBaselineAttributedFailure(input: {
  readonly config: DshPluginConfig | undefined;
  readonly runId: string;
  readonly oracle: OracleRecord;
  readonly unitWave: number;
  readonly lockedTestPaths: readonly string[];
  readonly closurePaths: readonly string[];
  readonly baseFiles: ReadonlySet<string> | null;
  readonly changedPaths: readonly string[];
  readonly receipt: OracleExecutionReceipt;
  readonly failCode: string;
  readonly failCat: string;
  readonly chainFailed: boolean;
}): boolean {
  const captured = input.oracle.baselineFailureSig;
  if (input.config?.baselineAttribution !== true || !captured || input.chainFailed) return false;
  if (input.failCode !== 'ORACLE_FAILED' || input.failCat !== 'DETERMINISTIC_CODE_DEFECT') return false;
  if (!isExistingRegression(input.oracle.kind, input.unitWave, input.lockedTestPaths, input.baseFiles)) return false;
  if (input.changedPaths.length === 0) return false;
  // Count-only attribution without case identifiers (e.g. unittest-text where failedTestIds === undefined, or empty
  // reports) is unsound: a newly introduced regression with the same failure count would match the baseline signature.
  if (normalizeFailedTestIds(input.receipt.failedTestIds).length === 0) return false;
  const lockedSet = new Set(input.lockedTestPaths.map(normalizePosixPath));
  const hasClosureProd = input.closurePaths.some((p) => isClosureProductionPath(p, lockedSet));
  if (input.receipt.coveredPaths.length === 0 && !hasClosureProd) {
    if (!input.changedPaths.every(isNonProductionChangePath)) return false;
  }
  const surfaceList = [...input.lockedTestPaths, ...input.closurePaths, ...input.receipt.coveredPaths];
  const surface = new Set(surfaceList.map(normalizePosixPath));
  if (input.changedPaths.some((p) => surface.has(normalizePosixPath(p)))) return false;
  return baselineFailureSignature(input.runId, input.oracle.oracleId, input.receipt) === captured;
}
