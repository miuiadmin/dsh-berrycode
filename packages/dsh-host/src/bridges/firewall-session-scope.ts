import { dshAgentParentId, dshAgentSessionId, type DshToolExecution } from '../dsh-types.js';
import type { BerrycodeRuntimeState, SessionRunBinding } from '../service.js';

export function resolveBinding(
  state: BerrycodeRuntimeState,
  exec: DshToolExecution,
): SessionRunBinding | undefined {
  const ids = [
    exec.sessionId,
    dshAgentSessionId(exec.agent),
    exec.agent?.id,
    dshAgentParentId(exec.agent),
  ];
  for (const id of ids) {
    if (!id) continue;
    const b = state.sessionToRun.get(state.resolveRootSession(id));
    if (b) return b;
  }
  return undefined;
}

export function resolveChildPolicyForExec(
  exec: DshToolExecution,
  state: BerrycodeRuntimeState,
): string | undefined {
  if (exec.agent?.id) {
    const p = state.childPolicies.get(exec.agent.id);
    if (p) return p;
  }
  const execSid = exec.sessionId ?? dshAgentSessionId(exec.agent);
  return execSid ? state.childPolicies.get(execSid) : undefined;
}

/** A loaded plugin is not an opted-in session. Explicit BerryCode reviewer children remain read-only. */
export function ownsToolExecution(exec: DshToolExecution, state: BerrycodeRuntimeState): boolean {
  return !!resolveBinding(state, exec) || resolveChildPolicyForExec(exec, state) === 'readonly';
}
