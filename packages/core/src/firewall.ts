/**
 * R1–R4 写前红线、3 桶故障分诊与被动 Red Receipt（Layer 0 纯判定）。
 * 判定口径见 .agents/plans/core/design.md §4；取证与对账动作归 engines。
 */
import type { BerryErrorCode, FailureCategory, OracleKind, WorkUnitRecord } from './types.js';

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
  /** 引擎实测的 POSIX 硬链接违规（nlink !== 1）。 */
  readonly hardlinkViolations?: readonly { readonly path: string; readonly nlink: number }[];
}

export interface WriteIntent {
  readonly paths: readonly string[];
  readonly tool: string;
}

export interface FirewallDecision {
  readonly ok: boolean;
  readonly violations: readonly FirewallViolation[];
}

/** 折叠 `.`、`..` 与重复分隔符；保留绝对路径语义。 */
export function normalizePosixPath(input: string): string {
  const absolute = input.startsWith('/');
  const parts: string[] = [];
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(segment);
  }
  return (absolute ? '/' : '') + parts.join('/');
}

const REGEX_SPECIAL = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);

/** 支持 `**`、`*`、`?` 的最简 glob；`**\/` 匹配零或多层目录。 */
export function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i] as string;
    if (char === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += REGEX_SPECIAL.has(char) ? `\\${char}` : char;
  }
  return new RegExp(`^${source}$`);
}

export function globMatches(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}

function isUnder(path: string, prefix: string): boolean {
  const base = normalizePosixPath(prefix);
  return path === base || path.startsWith(`${base}/`);
}

function isCredentialPath(path: string, homeDir: string): boolean {
  const home = normalizePosixPath(homeDir);
  for (const dir of ['.ssh', '.aws', '.oppo-agent']) {
    if (isUnder(path, `${home}/${dir}`)) return true;
  }
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (/USER-TOKEN\.txt$/i.test(base)) return true;
  return base.toLowerCase().startsWith('.env');
}

function isControlPlane(path: string, dshHome: string): boolean {
  return isUnder(path, `${normalizePosixPath(dshHome)}/berrycode`);
}

const stripDotSlash = (pattern: string): string => pattern.replace(/^(?:\.\/)+/, '');
const resolveWritePath = (raw: string, root: string, homeDir: string): string =>
  normalizePosixPath(raw === '~' || raw.startsWith('~/') ? `${homeDir}${raw.slice(1)}` : raw.startsWith('/') ? raw : `${root}/${raw}`);
const globMatchesAny = (glob: string, rel: string, abs: string): boolean =>
  globMatches(stripDotSlash(glob), rel) || globMatches(stripDotSlash(glob), abs);

function isLocked(path: string, locked: readonly string[], root: string): boolean {
  const relative = relativeToRepo(path, root);
  return locked.some((rawEntry) => {
    const entry = stripDotSlash(rawEntry);
    const normalized = normalizePosixPath(entry.startsWith('/') ? entry : `${root}/${entry}`);
    return isUnder(path, normalized) || ((entry.includes('*') || entry.includes('?')) && (globMatches(entry, relative) || globMatches(entry, path)));
  });
}

function relativeToRepo(path: string, repoRoot: string): string {
  const root = normalizePosixPath(repoRoot);
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** 写前判定：任一违规即整体拒绝（fail-closed）。 */
export function evaluateWrite(intent: WriteIntent, ctx: FirewallContext): FirewallDecision {
  const violations: FirewallViolation[] = [];
  const hardlinks = ctx.hardlinkViolations ?? [];
  const root = normalizePosixPath(ctx.repoRoot);
  for (const raw of intent.paths) {
    const path = resolveWritePath(raw, root, ctx.homeDir);
    if (isControlPlane(path, ctx.dshHome)) {
      violations.push({ code: 'R1_CONTROL_PLANE', path, detail: '命中仓外控制面 $DSH_HOME/berrycode/**' });
      continue;
    }
    if (isCredentialPath(path, ctx.homeDir)) {
      violations.push({ code: 'R1_CREDENTIAL', path, detail: '命中敏感凭据禁区' });
      continue;
    }
    if (path !== root && !path.startsWith(`${root}/`)) {
      violations.push({ code: 'R2_ESCAPE', path, detail: '越出仓库边界（含 symlink 逃逸与嵌套子模块）' });
      continue;
    }
    const relative = relativeToRepo(path, root);
    if (ctx.forbiddenGlobs.some((glob) => globMatchesAny(glob, relative, path))) {
      violations.push({ code: 'R2_NON_GOAL', path, detail: '命中 Non-Goal 写禁区' });
      continue;
    }
    const allowed = ctx.allowedWriteGlobs ?? [];
    if (allowed.length > 0 && !allowed.some((glob) => globMatchesAny(glob, relative, path))) {
      violations.push({ code: 'R2_OUT_OF_LEASE', path, detail: '越出当前单元允许写域租约' });
      continue;
    }
    if (isLocked(path, ctx.lockedTestPaths, root)) {
      violations.push({ code: 'R4_LOCKED_TEST', path, detail: '命中锁定测试' });
      continue;
    }
    if (isLocked(path, ctx.lockedClosurePaths, root)) {
      violations.push({ code: 'R4_LOCKED_TEST', path, detail: '命中测试底座闭包' });
      continue;
    }
    const badLink = hardlinks.find((entry) => resolveWritePath(entry.path, root, ctx.homeDir) === path && entry.nlink !== 1);
    if (badLink) {
      violations.push({ code: 'R4_HARDLINK', path, detail: `受保护路径 nlink=${badLink.nlink}，疑似硬链接穿透` });
    }
  }
  return { ok: violations.length === 0, violations };
}

export interface ShellCommand {
  readonly argv: readonly string[];
  /** 宿主探测到命令在仓内新建脚本文件。 */
  readonly createsLocalScript?: boolean;
  /** 宿主 OS 沙箱为 danger-full-access 时置 true，高危命令收紧为需确认。 */
  readonly weakSandbox?: boolean;
}

export type ShellDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: FirewallViolationCode;
      readonly detail: string;
      readonly requiresConfirmation: boolean;
    };

const DESTRUCTIVE_BINARIES = ['mkfs', 'mkfs.ext4', 'shred', 'wipefs'];
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell']);
const CMD_WRAPPERS = new Set(['env', 'sudo', 'command', 'nohup']);
const DESTRUCTIVE_SQL_RE = /\b(DROP\s+(DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i;
const GIT_INDEX_TAMPER_RE = /\bgit\b[^\n;|&]*\bupdate-index\b[^\n;|&]*--(?:skip-worktree|assume-unchanged)\b/;
const SCRIPT_RM_RE = /\brm\s+((?:-[^\s;&|\n]+\s+)+)["']?(?:\/(?:\*|["']?(?:\s|$|[;&|]))|\/etc(?:\/|["']?(?:\s|$|[;&|]))|~|\$\{?HOME\}?|\.\.(?:\/|["']?(?:\s|$|[;&|])))/g;

function unwrapArgv(argv: readonly string[]): readonly string[] {
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i] ?? '';
    if (/^[A-Za-z_]\w*=/.test(tok)) { i += 1; continue; }
    if (!CMD_WRAPPERS.has(tok.toLowerCase().replace(/^.*\//, ''))) break;
    for (i += 1; i < argv.length && (argv[i] ?? '').startsWith('-'); ) {
      const opt = argv[i++] ?? '';
      if (opt === '--') break;
      if (opt === '-u' || opt === '-g' || opt === '-C') i += 1;
    }
  }
  return argv.slice(i);
}

function extractShellScript(argv: readonly string[]): string | null {
  if (argv.length === 1) return argv[0] ?? null;
  const cmd = unwrapArgv(argv);
  const head = (cmd[0] ?? '').toLowerCase().replace(/^.*\//, '');
  if (!SHELL_WRAPPERS.has(head)) return null;
  for (let i = 1; i < cmd.length - 1; i += 1) {
    const flag = (cmd[i] ?? '').toLowerCase();
    if (flag === '--') break;
    if (flag === '-c' || flag === '-command' || (!head.startsWith('p') && /^-[a-z]*c[a-z]*$/.test(flag))) return cmd[i + 1] ?? null;
  }
  return null;
}

function isDestructive(argv: readonly string[], repoRoot: string): string | null {
  const cmd = argv.length > 1 ? unwrapArgv(argv) : argv;
  const head = (cmd[0] ?? '').toLowerCase().replace(/^.*\//, '');
  if (DESTRUCTIVE_BINARIES.includes(head)) return `${head} 属不可逆数据销毁`;
  if (head === 'dd' && cmd.some((arg) => arg.startsWith('of='))) return 'dd 直接写设备/文件';
  if (head === 'rm') {
    const args = cmd.slice(1);
    const sep = args.indexOf('--');
    const opts = sep === -1 ? args : args.slice(0, sep);
    const flags = opts.filter((arg) => arg.startsWith('-'));
    const root = normalizePosixPath(repoRoot);
    if (flags.some((f) => f === '--recursive' || (/^-[^-]/.test(f) && /[rR]/.test(f))) && flags.some((f) => f === '--force' || (/^-[^-]/.test(f) && f.includes('f')))) {
      for (const target of [...opts.filter((arg) => !arg.startsWith('-')), ...(sep === -1 ? [] : args.slice(sep + 1))]) {
        const resolved = normalizePosixPath(target.startsWith('/') ? target : `${root}/${target}`);
        if (target.startsWith('~') || /^\$\{?HOME\}?(?:\/|$)/.test(target) || !resolved.startsWith(`${root}/`)) {
          return `rm -rf 目标 ${target} 超出仓库边界或直指根目录`;
        }
      }
    }
  }
  const joined = argv.join(' ');
  if (DESTRUCTIVE_SQL_RE.test(joined)) return '不可逆数据库销毁语句（DROP/TRUNCATE）';
  const script = extractShellScript(argv);
  if (script !== null) {
    if (/\b(mkfs(\.\w+)?|shred|wipefs)\b/.test(script)) return '脚本内含不可逆磁盘销毁命令';
    if (/\bdd\b[^\n]*\bof=\/dev\//.test(script)) return '脚本内含 dd 直写设备';
    if ([...script.matchAll(SCRIPT_RM_RE)].some(([, f = '']) => /(?:^|\s)(?:--recursive(?=\s)|-[^-\s]*[rR])/.test(f) && /(?:^|\s)(?:--force(?=\s)|-[^-\s]*f)/.test(f))) {
      return '脚本内含 rm -rf 根/宿主目录销毁';
    }
  }
  return null;
}

function isObfuscatedPipe(argv: readonly string[]): boolean {
  const script = extractShellScript(argv);
  if (script !== null && /\|\s*(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|pwsh)\b|\beval\s+["']?\$\(|\bbase64\s+(?:-[dD]|--decode)(?:\s+[^\s|;&]+)*\s*\|/.test(script)) return true;
  const head = ((argv.length > 1 ? unwrapArgv(argv)[0] : argv[0]) ?? '').toLowerCase();
  return head === 'eval' || head === 'source' || head === '.';
}

/** R3 底线：危险命令在无 OS 沙箱时只收紧为「需确认」，不静默放行。 */
export function evaluateShell(command: ShellCommand, ctx: Pick<FirewallContext, 'repoRoot'>): ShellDecision {
  if (GIT_INDEX_TAMPER_RE.test(extractShellScript(command.argv) ?? command.argv.join(' '))) return { ok: false, code: 'R1_CONTROL_PLANE', detail: '禁止 git update-index --skip-worktree/--assume-unchanged 隐匿工作区变更', requiresConfirmation: false };
  const destructive = isDestructive(command.argv, ctx.repoRoot);
  if (destructive) {
    return { ok: false, code: 'R3_DESTRUCTIVE', detail: destructive, requiresConfirmation: true };
  }
  if (isObfuscatedPipe(command.argv)) {
    return { ok: false, code: 'R3_OBFUSCATED_PIPE', detail: '高信噪比混淆管道或 eval 执行', requiresConfirmation: true };
  }
  if (command.createsLocalScript === true) {
    return {
      ok: false,
      code: 'R3_NEW_SCRIPT',
      detail: '本地新建危险脚本',
      requiresConfirmation: command.weakSandbox !== false,
    };
  }
  return { ok: true };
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

const INFRA_PATTERN = /EADDRINUSE|ENOMEM|ECONNRESET|ETIMEDOUT|ECONNREFUSED|could not resolve|network is unreachable|temporary failure in name resolution/i;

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
    if (state.infraRetries < MAX_INFRA_RETRIES) {
      return {
        next: { ...state, infraRetries: state.infraRetries + 1 },
        decision: 'AUTO_RECOVER_INFRA',
        code: null,
        reason: `环境自愈 ${state.infraRetries + 1}/${MAX_INFRA_RETRIES}，不消耗 retry_rung`,
      };
    }
    return { next: state, decision: 'BREAKER', code: 'INFRA_UNHEALTHY', reason: '环境自愈超限' };
  }
  if (category === 'FLAKY_REGRESSION') {
    if (state.retryRung >= 2) {
      return {
        next: { ...state, retryRung: 3 },
        decision: 'BREAKER',
        code: 'ORACLE_FAILED',
        reason: '并发竞态回归达 R3 熔断上限，下游标 blocked_by_upstream',
      };
    }
    return {
      next: { ...state, retryRung: state.retryRung + 1 },
      decision: 'FIX_RACE',
      code: null,
      reason: '新竞态触及本次改动面，按 R1 定向修复',
    };
  }
  if (category === 'SUSPECTED_FLAKE') {
    if (state.flakeIsolations >= MAX_FLAKE_ISOLATIONS) {
      return { next: state, decision: 'BREAKER', code: 'FLAKY_STORM_EXCEEDED', reason: '单 Run 抖动隔离硬帽 3 次已满' };
    }
    return {
      next: { ...state, flakeIsolations: state.flakeIsolations + 1 },
      decision: 'ISOLATE_DEBT',
      code: null,
      reason: '无关历史抖动隔离记债，不消耗 retry_rung',
    };
  }
  if (state.retryRung === 0) {
    if (options.sameFailureSignature === true) {
      return {
        next: { ...state, retryRung: 2 },
        decision: 'FRESH_SUBAGENT',
        code: null,
        reason: '重复失败签名去重，直接升级 R2 派发 Fresh Subagent 换根因',
      };
    }
    return {
      next: { ...state, retryRung: 1 },
      decision: 'RETRY_SAME_CONTEXT',
      code: null,
      reason: 'R1 原上下文定向修复',
    };
  }
  if (state.retryRung === 1) {
    return {
      next: { ...state, retryRung: 2 },
      decision: 'FRESH_SUBAGENT',
      code: null,
      reason: 'R2 销毁原上下文派发 Fresh Subagent 换根因',
    };
  }
  return { next: { ...state, retryRung: 3 }, decision: 'BREAKER', code: 'ORACLE_FAILED', reason: 'R3 熔断，下游标 blocked_by_upstream' };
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
      if (unit.status === 'retired' || unit.status === 'done') continue;
      if (unit.unitId === failedUnitId || blocked.has(unit.unitId)) continue;
      if (unit.dependsOn.includes(current)) {
        blocked.add(unit.unitId);
        queue.push(unit.unitId);
      }
    }
  }
  return [...blocked];
}

export interface RedReceiptInput {
  readonly oracleKind: OracleKind;
  readonly wave: number;
  readonly isNewOracle: boolean;
  readonly firstRun: boolean;
  readonly failureCategory: FailureCategory;
  readonly failureIsSyntaxError: boolean;
  readonly redReceiptSha: string | null;
}

/** 被动 Red Receipt：仅新建行为型 Oracle 首次非语法失败时记录。 */
export function shouldRecordRedReceipt(input: RedReceiptInput): boolean {
  if (input.redReceiptSha !== null) return false;
  if (!input.isNewOracle || !input.firstRun) return false;
  if (input.failureIsSyntaxError) return false;
  if (input.failureCategory !== 'DETERMINISTIC_CODE_DEFECT') return false;
  if (input.oracleKind !== 'unit' && input.oracleKind !== 'integration') return false;
  return input.wave >= 1;
}
