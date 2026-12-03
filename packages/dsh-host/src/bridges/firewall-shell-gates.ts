/**
 * Shell 工具派发前的词法闸（由 firewall-post-exec.ts 拆出，R4）：R1 路径、活过派发的前台进程（R4-G2）、
 * 经预存符号链接落盘的写目标（R3-F1）、core evaluateShell。
 */
import type { BerryErrorCode, FirewallViolationCode } from '@berrycode/core';
import { detectShellR1 } from './firewall-helpers.js';
import { checkShellResolvedPaths, type ShellWritePolicy } from './firewall-shell-paths.js';

export type { ShellWritePolicy };
import { detectDetachedJob, evaluateShell, extractShellScript } from '@berrycode/core';
import type { DshToolExecution, DshToolGuardDecision } from '../dsh-types.js';

export type ShellGateBlockFn = (
  reason: string,
  code: BerryErrorCode,
  extra?: Record<string, unknown>,
) => NonNullable<DshToolGuardDecision>;

/** 活跃 Run 内、非后台派发的 shell 才受 R4-G2 约束（后台派发有登记写者 + job/settled 对账）。 */
export function isForegroundShellInActiveRun(exec: DshToolExecution, activeRun: boolean): boolean {
  return activeRun && exec.arguments?.run_in_background !== true;
}

/**
 * R4-G2：活过派发的前台 shell 写者（`&` / setsid / disown）在活跃 Run 内拒绝。
 * 对账只在 `next()` 返回时执行一次，这类写者在它之后才落盘；要求改用 `run_in_background: true`。
 */
export function checkDetachedForegroundJob(
  exec: DshToolExecution,
  activeRun: boolean,
  argv: readonly string[],
  mkBlock: ShellGateBlockFn,
): DshToolGuardDecision {
  if (!isForegroundShellInActiveRun(exec, activeRun) || argv.length === 0) return undefined;
  const detached = detectDetachedJob(extractShellScript(argv) ?? argv.join(' '));
  if (!detached) return undefined;
  return mkBlock(
    `R2_OUT_OF_LEASE: foreground shell uses ${detached}; a process that outlives this dispatch cannot be reconciled. ` +
      'Rerun with run_in_background: true',
    'FIREWALL_BLOCKED',
    { tool: exec.name, violationCode: 'R2_OUT_OF_LEASE' },
  );
}

export interface ShellGateInput {
  readonly exec: DshToolExecution;
  readonly argv: readonly string[];
  readonly activeRun: boolean;
  readonly weakSandbox: boolean;
  readonly homeDir: string;
  readonly dshHome: string;
  readonly shellCwd: string;
  readonly realRepoRoot: string;
  /** R13-P0：活跃 Run 的写策略（shell 写目标按与 write 工具相同的治理 / 禁区 / 租约规则判定）。 */
  readonly policy?: ShellWritePolicy | undefined;
}

const r1Block = (tool: string, code: FirewallViolationCode, detail: string, mkBlock: ShellGateBlockFn): DshToolGuardDecision =>
  mkBlock(detail, 'FIREWALL_BLOCKED', { tool, violationCode: code });

/** Shell 工具写前判定：R1（词法 + realpath）→ R4-G2 分离进程 → R3-F1 链接写目标 → core evaluateShell。 */
export function checkShellExecution(input: ShellGateInput, mkBlock: ShellGateBlockFn): DshToolGuardDecision {
  const { exec, argv } = input;
  if (argv.length === 0) return r1Block(exec.name, 'R1_CONTROL_PLANE', 'R1_CONTROL_PLANE: shell argv cannot be extracted', mkBlock);
  const r1 = detectShellR1(argv, input.dshHome, input.homeDir, input.shellCwd);
  if (r1) return r1Block(exec.name, r1, `${r1}: Shell command references restricted R1 path`, mkBlock);
  const detached = checkDetachedForegroundJob(exec, input.activeRun, argv, mkBlock);
  if (detached) return detached;
  // R3-F1：每个路径位置的词与写目标 realpath（逐段 lstat）后再判 R1 / R2——预存符号链接不再能把写入落到仓外或控制平面。
  const resolvedHit = checkShellResolvedPaths({
    script: argv.join(' '),
    cwd: input.shellCwd,
    realRepoRoot: input.realRepoRoot,
    dshHome: input.dshHome,
    homeDir: input.homeDir,
    activeRun: input.activeRun,
    ...(input.policy ? { policy: input.policy } : {}),
  });
  if (resolvedHit) return r1Block(exec.name, resolvedHit.code, `${resolvedHit.code}: ${resolvedHit.detail}`, mkBlock);
  const sh = evaluateShell(
    {
      argv,
      weakSandbox: input.weakSandbox,
      activeRun: input.activeRun,
      ...(exec.arguments?.createsLocalScript === true ? { createsLocalScript: true } : {}),
    },
    { repoRoot: input.realRepoRoot },
  );
  if (!sh.ok) {
    return mkBlock(`${sh.code}: ${sh.detail}`, 'FIREWALL_BLOCKED', {
      tool: exec.name,
      violationCode: sh.code,
      requiresConfirmation: sh.requiresConfirmation,
    });
  }
  return undefined;
}
