/**
 * BerryCode 2.0 pure state write-lock policy, SCOPING test allowlist,
 * dual-track C5_DEADLOCK reducer, and extended R1/R3 checks (Layer 0, zero I/O).
 */
import { invokesAuthTokenCli } from './shell-words.js';
import type { PauseReason, RunEventType, RunState, WorkUnitRecord } from './types.js';

export type WriteLockMode =
  | 'idle_baseline'
  | 'scoping_new_tests_only'
  | 'executing_no_lease'
  | 'executing_unit_lease'
  | 'verifying_deny_all'
  | 'paused_deny_all';

export interface StateWritePolicy {
  readonly mode: WriteLockMode;
  readonly denyAllWrites: boolean;
  readonly denyBackgroundWriters: boolean;
  readonly allowedWriteGlobs: readonly string[];
  readonly scopingNewTestsOnly: boolean;
  readonly noLease: boolean;
  readonly reason?: string;
}

/**
 * R5 治理 / 提示词文件保护集：这些文件会被注入后续提示（项目 AGENTS.md、技能、计划、归档清单），模型在 Run 内改写它们
 * 即等于持久化提示注入，因此按控制面（R1_CONTROL_PLANE）拒绝，且与单元租约无关（`**` 租约也不能解锁）。
 * 唯一例外：`.agents/notes/**` 是 write-note 的合法落点（EXECUTING 下带租约可写）。
 */
export const DEFAULT_PROTECTED_GOVERNANCE_GLOBS: readonly string[] = [
  '.berrycode/**',
  '.dsh/**',
  '.claude/**',
  '.cursor/**',
  '.github/copilot-instructions.md',
  '.agents/**',
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  'SKILL.md',
];

/** 治理保护集的合法写例外（前缀精确：`.agents/notes.md`、`.agents/notesX/` 不在例外内）；判定见 firewall.ts isGovernanceProtectedPath。 */
export const GOVERNANCE_WRITE_EXCEPTION_GLOBS: readonly string[] = ['.agents/notes/**'];

const SCOPING_TEST_SUFFIX_RE =
  /(?:^|\/)(?:[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?)|test_[^/]+\.py|[^/]+_test\.(?:py|go|rs))$/i;

const SCOPING_CONFIG_BLACKLIST_NAMES = [
  'conftest\\.py',
  '__init__\\.py',
  'package\\.json',
  'package-lock\\.json',
  'pnpm-lock\\.yaml',
  'yarn\\.lock',
  'tsconfig(?:\\.[^/]+)?\\.json',
  'pyproject\\.toml',
  'pytest\\.ini',
  'setup\\.(?:py|cfg)',
  'Cargo\\.toml',
  'Cargo\\.lock',
  'go\\.mod',
  'go\\.sum',
  'go\\.work',
  '\\.gitattributes',
  '\\.gitignore',
  '(?:vitest|jest|playwright|babel|eslint|biome|oxlint|webpack|vite|rollup)\\.config\\.[^/]+',
  'setupTests\\.[^/]+',
  '[^/]+\\.sh',
];

const SCOPING_CONFIG_BLACKLIST_RE = new RegExp(`(?:^|/)(?:${SCOPING_CONFIG_BLACKLIST_NAMES.join('|')})$`, 'i');

/**
 * Exact SCOPING write allowlist (V2-R05 / P-04):
 * Only brand-new untracked test source files matching strict test filename suffixes
 * and NOT matching config/hook blacklists or existing paths are permitted during SCOPING.
 */
export function isScopingAllowedTestPath(
  repoRelPath: string,
  denyExistingPaths: ReadonlySet<string>,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const norm = repoRelPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!norm || norm.startsWith('/') || norm.split('/').includes('..')) {
    return { ok: false, reason: `SCOPING rejects invalid relative path "${repoRelPath}"` };
  }
  if (SCOPING_CONFIG_BLACKLIST_RE.test(norm)) {
    return { ok: false, reason: `SCOPING forbids config/harness file "${norm}"` };
  }
  if (!SCOPING_TEST_SUFFIX_RE.test(norm)) {
    return { ok: false, reason: `SCOPING allows only strict test filenames, not "${norm}"` };
  }
  if (denyExistingPaths.has(norm)) {
    return { ok: false, reason: `SCOPING forbids modifying existing/prior file "${norm}"` };
  }
  return { ok: true };
}

export function resolveStateWritePolicy(input: {
  readonly state: RunState;
  readonly activeUnit: WorkUnitRecord | undefined;
  readonly pauseReason?: PauseReason | null;
  readonly draftTestPaths?: readonly string[];
}): StateWritePolicy {
  if (input.state === 'IDLE') {
    return {
      mode: 'idle_baseline',
      denyAllWrites: false,
      denyBackgroundWriters: false,
      allowedWriteGlobs: [],
      scopingNewTestsOnly: false,
      noLease: false,
    };
  }
  if (input.state === 'PAUSED') {
    return {
      mode: 'paused_deny_all',
      denyAllWrites: true,
      denyBackgroundWriters: true,
      allowedWriteGlobs: [],
      scopingNewTestsOnly: false,
      noLease: true,
      reason: `Run is PAUSED (${input.pauseReason ?? 'HUMAN_PAUSE'}); all workspace writes are blocked`,
    };
  }
  if (input.state === 'VERIFYING') {
    // reason: SECURITY_GUARD_REGRESSION removed the per-unit glob allowance; VERIFYING now denies every write (V2-R04)
    return {
      mode: 'verifying_deny_all',
      denyAllWrites: true,
      denyBackgroundWriters: true,
      allowedWriteGlobs: [],
      scopingNewTestsOnly: false,
      noLease: true,
      reason: 'Run is VERIFYING; all workspace writes are blocked until verification settles',
    };
  }
  if (input.state === 'SCOPING') {
    return {
      mode: 'scoping_new_tests_only',
      denyAllWrites: false,
      denyBackgroundWriters: true,
      allowedWriteGlobs: [],
      scopingNewTestsOnly: true,
      noLease: false,
      reason: 'SCOPING allows only brand-new untracked test files matching strict test suffixes',
    };
  }
  if (!input.activeUnit || input.activeUnit.allowedWriteGlobs.length === 0) {
    return {
      mode: 'executing_no_lease',
      denyAllWrites: true,
      denyBackgroundWriters: true,
      allowedWriteGlobs: [],
      scopingNewTestsOnly: false,
      noLease: true,
      reason: 'No claimed active unit with non-empty allowedWriteGlobs; call berry_step(claim_unit) first',
    };
  }
  const extraDrafts = (input.draftTestPaths ?? []).filter((p) => !/[*?]/.test(p));
  const allowedWriteGlobs =
    extraDrafts.length > 0
      ? [...new Set([...input.activeUnit.allowedWriteGlobs, ...extraDrafts])]
      : [...input.activeUnit.allowedWriteGlobs];
  return {
    mode: 'executing_unit_lease',
    denyAllWrites: false,
    denyBackgroundWriters: false,
    allowedWriteGlobs,
    scopingNewTestsOnly: false,
    noLease: false,
  };
}

/** Extended R1 credential directory/file check with case-insensitive matching (macOS APFS safe). */
const EXTENDED_HOME_CRED_DIRS = [
  '.ssh',
  '.aws',
  '.oppo-agent',
  '.kube',
  '.docker',
  '.gnupg',
  '.config/gh',
];

const EXTENDED_HOME_CRED_FILES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
]);

export function isExtendedCredentialPath(normalizedPosixPath: string, normalizedHomeDir: string): boolean {
  const lowerPath = normalizedPosixPath.toLowerCase();
  const lowerHome = normalizedHomeDir.toLowerCase().replace(/\/+$/, '');
  for (const dir of EXTENDED_HOME_CRED_DIRS) {
    const prefix = `${lowerHome}/${dir}`;
    if (lowerPath === prefix || lowerPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  const base = lowerPath.slice(lowerPath.lastIndexOf('/') + 1);
  if (lowerPath.startsWith(`${lowerHome}/`) && EXTENDED_HOME_CRED_FILES.has(base)) {
    return true;
  }
  return base === 'user-token.txt' || base.endsWith('user-token.txt') || base.startsWith('.env');
}

const INTERPRETER_PIPE_RE =
  /\|\s*(?:(?:env|sudo|command|nohup)\s+)*(?:\/[\w./-]+\/)?(?:python3?|node|bun|deno|perl|ruby|php)(?:\s|$)/i;
const STATIC_EVAL_OR_SOURCE_RE = /(?:^|[;&|\n])\s*(?:eval|source|\.)\s+['"`/]/;
const HEREDOC_SHELL_RE =
  /(?:^|[;&|\n])\s*(?:\/[\w./-]+\/)?(?:(?:ba|z|da|k)?sh|python[\d.]*|node|bun|deno|perl|ruby|php)(?:\s+[^\n;|&<]*)?<<<?/;
const AUTH_TOKEN_CLI_RE = /\b(?:berrycode|berry|bin\.js)\b[^\n;|&]*\bauth-token\b/i;

export interface V2ShellCheckResult {
  readonly ok: boolean;
  readonly code?: 'R1_CONTROL_PLANE' | 'R3_OBFUSCATED_PIPE';
  readonly detail?: string;
}

export interface RedReceiptInput {
  readonly oracleKind: import('./types.js').OracleKind;
  readonly wave: number;
  readonly isNewOracle: boolean;
  readonly firstRun?: boolean;
  readonly failureCategory: import('./types.js').FailureCategory;
  readonly failureIsSyntaxError: boolean;
  readonly redReceiptSha: string | null;
}

/** 被动 Red Receipt（V2-R05 / P-07）：解耦 firstRun 死锁，仅新建行为型 Oracle 尚未拿红且非语法失败时记录。 */
export function shouldRecordRedReceipt(input: RedReceiptInput): boolean {
  const alreadyRed = input.redReceiptSha !== null && !input.redReceiptSha.startsWith('deferred:');
  return (
    !alreadyRed &&
    input.isNewOracle &&
    !input.failureIsSyntaxError &&
    input.failureCategory === 'DETERMINISTIC_CODE_DEFECT' &&
    (input.oracleKind === 'unit' || input.oracleKind === 'integration') &&
    input.wave >= 1
  );
}

const EMPTY_PATH_SET: ReadonlySet<string> = new Set();

export function checkStateWriteBlock(
  rel: string,
  opts: {
    readonly denyAllWrites?: boolean;
    readonly denyExistingPaths?: readonly string[];
    readonly scopingNewTestsOnly?: boolean;
  },
): string | null {
  if (opts.denyAllWrites) return '当前状态禁止一切工作区写入';
  if (opts.denyExistingPaths?.includes(rel)) return 'SCOPING 禁止修改既有路径';
  if (!opts.scopingNewTestsOnly) return null;
  const scoping = isScopingAllowedTestPath(rel, EMPTY_PATH_SET);
  return scoping.ok ? null : scoping.reason;
}

export function checkV2ShellRestrictions(rawScriptOrCmd: string, activeRun = false): V2ShellCheckResult {
  // Raw-text regex plus a word-level check after quote removal and variable expansion.
  if (activeRun && (AUTH_TOKEN_CLI_RE.test(rawScriptOrCmd) || invokesAuthTokenCli(rawScriptOrCmd))) {
    return {
      ok: false,
      code: 'R1_CONTROL_PLANE',
      detail: 'Model shell cannot invoke berrycode auth-token during an active run',
    };
  }
  if (INTERPRETER_PIPE_RE.test(rawScriptOrCmd)) {
    return {
      ok: false,
      code: 'R3_OBFUSCATED_PIPE',
      detail: 'Piping into a script interpreter (python/node/bun/perl/ruby) is blocked',
    };
  }
  if (STATIC_EVAL_OR_SOURCE_RE.test(rawScriptOrCmd) || HEREDOC_SHELL_RE.test(rawScriptOrCmd)) {
    return {
      ok: false,
      code: 'R3_OBFUSCATED_PIPE',
      detail: 'Static eval/source or heredoc shell execution is blocked',
    };
  }
  return { ok: true };
}

/** Dual-track C5_DEADLOCK reducer (V2-R07 / P-17). R3-C1/C2：同键 6、窗口内总数 24、全程块预算 40（成功写入不重置）。 */
export const C5_FIREWALL_WINDOW = 24;
export const C5_SAME_VIOLATION_LIMIT = 6;
export const C5_TOTAL_VIOLATION_LIMIT = 24;
/** 整个 Run 内的防火墙拦截总预算；正向写入重置窗口但不重置它（探索式 TDD 不会因交替放行而无限撞墙）。 */
export const C5_RUN_BLOCK_BUDGET = 40;
export const C5_NO_PROGRESS_WARN_LIMIT = 3;
export const C5_NO_PROGRESS_TRIP_LIMIT = 4;

export const C5_POSITIVE_FSM_EVENTS: ReadonlySet<RunEventType> = new Set([
  'plan_locked',
  'refine_next_slice',
  'resume_exec',
  'resume_replan',
  'all_invariants_closed',
]);

export interface C5FirewallEntry {
  readonly key: string;
  readonly tokenKey?: string;
}

export interface C5TrackState {
  readonly firewallWindow: readonly C5FirewallEntry[];
  readonly lastEpoch: number;
  readonly noProgressCounts: Readonly<Record<string, number>>;
  /** R3-C2：Run 累计拦截数（成功写入不重置；仅正向 FSM 事件 / resume 重置）。缺省视为 0（兼容旧状态）。 */
  readonly totalBlocks?: number;
}

export function createC5TrackState(epoch = 0): C5TrackState {
  return { firewallWindow: [], lastEpoch: epoch, noProgressCounts: {}, totalBlocks: 0 };
}

export interface C5FirewallBlockOutcome {
  readonly next: C5TrackState;
  readonly tripped: boolean;
  readonly sameCount: number;
  readonly totalCount: number;
  readonly budgetExhausted: boolean;
}

export function recordC5FirewallBlock(
  state: C5TrackState,
  violationKey: string,
  tokenKey?: string,
): C5FirewallBlockOutcome {
  if (tokenKey && state.firewallWindow.some((entry) => entry.tokenKey === tokenKey)) {
    const sameCount = state.firewallWindow.filter((e) => e.key === violationKey).length;
    return { next: state, tripped: false, sameCount, totalCount: state.firewallWindow.length, budgetExhausted: false };
  }
  const entry: C5FirewallEntry = tokenKey ? { key: violationKey, tokenKey } : { key: violationKey };
  const window = [...state.firewallWindow, entry].slice(-C5_FIREWALL_WINDOW);
  const sameCount = window.filter((e) => e.key === violationKey).length;
  const totalCount = window.length;
  const totalBlocks = (state.totalBlocks ?? 0) + 1;
  const budgetExhausted = totalBlocks >= C5_RUN_BLOCK_BUDGET;
  const tripped = sameCount >= C5_SAME_VIOLATION_LIMIT || totalCount >= C5_TOTAL_VIOLATION_LIMIT || budgetExhausted;
  return {
    next: tripped ? { ...state, firewallWindow: [], totalBlocks } : { ...state, firewallWindow: window, totalBlocks },
    tripped,
    sameCount,
    totalCount,
    budgetExhausted,
  };
}

export function resetC5FirewallOnPositiveProgress(state: C5TrackState, nextEpoch?: number): C5TrackState {
  return {
    firewallWindow: [],
    lastEpoch: nextEpoch ?? state.lastEpoch,
    noProgressCounts: nextEpoch !== undefined && nextEpoch !== state.lastEpoch ? {} : state.noProgressCounts,
    totalBlocks: state.totalBlocks ?? 0,
  };
}

/** 正向 FSM 事件（plan_locked / resume 等）才重置全程块预算。 */
export function resetC5RunBlockBudget(state: C5TrackState): C5TrackState {
  return { ...state, firewallWindow: [], totalBlocks: 0 };
}

export function recordC5NoProgress(
  state: C5TrackState,
  tupleKey: string,
  workspaceTreeEpoch: number,
): { readonly next: C5TrackState; readonly warn: boolean; readonly tripped: boolean; readonly count: number } {
  const baseCounts = workspaceTreeEpoch !== state.lastEpoch ? {} : state.noProgressCounts;
  const count = (baseCounts[tupleKey] ?? 0) + 1;
  const nextCounts = { ...baseCounts, [tupleKey]: count };
  const tripped = count >= C5_NO_PROGRESS_TRIP_LIMIT;
  const warn = !tripped && count >= C5_NO_PROGRESS_WARN_LIMIT;
  return {
    next: {
      firewallWindow: state.firewallWindow,
      lastEpoch: workspaceTreeEpoch,
      noProgressCounts: tripped ? {} : nextCounts,
      totalBlocks: state.totalBlocks ?? 0,
    },
    warn,
    tripped,
    count,
  };
}
