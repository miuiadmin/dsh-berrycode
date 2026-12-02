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
import { sha256Hex, type OracleExecutionReceipt, type TimeoutTier, type WorkUnitRecord } from '@berrycode/core';
import { findEmptyTestBodiesInSource, runOracleInPlace, type SqliteStateStore, type UpsertOracleInput } from '@berrycode/engines';
import type { DshPluginConfig } from './dsh-types.js';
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
