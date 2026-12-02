/**
 * BerryCode 2.0 bounded draft-test repair gate (V2-R05 / P-07).
 *
 * Before RED is recorded, a locked draft test may be repaired at most twice and only by monotonic
 * (assertion-strengthening) edits. Each allowed repair is persisted as an `events(kind='checkpoint')`
 * row with `action: 'draft_test_repair'`; the count is derived from those rows, so it survives restarts.
 * After RED the oracle stops being a draft (`readOracleLocksViaStore`), so the file is hard-frozen by R4.
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { normalizePosixPath, type BerryErrorCode } from '@berrycode/core';
import type { SqliteStateStore } from '@berrycode/engines';
import type { DshToolExecution, DshToolGuardDecision } from '../dsh-types.js';
import { checkMonotonicDraftRepair } from '../v2-enforcement.js';
import { toCanonicalBaseRelPath } from './firewall-helpers.js';

export const DRAFT_REPAIR_ACTION = 'draft_test_repair';
export const MAX_DRAFT_REPAIRS = 2;

export interface DraftRepairPolicy {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly store: SqliteStateStore | undefined;
  readonly draftTestPaths?: readonly string[];
}

type BlockFn = (reason: string, code: BerryErrorCode, extra?: Record<string, unknown>) => NonNullable<DshToolGuardDecision>;

interface RepairHistory {
  readonly count: number;
  readonly tokens: ReadonlySet<string>;
}

function readRepairHistory(store: SqliteStateStore, runId: string, relPath: string): RepairHistory {
  const tokens = new Set<string>();
  let count = 0;
  for (const ev of store.listEvents(runId)) {
    if (ev.kind !== 'checkpoint') continue;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(ev.payloadJson) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p.action !== DRAFT_REPAIR_ACTION || p.path !== relPath) continue;
    count += 1;
    if (typeof p.token === 'string') tokens.add(p.token);
  }
  return { count, tokens };
}

const asString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Full post-write content for write/edit style tools; undefined when it cannot be derived (patches, missing args). */
export function resolveProposedContent(exec: DshToolExecution, prev: string): string | undefined {
  const args = exec.arguments ?? {};
  const whole = asString(args.content) ?? asString(args.file_text);
  if (whole !== undefined) return whole;
  const oldStr = asString(args.old_string) ?? asString(args.old_str);
  const newStr = asString(args.new_string) ?? asString(args.new_str);
  if (oldStr === undefined || newStr === undefined || oldStr.length === 0 || !prev.includes(oldStr)) return undefined;
  return args.replace_all === true ? prev.split(oldStr).join(newStr) : prev.replace(oldStr, () => newStr);
}

function readExistingFile(full: string): string | undefined {
  try {
    if (!existsSync(full) || !lstatSync(full).isFile()) return undefined;
    return readFileSync(full, 'utf8');
  } catch {
    return undefined;
  }
}

function evaluateDraftPath(
  exec: DshToolExecution,
  policy: DraftRepairPolicy & { readonly store: SqliteStateStore },
  relPath: string,
  mkBlock: BlockFn,
): DshToolGuardDecision {
  const prev = readExistingFile(path.resolve(policy.workspaceRoot, relPath));
  if (prev === undefined) return undefined;
  const next = resolveProposedContent(exec, prev);
  if (next === undefined || next === prev) return undefined;
  const token = exec.callId ?? (typeof exec.token === 'string' ? exec.token : undefined);
  const history = readRepairHistory(policy.store, policy.runId, relPath);
  if (token !== undefined && history.tokens.has(token)) return undefined;
  const check = checkMonotonicDraftRepair({
    repoRoot: policy.workspaceRoot,
    relPath,
    newContent: next,
    currentRepairCount: history.count,
    maxRepairs: MAX_DRAFT_REPAIRS,
  });
  if (!check.ok) {
    return mkBlock(`R4_DRAFT_REPAIR(${relPath}): ${check.reason}`, 'FIREWALL_BLOCKED', { tool: exec.name, repairCount: history.count });
  }
  const payload = { action: DRAFT_REPAIR_ACTION, path: relPath, repair: history.count + 1, ...(token ? { token } : {}) };
  policy.store.runInShortTx((tx) => {
    tx.appendEvent(policy.runId, 'checkpoint', JSON.stringify(payload), null);
  });
  return undefined;
}

/** Gate content-changing writes to pre-red draft tests: ≤ MAX_DRAFT_REPAIRS monotonic repairs. */
export function checkDraftRepairWrites(
  exec: DshToolExecution,
  policy: DraftRepairPolicy | null,
  resolvedPaths: readonly string[],
  mkBlock: BlockFn,
): DshToolGuardDecision {
  const drafts = new Set(policy?.draftTestPaths ?? []);
  if (!policy?.store || drafts.size === 0) return undefined;
  const storePolicy = { ...policy, store: policy.store };
  for (const abs of resolvedPaths) {
    const rel = toCanonicalBaseRelPath(policy.workspaceRoot, abs) ?? normalizePosixPath(abs);
    if (!drafts.has(rel)) continue;
    const decision = evaluateDraftPath(exec, storePolicy, rel, mkBlock);
    if (decision) return decision;
  }
  return undefined;
}
