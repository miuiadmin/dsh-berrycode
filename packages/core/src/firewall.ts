/**
 * R1–R4 写前红线、3 桶故障分诊与被动 Red Receipt（Layer 0 纯判定）。
 * 判定口径见 .agents/plans/core/design.md §4；取证与对账动作归 engines。
 */
import type { BerryErrorCode, FailureCategory, WorkUnitRecord } from './types.js';
import { normalizePosixPath } from './shell-firewall.js';
import {
  checkStateWriteBlock,
  DEFAULT_PROTECTED_GOVERNANCE_GLOBS,
  GOVERNANCE_WRITE_EXCEPTION_GLOBS,
  isExtendedCredentialPath,
} from './state-policy.js';

export type FirewallViolationCode =
  | 'R1_CONTROL_PLANE'
  | 'R1_CREDENTIAL'
  | 'R2_ESCAPE'
  | 'R2_NON_GOAL'
  | 'R2_OUT_OF_LEASE'
  | 'R3_DESTRUCTIVE'
  | 'R3_OBFUSCATED_PIPE'
  | 'R3_NEW_SCRIPT'
  | 'R4_LOCKED_TEST'
  | 'R4_HARDLINK';

export interface FirewallViolation {
  readonly code: FirewallViolationCode;
  readonly path: string;
  readonly detail: string;
}

export interface FirewallContext {
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly homeDir: string;
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosurePaths: readonly string[];
  /** 活跃 NG 需求的写禁区 glob。 */
  readonly forbiddenGlobs: readonly string[];
  /** 当前工作单元的允许写域租约 glob；未传或空数组表示不启用租约白名单。 */
  readonly allowedWriteGlobs?: readonly string[];
  /** 2.0：PAUSED/VERIFYING/无租约全写禁。 */
  readonly denyAllWrites?: boolean;
  /** 2.0：SCOPING 禁止修改既有路径列表。 */
  readonly denyExistingPaths?: readonly string[];
  /** 2.0：SCOPING 仅允许全新严格测试文件（isScopingAllowedTestPath + 配置黑名单）。 */
  readonly scopingNewTestsOnly?: boolean;
  /** 引擎实测的 POSIX 硬链接违规（nlink !== 1）。 */
  readonly hardlinkViolations?: readonly { readonly path: string; readonly nlink: number }[];
}

export interface WriteIntent {
  readonly paths: readonly string[];
  readonly tool: string;
  readonly content?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

export interface FirewallDecision {
  readonly ok: boolean;
  readonly violations: readonly FirewallViolation[];
}

const REGEX_SPECIAL = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);

/** 支持 `**`、`*`、`?` 的最简 glob；`**\/` 匹配零或多层目录。 */
export function globToRegExp(glob: string): RegExp {
  const p: string[] = [];
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i] as string;
    const prev = p[p.length - 1];
    if (ch === '*' && glob[i + 1] === '*') {
      const sl = glob[i + 2] === '/';
      i += sl ? 2 : 1;
      if (sl) {
        if (prev !== '.*' && prev !== '(?:.*/)?') p.push('(?:.*/)?');
      } else if (prev === '.*' || prev === '[^/]*' || prev === '(?:.*/)?') {
        p[p.length - 1] = '.*';
      } else {
        p.push('.*');
      }
    } else if (ch === '*') {
      if (prev !== '.*' && prev !== '[^/]*') p.push('[^/]*');
    } else {
      p.push(ch === '?' ? '[^/]' : REGEX_SPECIAL.has(ch) ? `\\${ch}` : ch);
    }
  }
  return new RegExp(`^${p.join('')}$`, 's');
}

function stepDoubleStar(prev: Uint8Array, next: Uint8Array, path: string, sl: boolean): void {
  const n = path.length;
  let seen = false;
  for (let p = 0; p <= n; p += 1) {
    if (prev[p]) {
      seen = true;
      next[p] = 1;
    }
    if (seen && (!sl || (p < n && path[p] === '/'))) {
      next[sl ? p + 1 : p] = 1;
    }
  }
}

function stepSingleStar(prev: Uint8Array, next: Uint8Array, path: string): void {
  const n = path.length;
  let run = false;
  for (let p = 0; p <= n; p += 1) {
    if (prev[p]) run = true;
    if (run) next[p] = 1;
    if (p < n && path[p] === '/') run = false;
  }
}

function stepLiteralChar(prev: Uint8Array, next: Uint8Array, path: string, ch: string): void {
  const n = path.length;
  for (let p = 0; p < n; p += 1) {
    if (prev[p] && (ch === '?' ? path[p] !== '/' : path[p] === ch)) {
      next[p + 1] = 1;
    }
  }
}

export function globMatches(glob: string, path: string): boolean {
  const n = path.length;
  let prev = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  prev[0] = 1;
  for (let i = 0; i < glob.length; i += 1) {
    next.fill(0);
    const ch = glob[i]!;
    if (ch === '*' && glob[i + 1] === '*') {
      const sl = glob[i + 2] === '/';
      i += sl ? 2 : 1;
      stepDoubleStar(prev, next, path, sl);
    } else if (ch === '*') {
      stepSingleStar(prev, next, path);
    } else {
      stepLiteralChar(prev, next, path, ch);
    }
    [prev, next] = [next, prev];
  }
  return prev[n] === 1;
}

const isUnder = (path: string, prefix: string): boolean => {
  const base = normalizePosixPath(prefix);
  return path === base || path.startsWith(`${base}/`);
};

const isCredentialPath = (path: string, homeDir: string): boolean =>
  isExtendedCredentialPath(path, normalizePosixPath(homeDir));

const isControlPlane = (path: string, dshHome: string): boolean =>
  isUnder(path.toLowerCase(), `${normalizePosixPath(dshHome).toLowerCase()}/berrycode`);

const stripDotSlash = (pattern: string): string => pattern.replace(/^(?:\.\/)+/, '');

const resolveWritePath = (raw: string, root: string, homeDir: string): string =>
  normalizePosixPath(
    raw === '~' || raw.startsWith('~/') ? `${homeDir}${raw.slice(1)}` : raw.startsWith('/') ? raw : `${root}/${raw}`,
  );

const globMatchesAny = (glob: string, rel: string, abs: string): boolean =>
  globMatches(stripDotSlash(glob), rel) || globMatches(stripDotSlash(glob), abs);

const relativeToRepo = (path: string, repoRoot: string): string => {
  const root = normalizePosixPath(repoRoot);
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
};

// R13-P0-2：先折叠 `.`/`..` 再匹配——`AGENTS.md/.gitconfig`、`sub/./AGENTS.md` 这类拼写差异不能绕过分段判定。
const normGovernanceRel = (rel: string): string =>
  stripDotSlash(normalizePosixPath(rel.replace(/\\/g, '/'))).toLowerCase();

/** 例外路径按原样（大小写敏感）比较：保护集大小写不敏感地折叠，例外只放行精确的 `.agents/notes/` 前缀。 */
const normExceptionRel = (rel: string): string =>
  normalizePosixPath(rel.replace(/\\/g, '/')).replace(/^(?:\.\/)+/, '');

/**
 * R5：治理 / 提示词文件（AGENTS.md、CLAUDE.md、.cursorrules、SKILL.md、.agents/**、.berrycode/**、.dsh/** …）会被注入后续提示，
 * 模型在 Run 内改写它们等于持久化提示注入。大小写不敏感匹配；唯一例外 `.agents/notes/**`（write-note 合法落点）。
 */
export function isGovernanceProtectedPath(repoRelPath: string): boolean {
  const rel = normGovernanceRel(repoRelPath);
  const segments = rel.split('/');
  // R13-P0-2：`..` 段本身不豁免——`a/../../AGENTS.md` 仍指向受保护文件；仅当折叠后为空（仓根本身）才放行。
  if (!rel || rel.startsWith('/')) return false;
  if (GOVERNANCE_WRITE_EXCEPTION_GLOBS.some((g) => globMatches(g, normExceptionRel(repoRelPath)))) return false;
  if (DEFAULT_PROTECTED_GOVERNANCE_GLOBS.some((g) => globMatches(g.toLowerCase(), rel))) return true;
  // R13-P0-2：任一路径段等于受保护文件名时，其祖先目录同样是提示词注入面（`AGENTS.md/.gitconfig`、`sub/AGENTS.md/x`）。
  // 仅对无通配符的单段治理名生效；`.agents/**` 等带目录前缀的条目仍只按完整路径匹配。
  const bareProtected = DEFAULT_PROTECTED_GOVERNANCE_GLOBS.filter((g) => !g.includes('/'));
  for (const segment of segments) {
    if (bareProtected.some((g) => globMatches(g.toLowerCase(), segment))) return true;
  }
  return false;
}

/** 治理 glob 条目对 `.agents/notes/**` 例外路径不生效（锁定闭包比较复用；例外路径仍受租约与其他规则约束）。 */
export const isGovernanceGlobExempted = (glob: string, repoRelPath: string): boolean =>
  DEFAULT_PROTECTED_GOVERNANCE_GLOBS.includes(glob) &&
  GOVERNANCE_WRITE_EXCEPTION_GLOBS.some((g) => globMatches(g, normExceptionRel(repoRelPath)));

function isLocked(path: string, locked: readonly string[], root: string): boolean {
  const relative = relativeToRepo(path, root);
  return locked.some((rawEntry) => {
    const entry = stripDotSlash(rawEntry);
    // R5：`.agents/**` 等治理 glob 不把 `.agents/notes/**` 的合法笔记写入当成锁定文件改动（否则会被对账回滚）。
    if (isGovernanceGlobExempted(entry, relative)) return false;
    const normalized = normalizePosixPath(entry.startsWith('/') ? entry : `${root}/${entry}`);
    const hasWildcard = entry.includes('*') || entry.includes('?');
    return isUnder(path, normalized) || (hasWildcard && (globMatches(entry, relative) || globMatches(entry, path)));
  });
}

function checkWritePath(
  path: string,
  root: string,
  ctx: FirewallContext,
  allowed: readonly string[],
  hardlinks: readonly { readonly path: string; readonly nlink: number }[],
): FirewallViolation | null {
  if (isControlPlane(path, ctx.dshHome)) {
    return { code: 'R1_CONTROL_PLANE', path, detail: '命中仓外控制面 $DSH_HOME/berrycode/**' };
  }
  if (isCredentialPath(path, ctx.homeDir)) {
    return { code: 'R1_CREDENTIAL', path, detail: '命中敏感凭据禁区' };
  }
  if (path !== root && !path.startsWith(`${root}/`)) {
    return { code: 'R2_ESCAPE', path, detail: '越出仓库边界（含 symlink 逃逸与嵌套子模块）' };
  }
  const rel = relativeToRepo(path, root);
  if (isGovernanceProtectedPath(rel)) {
    return { code: 'R1_CONTROL_PLANE', path, detail: `命中治理/提示词文件保护区 ${rel}（会被注入后续提示，Run 内不可写）` };
  }
  if (ctx.forbiddenGlobs.some((g) => globMatchesAny(g, rel, path))) {
    return { code: 'R2_NON_GOAL', path, detail: '命中 Non-Goal 写禁区' };
  }
  if (isLocked(path, ctx.lockedTestPaths, root)) {
    return { code: 'R4_LOCKED_TEST', path, detail: '命中锁定测试' };
  }
  if (isLocked(path, ctx.lockedClosurePaths, root)) {
    return { code: 'R4_LOCKED_TEST', path, detail: '命中测试底座闭包' };
  }
  const stateErr = checkStateWriteBlock(rel, ctx);
  if (stateErr) return { code: 'R2_OUT_OF_LEASE', path, detail: stateErr };
  if (allowed.length > 0 && !allowed.some((g) => globMatchesAny(g, rel, path))) {
    return { code: 'R2_OUT_OF_LEASE', path, detail: '越出当前单元允许写域租约' };
  }
  const bad = hardlinks.find((e) => resolveWritePath(e.path, root, ctx.homeDir) === path && e.nlink !== 1);
  return bad ? { code: 'R4_HARDLINK', path, detail: `受保护路径 nlink=${bad.nlink}，疑似硬链接穿透` } : null;
}

/** 写前判定：任一违规即整体拒绝（fail-closed）。 */
export function evaluateWrite(intent: WriteIntent, ctx: FirewallContext): FirewallDecision {
  const violations: FirewallViolation[] = [];
  const hardlinks = ctx.hardlinkViolations ?? [];
  const allowed = ctx.allowedWriteGlobs ?? [];
  const root = normalizePosixPath(ctx.repoRoot);
  for (const raw of intent.paths) {
    const v = checkWritePath(resolveWritePath(raw, root, ctx.homeDir), root, ctx, allowed, hardlinks);
    if (v) violations.push(v);
  }
  return { ok: violations.length === 0, violations };
}

export interface FailureSignal {
  readonly exitCode: number | null;
  readonly stderrTail: string;
  readonly crashed?: boolean;
  readonly portInUse?: boolean;
  readonly oomKilled?: boolean;
  readonly infraTimeout?: boolean;
  /** 2 探针结果：同一用例在另一探针上是否通过。 */
  readonly sameFixturePassedOnProbe?: boolean;
  /** 波动用例是否触及本次改动面。 */
  readonly touchesChangedSurface?: boolean;
}

const INFRA_PATTERN =
  /EADDRINUSE|ENOMEM|ECONNRESET|ETIMEDOUT|ECONNREFUSED|could not resolve|network is unreachable|temporary failure in name resolution/i;

/** 3 桶前置故障分诊。 */
export function classifyFailure(signal: FailureSignal): FailureCategory {
  if (signal.portInUse || signal.oomKilled || signal.infraTimeout || signal.exitCode === 137) return 'ENV_INFRA';
  if (INFRA_PATTERN.test(signal.stderrTail)) return 'ENV_INFRA';
  if (signal.sameFixturePassedOnProbe === true) {
    return signal.touchesChangedSurface === true ? 'FLAKY_REGRESSION' : 'SUSPECTED_FLAKE';
  }
  return 'DETERMINISTIC_CODE_DEFECT';
}

export interface FailureLadderState {
  readonly retryRung: number;
  readonly infraRetries: number;
  readonly flakeIsolations: number;
}

export type LadderDecision =
  | 'RETRY_SAME_CONTEXT'
  | 'FRESH_SUBAGENT'
  | 'BREAKER'
  | 'AUTO_RECOVER_INFRA'
  | 'ISOLATE_DEBT'
  | 'FIX_RACE';

export interface LadderOutcome {
  readonly next: FailureLadderState;
  readonly decision: LadderDecision;
  readonly code: BerryErrorCode | null;
  readonly reason: string;
}

export const MAX_INFRA_RETRIES = 2;
export const MAX_FLAKE_ISOLATIONS = 3;

export interface FailureLadderOptions {
  /** 本次失败结构化签名与上次相同时置 true，R1 立即升级为 R2 换根因。 */
  readonly sameFailureSignature?: boolean;
}

/** 按 3 桶规则推进自救阶梯；不改变 retry_rung 的只有 ENV_INFRA 与未超帽的 SUSPECTED_FLAKE。 */
export function reduceFailureRung(
  state: FailureLadderState,
  category: FailureCategory,
  options: FailureLadderOptions = {},
): LadderOutcome {
  if (category === 'ENV_INFRA') {
    return state.infraRetries < MAX_INFRA_RETRIES
      ? {
          next: { ...state, infraRetries: state.infraRetries + 1 },
          decision: 'AUTO_RECOVER_INFRA',
          code: null,
          reason: `环境自愈 ${state.infraRetries + 1}/${MAX_INFRA_RETRIES}，不消耗 retry_rung`,
        }
      : { next: state, decision: 'BREAKER', code: 'INFRA_UNHEALTHY', reason: '环境自愈超限' };
  }
  if (category === 'FLAKY_REGRESSION') {
    return state.retryRung >= 2
      ? {
          next: { ...state, retryRung: 3 },
          decision: 'BREAKER',
          code: 'ORACLE_FAILED',
          reason: '并发竞态回归达 R3 熔断上限，下游标 blocked_by_upstream',
        }
      : {
          next: { ...state, retryRung: state.retryRung + 1 },
          decision: 'FIX_RACE',
          code: null,
          reason: '新竞态触及本次改动面，按 R1 定向修复',
        };
  }
  if (category === 'SUSPECTED_FLAKE') {
    return state.flakeIsolations >= MAX_FLAKE_ISOLATIONS
      ? { next: state, decision: 'BREAKER', code: 'FLAKY_STORM_EXCEEDED', reason: '单 Run 抖动隔离硬帽 3 次已满' }
      : {
          next: { ...state, flakeIsolations: state.flakeIsolations + 1 },
          decision: 'ISOLATE_DEBT',
          code: null,
          reason: '无关历史抖动隔离记债，不消耗 retry_rung',
        };
  }
  if (state.retryRung === 0) {
    return options.sameFailureSignature === true
      ? {
          next: { ...state, retryRung: 2 },
          decision: 'FRESH_SUBAGENT',
          code: null,
          reason: '重复失败签名去重，直接升级 R2 派发 Fresh Subagent 换根因',
        }
      : { next: { ...state, retryRung: 1 }, decision: 'RETRY_SAME_CONTEXT', code: null, reason: 'R1 原上下文定向修复' };
  }
  if (state.retryRung === 1) {
    return {
      next: { ...state, retryRung: 2 },
      decision: 'FRESH_SUBAGENT',
      code: null,
      reason: 'R2 销毁原上下文派发 Fresh Subagent 换根因',
    };
  }
  return {
    next: { ...state, retryRung: 3 },
    decision: 'BREAKER',
    code: 'ORACLE_FAILED',
    reason: 'R3 熔断，下游标 blocked_by_upstream',
  };
}

/** R3 熔断时计算 DAG 中所有受上游失败波及的下游工作单元 id。 */
export function computeDownstreamBlocked(
  units: readonly Pick<WorkUnitRecord, 'unitId' | 'dependsOn' | 'status'>[],
  failedUnitId: string,
): readonly string[] {
  const blocked = new Set<string>();
  const queue = [failedUnitId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const unit of units) {
      const skip =
        unit.status === 'retired' ||
        unit.status === 'done' ||
        unit.unitId === failedUnitId ||
        blocked.has(unit.unitId);
      if (skip) continue;
      if (unit.dependsOn.includes(current)) {
        blocked.add(unit.unitId);
        queue.push(unit.unitId);
      }
    }
  }
  return [...blocked];
}

// berry-allow: SECURITY_GUARD_REGRESSION moved to shell-firewall.ts (shell R3 guards extracted unchanged)
export {
  evaluateShell,
  extractShellScript,
  normalizePosixPath,
  splitShellSegments,
  unwrapArgv,
  type ShellCommand,
  type ShellDecision,
} from './shell-firewall.js';
export { shouldRecordRedReceipt, type RedReceiptInput } from './state-policy.js';
