/**
 * BerryCode 2.0 host enforcement helpers (Layer 2, M4):
 * - 5-state write-lock policy builder & SCOPING strict test path checks
 * - workdir / extended path extraction & safe ls-$HOME disambiguation (RT-03)
 * - Dual-track C5_DEADLOCK integration (V2-R07)
 * - 3-tier non-empty remediation write-glob inheritance (P-13)
 * - Oracle classification (new_behavioral vs existing_regression) & Red Receipt helper (P-07)
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_PROTECTED_GOVERNANCE_GLOBS,
  isScopingAllowedTestPath,
  normalizePosixPath,
  resolveStateWritePolicy,
  type OracleRecord,
  type PauseReason,
  type StateWritePolicy,
  type WorkUnitRecord,
} from '@berrycode/core';
import {
  ControlPlaneTamperedError,
  inspectTestMonotonicity,
  resolveSafePath,
  type SqliteStateStore,
} from '@berrycode/engines';
import type { DshToolExecution } from './dsh-types.js';

const PATH_ARG_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target',
  'workdir',
  'cwd',
  'directory',
  'dest',
  'destination',
] as const;

const RECURSIVE_OR_SCRIPT_RE =
  /\b(?:grep|rg|find|tar|zip|cp|rsync|scp|du|tree|python3?|node|bun|deno|perl|ruby|sqlite3)\b/i;

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function extractAllTargetPaths(exec: DshToolExecution): readonly string[] {
  const args = exec.arguments ?? {};
  const found = new Set<string>();
  const add = (v: unknown): void => {
    const s = nonEmpty(v);
    if (s) found.add(s);
  };
  for (const key of PATH_ARG_KEYS) add(args[key]);
  if (Array.isArray(args.paths)) args.paths.forEach(add);
  const patchText = nonEmpty(args.patch) ?? (exec.name === 'apply_patch' ? nonEmpty(args.input) : null);
  if (patchText) {
    for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm)) {
      add(m[1]?.trim().replace(/^["']|["']$/g, ''));
    }
    for (const m of patchText.matchAll(/^(?:\+\+\+|---)\s+([^\t\r\n]+)/gm)) {
      const p = nonEmpty(m[1]?.trim().replace(/^["']|["']$/g, '').replace(/^[ab]\//, ''));
      if (p && p !== '/dev/null') found.add(p);
    }
  }
  return [...found];
}

export function expandPathTokens(raw: string, homeDir: string, dshHome: string): string {
  const expanded = raw
    .replace(/\$\{DSH_HOME\}|\$DSH_HOME\b/g, dshHome)
    .replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  if (expanded === '~') return homeDir;
  if (expanded.startsWith('~/')) return `${homeDir.replace(/\/+$/, '')}/${expanded.slice(2)}`;
  return expanded;
}

export function resolveEffectiveShellCwd(
  exec: DshToolExecution,
  wdCwd: string | undefined,
  realRepoRoot: string,
  homeDir: string,
  dshHome: string,
): { readonly effectiveCwd: string; readonly explicitWorkdir: string | null } {
  const args = exec.arguments ?? {};
  const rawWorkdir = nonEmpty(args.workdir) ?? nonEmpty(args.cwd);
  const fallback =
    wdCwd && path.isAbsolute(wdCwd)
      ? wdCwd
      : exec.cwd && path.isAbsolute(exec.cwd)
        ? exec.cwd
        : exec.agent?.session?.header?.cwd ?? realRepoRoot;
  if (!rawWorkdir) return { effectiveCwd: fallback, explicitWorkdir: null };
  const expanded = expandPathTokens(rawWorkdir, homeDir, dshHome);
  const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(fallback, expanded);
  return { effectiveCwd: abs, explicitWorkdir: normalizePosixPath(abs.replace(/\\/g, '/')) };
}

/**
 * Allow benign non-recursive `ls $HOME` / `ls ~` without weakening recursive/script R1 protection (RT-03).
 */
export function isBenignNonRecursiveHomeList(scriptOrCmd: string): boolean {
  if (RECURSIVE_OR_SCRIPT_RE.test(scriptOrCmd)) return false;
  const trimmed = scriptOrCmd.trim();
  const lsMatch = /^(?:ls|echo|pwd)(?:\s+(?:-[aAlFh1]+))*\s+(?:~|\$HOME|\$\{HOME\})\/?\s*$/.test(trimmed);
  return lsMatch && !/\s-(?:[a-zA-Z]*[rR]|-recursive)\b/.test(trimmed);
}

export interface RunOracleLocksSnapshot {
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosurePaths: readonly string[];
  readonly draftTestPaths: readonly string[];
}

function resolveDraftSetForOracle(
  oracle: OracleRecord,
  paths: readonly string[],
  canon: readonly (string | null)[],
  redSha: string | null,
  baseFiles: ReadonlySet<string> | null,
  activeUnitReqIds: readonly string[] | undefined,
): ReadonlySet<string> | null {
  const redLocked = redSha !== null && !redSha.startsWith('deferred:');
  if (oracle.provenEpoch !== null || redLocked || !baseFiles || paths.length === 0) return null;
  if (!activeUnitReqIds || !oracle.reqIds.some((id) => activeUnitReqIds.includes(id))) return null;
  const allNew = canon.every((c): c is string => c !== null && !/[*?]/.test(c) && !baseFiles.has(c));
  return allNew ? new Set(canon as string[]) : null;
}

export function readOracleLocksViaStore(input: {
  readonly store: SqliteStateStore | undefined;
  readonly runId: string;
  readonly oracles: readonly OracleRecord[];
  readonly overrideLockedTests?: readonly string[];
  readonly overrideLockedClosure?: readonly string[];
  readonly repoRoot?: string;
  readonly baseFiles: ReadonlySet<string> | null;
  readonly activeUnitReqIds?: readonly string[];
  readonly toCanonicalRel: (repoRoot: string, rawPath: string) => string | null;
}): RunOracleLocksSnapshot {
  const tests = new Set<string>(input.overrideLockedTests ?? []);
  const closure = new Set<string>([...(input.overrideLockedClosure ?? []), ...DEFAULT_PROTECTED_GOVERNANCE_GLOBS]);
  const draftTestPaths = new Set<string>();
  const metaMap = input.store ? input.store.getOracleMetaMap(input.runId) : null;

  for (const oracle of input.oracles) {
    if (oracle.proofStatus === 'retired') continue;
    const meta = metaMap?.get(oracle.oracleId);
    const paths = meta?.lockedTestPaths ?? [];
    const canon = input.repoRoot ? paths.map((p) => input.toCanonicalRel(input.repoRoot!, p)) : [];
    const draftSet = resolveDraftSetForOracle(
      oracle,
      paths,
      canon,
      meta?.redReceiptSha ?? null,
      input.baseFiles,
      input.activeUnitReqIds,
    );
    if (draftSet) {
      for (const c of draftSet) draftTestPaths.add(c);
    } else {
      for (const p of paths) tests.add(p);
      for (const c of canon) if (c) tests.add(c);
    }
    for (const k of Object.keys(meta?.lockedClosureHashes ?? {})) {
      if (k && !draftSet?.has(normalizePosixPath(k))) closure.add(k);
    }
  }
  return {
    lockedTestPaths: [...tests],
    lockedClosurePaths: [...closure],
    draftTestPaths: [...draftTestPaths],
  };
}

export function buildV2StateWritePolicy(input: {
  readonly state: 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
  readonly activeUnit: WorkUnitRecord | undefined;
  readonly liveUnitWriteGlobs?: readonly string[];
  readonly pauseReason: PauseReason | null;
  readonly draftTestPaths: readonly string[];
}): StateWritePolicy {
  return resolveStateWritePolicy({
    state: input.state,
    activeUnit: input.activeUnit,
    ...(input.liveUnitWriteGlobs ? { liveUnitWriteGlobs: input.liveUnitWriteGlobs } : {}),
    pauseReason: input.pauseReason,
    draftTestPaths: input.draftTestPaths,
  });
}

export function mergeGovernanceForbiddenGlobs(reqForbiddenGlobs: readonly string[]): readonly string[] {
  return [...new Set([...reqForbiddenGlobs, ...DEFAULT_PROTECTED_GOVERNANCE_GLOBS])];
}

export function validateScopingTargetPath(
  resolvedTarget: string,
  realRepoRoot: string,
  denyExistingPaths: ReadonlySet<string>,
): string | null {
  const rootPrefix = `${normalizePosixPath(realRepoRoot)}/`;
  if (!resolvedTarget.startsWith(rootPrefix)) return null;
  const rel = resolvedTarget.slice(rootPrefix.length);
  const check = isScopingAllowedTestPath(rel, denyExistingPaths);
  return check.ok ? null : check.reason;
}

export function checkMonotonicDraftRepair(input: {
  readonly repoRoot: string;
  readonly relPath: string;
  readonly newContent: string | undefined;
  readonly currentRepairCount: number;
  readonly maxRepairs?: number;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const maxRepairs = input.maxRepairs ?? 2;
  if (input.currentRepairCount >= maxRepairs) {
    return { ok: false, reason: `Draft test repair limit (${maxRepairs}) exhausted for ${input.relPath}` };
  }
  if (typeof input.newContent !== 'string') return { ok: true };
  const full = path.resolve(input.repoRoot, input.relPath);
  if (!existsSync(full)) return { ok: true };
  try {
    if (!lstatSync(full).isFile()) return { ok: true };
    const prev = readFileSync(full, 'utf8');
    const mono = inspectTestMonotonicity(prev, input.newContent, input.relPath);
    return mono.ok ? { ok: true } : { ok: false, reason: mono.reason ?? 'Draft test repair weakened test' };
  } catch {
    return { ok: true };
  }
}

/**
 * 3-tier non-empty write-glob inheritance for auto-generated remediation units (P-13).
 * Never returns an empty array — returns null so the caller transitions to SCOPING/PAUSE_FOR_HUMAN.
 */
export function resolveRemediationWriteGlobs(input: {
  readonly reqIds: readonly string[];
  readonly units: readonly WorkUnitRecord[];
  readonly suggestedWriteGlobs?: readonly string[];
  readonly repoRoot: string;
}): readonly string[] | null {
  const reqSet = new Set(input.reqIds);
  const collect = (pred: (u: WorkUnitRecord) => boolean): string[] => [
    ...new Set(input.units.filter(pred).flatMap((u) => u.allowedWriteGlobs).filter(Boolean)),
  ];

  // Tier 1: live non-retired tasks matching reqIds
  const tier1 = collect(
    (u) => u.kind === 'task' && u.status !== 'retired' && u.reqIds.some((id) => reqSet.has(id)),
  );
  if (tier1.length > 0) return tier1;

  // Tier 2: any historical task (including done/retired) matching reqIds
  const tier2 = collect((u) => u.kind === 'task' && u.reqIds.some((id) => reqSet.has(id)));
  if (tier2.length > 0) return tier2;

  // Tier 3: all tasks under active/non-retired slices
  const tier3 = collect((u) => u.kind === 'task' && u.status !== 'retired');
  if (tier3.length > 0) return tier3;

  // Tier 4: sanitized suggestedWriteGlobs inside repoRoot
  const safeSuggested = (input.suggestedWriteGlobs ?? []).filter((g) => {
    const clean = g.trim().replace(/^(?:\.\/)+/, '');
    if (!clean || clean.startsWith('/') || clean.split('/').includes('..')) return false;
    const base = clean.split(/[*?[{]/)[0]?.replace(/\/+$/, '') || '.';
    const check = resolveSafePath(input.repoRoot, base);
    return check.insideRepo && !check.nestedSubmodule;
  });
  return safeSuggested.length > 0 ? [...new Set(safeSuggested)] : null;
}

export type OracleClassification = 'new_behavioral' | 'existing_regression' | 'non_behavioral';

export function classifyOracleForRedReceipt(input: {
  readonly kind: OracleRecord['kind'];
  readonly wave: number;
  readonly lockedTestPaths: readonly string[];
  readonly baseFiles: ReadonlySet<string> | null;
  readonly preRunWip: ReadonlySet<string>;
}): OracleClassification {
  if (input.kind !== 'unit' && input.kind !== 'integration') return 'non_behavioral';
  if (input.wave < 1 || input.lockedTestPaths.length === 0) return 'existing_regression';
  if (!input.baseFiles) return 'new_behavioral';
  const hasNewTest = input.lockedTestPaths.some((p) => {
    const norm = normalizePosixPath(p);
    return !input.baseFiles!.has(norm) && !input.preRunWip.has(norm);
  });
  return hasNewTest ? 'new_behavioral' : 'existing_regression';
}

export function assertWritableStoreNotTampered(store: SqliteStateStore): void {
  const res = store.assertIntegritySentinel();
  if (!res.ok) throw new ControlPlaneTamperedError(res.detail);
}
