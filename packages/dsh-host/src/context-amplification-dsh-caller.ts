import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { resolveAgentService } from './capabilities.js';
import type { StagedBerryIngressOptions } from './context-amplification-ingress.js';
import { unwrapDshAgent, type DshAgent, type DshAgentSession, type DshContext, type DshServiceMap } from './dsh-types.js';

const sessionKey = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function agree(values: unknown[]): string | undefined {
  const claims = values.filter(v => v !== undefined);
  return claims.length && claims.every(sessionKey) && claims.every(v => v === claims[0]) ? claims[0] as string : undefined;
}
function canonicalDirectory(value: unknown): string | undefined {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) return undefined;
  try {
    const path = realpathSync(value);
    return statSync(path).isDirectory() ? path : undefined;
  } catch { return undefined; }
}

/** Cross-check the registry entry, frame agent, and session frame against each
 * other and reject any promoted parent session. Returns the trusted identity
 * pair to use, or null when anything disagrees. */
function resolveCallerFrame(ctx: DshContext, sessionId: string,
  frameAgent: DshAgent | undefined, frameSession: DshAgentSession | undefined):
  { agent: DshAgent | undefined; session: DshAgentSession | undefined; registered: DshAgent | undefined } | null {
  const agents = ctx.get?.('agents') ?? ctx.agents;
  const registered = agents?.bySession?.(sessionId);
  if (registered && (!sessionKey(registered.id) || agree([sessionId, registered.sessionId, registered.session?.id]) !== sessionId ||
      (registered.sessionId === undefined && registered.session?.id === undefined) ||
      (frameAgent && frameAgent.id !== registered.id))) return null;
  const agent = registered ?? frameAgent;
  if (!agent && !frameSession) return null;
  if ([frameAgent?.parentId, frameAgent?.session?.header?.parentSession, registered?.parentId,
    registered?.session?.header?.parentSession, frameSession?.header?.parentSession].some(v => v != null && v !== '')) return null;
  return { agent, registered, session: agent?.session ?? frameSession };
}

/** Tool calls must resolve to a live agent identity, never an argument-only
 * session label or a default root session. */
function hasLiveAgentIdentity(agent: DshAgent | undefined): boolean {
  return !!agent && (agent.sessionId !== undefined || agent.session?.id !== undefined);
}

/** Resolve only DSH-owned invocation metadata against one configured
 * workspace. No ambient cwd, implicit default session, or ancestor promotion.
 * The Run/mode/operation gates still run again inside the ingress. */
export function createStagedDshCallerResolver(ctx: DshContext, approvedWorkspaceRoot: string): StagedBerryIngressOptions['resolveCaller'] {
  const workspaceRoot = canonicalDirectory(approvedWorkspaceRoot);
  return ({ kind, invocation }) => {
    if (!workspaceRoot) return null;
    try {
      const event = record(invocation);
      if (!event) return null;
      const visibility = kind === 'tool-visibility';
      const tool = kind === 'tool-execute' || visibility;
      const frameAgent = visibility ? unwrapDshAgent(invocation) : record(event.agent) as DshAgent | undefined;
      const frameSession = tool ? undefined : record(event.session) as DshAgentSession | undefined;
      if (frameAgent && !sessionKey(frameAgent.id)) return null;
      const sessionId = agree([event.sessionId, frameSession?.id, frameAgent?.sessionId, frameAgent?.session?.id]);
      if (!sessionId) return null;
      const frame = resolveCallerFrame(ctx, sessionId, frameAgent, frameSession);
      if (!frame) return null;
      const { agent, session } = frame;
      // Tool visibility/execution must have a live agent identity, never a
      // session label embedded in model arguments or a default root session.
      if (tool && !hasLiveAgentIdentity(agent)) return null;
      const anchors = [event.workspaceRoot, event.cwd, frameSession?.cwd, frameSession?.header?.cwd,
        frameAgent?.workspaceRoot, frameAgent?.cwd, frameAgent?.session?.cwd, frameAgent?.session?.header?.cwd,
        frame.registered?.workspaceRoot, frame.registered?.cwd, frame.registered?.session?.cwd, frame.registered?.session?.header?.cwd];
      const workingDirectory = resolveAgentService<DshServiceMap['workingDirectory']>(ctx, 'workingDirectory', agent) ?? ctx.workingDirectory;
      if (session) anchors.push(workingDirectory?.get?.(session));
      const claimed = [...new Set(anchors.filter(v => v !== undefined))];
      if (!claimed.length || claimed.some(v => canonicalDirectory(v) !== workspaceRoot)) return null;
      return { sessionId, workspaceRoot, ...(agent ? { agent } : {}) };
    } catch { return null; }
  };
}
