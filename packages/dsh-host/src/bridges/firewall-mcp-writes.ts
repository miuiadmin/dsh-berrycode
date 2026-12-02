/**
 * R5 MCP 写工具闸（由 firewall-post-exec.ts 拆出）：不透明写判定。
 * - MCP 工具携带 command/cmd/script/shell/argv ⇒ 按 high-risk RCE 拒绝（`mcp__x__run {command}` 不在名字正则里却绕过 shell 闸）；
 * - MCP 工具非只读且无可提取路径 ⇒ 任何 Run 状态都拒绝（服务端自行推导目标，R1–R4 与对账都无从下手）；
 * - 既有规则：denyAllWrites / 无租约下非只读、非宿主内部且无可提取路径 ⇒ 拒绝。
 */
import type { DshToolExecution, DshToolGuardDecision } from '../dsh-types.js';

interface PolicyLike {
  readonly denyAllWrites: boolean;
  readonly noLease?: boolean;
  readonly stateBlockReason?: string;
}
type BlockFn = (reason: string, code: 'FIREWALL_BLOCKED', extra?: Record<string, unknown>) => DshToolGuardDecision;

/** MCP 工具参数里的脚本 / 命令键——服务端会不透明地执行，等价于 RCE MCP，无论工具名如何。 */
const MCP_SHELL_ARG_KEYS: readonly string[] = ['command', 'cmd', 'script', 'shell', 'argv', 'shell_command'];
/** 宿主内部工具：参数是治理结构，不是写目标。 */
const HOST_INTERNAL_TOOLS = new Set(['berry_plan', 'berry_step', 'berry_recall']);

const isMcpTool = (name: string): boolean => /^mcp__/i.test(name);

/** MCP 工具携带脚本 / 命令键 = 不透明执行。 */
export const isMcpShellArgTool = (exec: { readonly name: string; readonly arguments?: Record<string, unknown> }): boolean =>
  isMcpTool(exec.name) &&
  MCP_SHELL_ARG_KEYS.some((k) => {
    const v = exec.arguments?.[k];
    return typeof v === 'string' && v.trim().length > 0;
  });

export function opaqueWriteDecision(
  exec: DshToolExecution,
  activePolicy: PolicyLike,
  isReadOnlyName: (name: string) => boolean,
  extractPaths: (exec: DshToolExecution) => readonly string[],
  mkBlock: BlockFn,
): DshToolGuardDecision {
  if (isMcpShellArgTool(exec)) {
    return mkBlock(
      `High-risk RCE MCP tool "${exec.name}" (carries a command/script argument) is blocked during an active Run`,
      'FIREWALL_BLOCKED',
      { tool: exec.name },
    );
  }
  const readOnly = isReadOnlyName(exec.name);
  const noPaths = extractPaths(exec).length === 0;
  if (isMcpTool(exec.name) && !readOnly && noPaths) {
    return mkBlock(
      `R2_OUT_OF_LEASE: MCP tool "${exec.name}" is write-capable but names no extractable target path; ` +
        'the host cannot apply R1-R4 checks or reconcile it. Pass the target under path/file_path/uri/paths[]',
      'FIREWALL_BLOCKED',
      { tool: exec.name, policy: 'R2_OUT_OF_LEASE', violations: [{ code: 'R2_OUT_OF_LEASE', path: '.', detail: 'opaque MCP write' }] },
    );
  }
  if (!(activePolicy.denyAllWrites || activePolicy.noLease === true) || readOnly || HOST_INTERNAL_TOOLS.has(exec.name)) return undefined;
  if (!noPaths) return undefined;
  const detail = activePolicy.stateBlockReason ?? 'writes blocked';
  return mkBlock(`R2_OUT_OF_LEASE: ${activePolicy.stateBlockReason ?? 'writes blocked in current state'}`, 'FIREWALL_BLOCKED', {
    tool: exec.name,
    policy: 'R2_OUT_OF_LEASE',
    violations: [{ code: 'R2_OUT_OF_LEASE', path: '.', detail }],
  });
}
