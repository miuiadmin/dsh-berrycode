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
  expandPathTokens,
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
import { resolveOracleRunnerClosure } from './oracle-runner-closure.js';

export { expandPathTokens, isBenignNonRecursiveHomeList } from '@berrycode/core';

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

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

const EXTRA_PATH_ARG_KEYS = ['old_path', 'new_path', 'filename', 'file', 'source', 'from', 'to'] as const;
const PATH_LIST_KEYS = ['paths', 'files', 'edits', 'changes', 'targets'] as const;
const PATH_ITEM_KEYS = ['path', 'file_path', 'filePath', 'file', 'name', 'target', 'dest', 'destination', 'old_path', 'new_path'] as const;
const HOST_INTERNAL_TOOLS = new Set(['berry_plan', 'berry_step', 'berry_recall']);
const PATCH_TEXT_KEYS = ['patch', 'patchText', 'patch_text', 'diff', 'unifiedDiff', 'unified_diff'] as const;
const KNOWN_ARG_KEYS = new Set<string>([
  ...PATH_ARG_KEYS,
  ...EXTRA_PATH_ARG_KEYS,
  ...PATH_LIST_KEYS,
  ...PATH_ITEM_KEYS,
  ...PATCH_TEXT_KEYS,
  'input',
  'content',
]);
/** 这些键的值是 shell 脚本 / 文本 / 模式，不是路径：shell 由 checkShellExecution 单独判定，文本里出现 `src/x` 不构成写目标。 */
const NON_PATH_ARG_KEYS = new Set([
  'command', 'cmd', 'script', 'shell', 'pattern', 'question', 'prompt', 'text', 'query', 'description', 'title', 'summary',
  'old_string', 'new_string', 'new_str', 'file_text', 'content', 'instructions', 'message', 'objective', 'statement', 'answer', 'output',
]);
const MAX_EXTRACTED_PATHS = 256;
const MAX_SCANNED_STRING = 4096;

const looksLikePath = (s: string): boolean =>
  s.length <= MAX_SCANNED_STRING && !/[\r\n\0]/.test(s) && (s.startsWith('/') || s.startsWith('~') || /[/\\]/.test(s) || /\.[A-Za-z0-9]{1,12}$/.test(s));

const stripPatchPrefix = (p: string): string => nonEmpty(p.trim().replace(/^["']|["']$/g, '').replace(/^[ab]\//, '')) ?? '';

/** `diff --git a/x b/y`、`rename|copy from|to`、`Binary files a/x and b/y differ`、`*** (update|add|delete|move to) file:`（大小写不敏感、允许前导空格）。 */
function patchPaths(text: string, add: (v: unknown) => void): void {
  for (const m of text.matchAll(/^\s*\*\*\*\s+(?:update file|add file|delete file|move to):\s*(.+)$/gim)) add(stripPatchPrefix(m[1]!));
  for (const m of text.matchAll(/^\s*(?:\+\+\+|---)\s+([^\t\r\n]+)/gm)) {
    const p = stripPatchPrefix(m[1]!);
    if (p && p !== '/dev/null') add(p);
  }
  for (const m of text.matchAll(/^\s*(?:rename|copy)\s+(?:from|to)\s+(\S.*)$/gim)) add(stripPatchPrefix(m[1]!));
  for (const m of text.matchAll(/^\s*diff --git\s+(\S+)\s+(\S+)\s*$/gim)) {
    add(stripPatchPrefix(m[1]!));
    add(stripPatchPrefix(m[2]!));
  }
  for (const m of text.matchAll(/^\s*Binary files?:?\s+(\S+?)\s+and\s+(\S+?)(?:\s+differ)?\.?\s*$/gim)) {
    add(m[1]);
    add(m[2]);
  }
}

function scanUnknownValues(v: unknown, add: (v: unknown) => void, depth: number, seen: Set<object>): void {
  if (depth > 4 || v === null || typeof v === 'number' || typeof v === 'boolean') return;
  if (typeof v === 'string') {
    const s = v.trim();
    if (looksLikePath(s) && !/\s/.test(s)) {
      add(s);
      return;
    }
    if (s.length > 65_536) return;
    for (const line of s.split(/\r?\n/)) {
      const t = line.trim();
      if (t && !/^[-+@\\|]/.test(t) && looksLikePath(t)) add(t);
    }
    return;
  }
  if (typeof v !== 'object' || seen.has(v)) return;
  seen.add(v);
  for (const x of Array.isArray(v) ? v : Object.values(v)) scanUnknownValues(x, add, depth + 1, seen);
  seen.delete(v);
}

export function extractAllTargetPaths(exec: DshToolExecution): readonly string[] {
  const args = exec.arguments ?? {};
  const found = new Set<string>();
  const add = (v: unknown): void => {
    const s = nonEmpty(v);
    if (s && found.size < MAX_EXTRACTED_PATHS) found.add(s);
  };
  for (const key of PATH_ARG_KEYS) add(args[key]);
  for (const key of EXTRA_PATH_ARG_KEYS) add(args[key]);
  for (const key of PATH_LIST_KEYS) addListItemPaths(args[key], add);
  const patchText =
    PATCH_TEXT_KEYS.map((k) => nonEmpty(args[k])).find((v) => v !== null) ?? (exec.name === 'apply_patch' ? nonEmpty(args.input) : null);
  if (patchText) patchPaths(patchText, add);
  // berry_plan / berry_step / berry_recall 的参数是治理结构（units / oracles 的 lockedTestPaths、argv 等），不是写目标。
  if (found.size === 0 && HOST_INTERNAL_TOOLS.has(exec.name)) return [];
  // berry_plan / berry_step / berry_recall 的参数是治理结构（units / oracles 的 lockedTestPaths、argv 等），不是写目标。
  if (found.size === 0 && HOST_INTERNAL_TOOLS.has(exec.name)) return [];
  if (found.size === 0) {
    // R3-F6：未知参数形状（patchText / diff / changes{} / files[{path}] / edits[{file_path}] / 字符串 paths …）扫描值里的路径形态字符串；
    // 仍提取不到即维持「无可提取路径 = 不透明写」在 PAUSED / 无租约下拒绝。
    for (const [k, v] of Object.entries(args)) {
      if (!KNOWN_ARG_KEYS.has(k) && !NON_PATH_ARG_KEYS.has(k)) scanUnknownValues(v, add, 0, new Set());
    }
  }
  return [...found];
}

function addListItemPaths(v: unknown, add: (x: unknown) => void): void {
  if (typeof v === 'string') {
    add(v);
    return;
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    // `changes: { 'src/a.ts': '...' }`、`files: { path: '...' }`：对象键与嵌套值都按路径形态扫描。
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (looksLikePath(k)) add(k);
      scanUnknownValues(val, add, 1, new Set());
    }
    return;
  }
  if (!Array.isArray(v)) return;
  for (const item of v) {
    if (typeof item === 'string') add(item);
    else if (item && typeof item === 'object') {
      for (const k of PATH_ITEM_KEYS) {
        const val = (item as Record<string, unknown>)[k];
        if (typeof val === 'string') add(val);
      }
    }
  }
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
    // P0: the runner binary/package the oracle argv resolves to is part of the locked test closure.
    if (input.repoRoot) for (const r of resolveOracleRunnerClosure(input.repoRoot, oracle.argv)) closure.add(r);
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
  readonly pauseReason: PauseReason | null;
  readonly draftTestPaths: readonly string[];
}): StateWritePolicy {
  return resolveStateWritePolicy({
    state: input.state,
    activeUnit: input.activeUnit,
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
 * 3-tier non-empty write-glob inheritance for auto-generated remediation units (P-13 / V2-R04):
 * same-reqIds live task -> historical task -> tasks of the current slice. Globs never come from outside the plan.
 * Never returns an empty array — returns null so the caller transitions to SCOPING/PAUSE_FOR_HUMAN.
 */
export function resolveRemediationWriteGlobs(input: {
  readonly reqIds: readonly string[];
  readonly units: readonly WorkUnitRecord[];
  readonly sliceId?: string | null;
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

  // Tier 3: non-retired tasks of the current slice only
  const sliceId = input.sliceId;
  if (!sliceId) return null;
  const tier3 = collect((u) => u.kind === 'task' && u.status !== 'retired' && u.parentId === sliceId);
  return tier3.length > 0 ? tier3 : null;
}

/** Current slice for remediation scope: the active unit's parent, else the slice under verification. */
export function resolveCurrentSliceId(
  units: readonly WorkUnitRecord[],
  activeUnitId: string | null,
): string | null {
  const active = activeUnitId ? units.find((u) => u.unitId === activeUnitId) : undefined;
  if (active?.kind === 'slice') return active.unitId;
  if (active?.parentId) return active.parentId;
  const live = units.filter((u) => u.kind === 'slice' && (u.status === 'verifying' || u.status === 'in_progress'));
  return live.length === 1 ? live[0]!.unitId : null;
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
