import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { probeAmplificationReadiness, type AmplificationReadiness } from './context-amplification-readiness.js';
import { createStagedDshCallerResolver } from './context-amplification-dsh-caller.js';
import type { CommandDeps, CommandExecContext } from './commands.js';
import { createHttpAmplificationRoute } from './context-amplification-http-route.js';
import { AMPLIFIED_T3_MODE } from './context-amplification-publication.js';
import { registerStagedBerryIngress, type StagedBerryIngressOptions } from './context-amplification-ingress.js';
import { isAmplificationComputeRequest } from './context-amplification-tool.js';
import type { DshContext } from './dsh-types.js';

type GitPorts = NonNullable<ReturnType<StagedBerryIngressOptions['resolvePorts']>>;
type GitGrant = NonNullable<Awaited<ReturnType<GitPorts['authorize']>>>;
type ProbeIntent = Parameters<GitPorts['resolveRouteProbe']>[0];
type ComputeRequest = Extract<Parameters<GitPorts['authorize']>[0], { op: 'run' | 'supplement' }>;
type Binding = Parameters<GitPorts['authorize']>[1];
type HttpArgs = Parameters<typeof createHttpAmplificationRoute>;

interface HttpRouteSelection {
  readonly transport: HttpArgs[0];
  readonly proof: HttpArgs[1];
  readonly policy: HttpArgs[2];
}
type RouteUse = Readonly<{ kind: 'preflight'; intent: ProbeIntent }> |
  Readonly<{ kind: 'compute'; request: ComputeRequest; binding: Binding }>;

interface HttpWorkspacePolicy {
  readonly journal: string;
  readonly maxRunTokens: number;
  /** Host startup only; operator probes and already-pinned Runs are separate. */
  checkStart?(signal?: AbortSignal): Promise<boolean>;
  /** Context and workspace already came from the operator's resolver. This
   * consumes a trusted proof; it doesn't discover or attest a gateway. */
  resolveRoute(use: RouteUse, signal?: AbortSignal): Promise<HttpRouteSelection | null>;
  authorize(...args: Parameters<GitPorts['authorize']>): Promise<Omit<GitGrant, 'compute'> | null>;
}

export type StagedBerryHttpIngressOptions = {
  readonly enabled: true;
  resolveWorkspace(caller: CommandExecContext): HttpWorkspacePolicy | null;
} & ({ readonly workspaceRoot: string; readonly resolveCaller?: never } |
  { readonly workspaceRoot?: never; readonly resolveCaller: StagedBerryIngressOptions['resolveCaller'] });

async function resolveHttpRoute(resolve: HttpWorkspacePolicy['resolveRoute'], use: RouteUse, signal?: AbortSignal) {
  if (signal?.aborted) return null;
  const selection = await resolve(use, signal);
  if (!selection || signal?.aborted) return null;
  return createHttpAmplificationRoute(selection.transport, selection.proof, selection.policy);
}

/** Operator check: inspect configuration locally or send the fixed synthetic
 * sample to the attested counter. Neither branch opens Git or dispatches. */
export async function probeStagedBerryHttpIngress(options: StagedBerryHttpIngressOptions | undefined, caller: CommandExecContext,
  signal?: AbortSignal, mode: 'check' | 'count' = 'count'): Promise<AmplificationReadiness | { readonly status: 'disabled' | 'workspace-unavailable' }> {
  if (signal?.aborted) return { status: 'cancelled' };
  if (options?.enabled !== true) return { status: 'disabled' };
  let workspace: HttpWorkspacePolicy | null;
  try {
    if (!caller.sessionId.trim() || !isAbsolute(caller.workspaceRoot)) return { status: 'workspace-unavailable' };
    const root = realpathSync(caller.workspaceRoot);
    if (!statSync(root).isDirectory() || (options.workspaceRoot !== undefined &&
        (!isAbsolute(options.workspaceRoot) || realpathSync(options.workspaceRoot) !== root))) return { status: 'workspace-unavailable' };
    workspace = options.resolveWorkspace(Object.freeze({ ...caller, workspaceRoot: root }));
  } catch { return { status: 'workspace-unavailable' }; }
  if (!workspace) return { status: 'workspace-unavailable' };
  const { journal, maxRunTokens } = workspace, resolve = workspace.resolveRoute.bind(workspace);
  const objective = 'Synthetic route readiness check';
  const use: RouteUse = Object.freeze({ kind: 'preflight', intent: Object.freeze({ mode: AMPLIFIED_T3_MODE, objective, budgetUsd: null, hours: null }) });
  return probeAmplificationReadiness(journal, maxRunTokens, async () => {
    const route = await resolveHttpRoute(resolve, use, signal);
    return route ? { ...route.probe, objective } : null;
  }, signal, mode);
}

/** Single opt-in composition point for the HTTP staging deployment. Use in
 * place of legacy command registration, never alongside it. Source grants do
 * not choose or replace the provider adapter. Missing proof fails closed. */
export function registerStagedBerryHttpIngress(ctx: DshContext, deps: CommandDeps, options?: StagedBerryHttpIngressOptions): () => void {
  if (options?.enabled !== true) return registerStagedBerryIngress(ctx, deps);
  const resolveCaller = options.resolveCaller?.bind(options) ?? createStagedDshCallerResolver(ctx, options.workspaceRoot ?? '');
  const resolveWorkspace = options.resolveWorkspace.bind(options);
  return registerStagedBerryIngress(ctx, deps, {
    enabled: true,
    resolveCaller,
    resolvePorts(caller) {
      const ws = resolveWorkspace(caller);
      if (!ws) return null;
      const { journal, maxRunTokens } = ws;
      const resolveRoute = ws.resolveRoute.bind(ws), authorize = ws.authorize.bind(ws);
      return {
        journal, maxRunTokens,
        async resolveRouteProbe(intent, signal) {
          if (signal?.aborted || (ws.checkStart && await ws.checkStart(signal) !== true) || signal?.aborted) return null;
          return (await resolveHttpRoute(resolveRoute, Object.freeze({ kind: 'preflight', intent }), signal))?.probe ?? null;
        },
        async authorize(request, binding, commit, signal) {
          const grant = await authorize(request, binding, commit, signal);
          if (!grant || signal?.aborted) return null;
          // Rebuild the capability rather than accept stray adapter fields from
          // an older JavaScript host. Only the attested HTTP factory gives compute.
          const { files, receiverId, bounds, countReply, stillCurrent, sources, allowSupplement,
            allowCoverage, allowPagePublication, allowEvidenceVerification, allowSourceVerification } = grant;
          const scoped = { files: { ...files }, receiverId, bounds: { ...bounds }, countReply: countReply.bind(grant),
            ...(stillCurrent ? { stillCurrent: stillCurrent.bind(grant) } : {}),
            ...(sources ? { sources: sources.map(item => ({ ...item })) } : {}),
            ...(allowSupplement === true ? { allowSupplement } : {}),
            ...(allowCoverage === true ? { allowCoverage } : {}),
            ...(allowPagePublication === true ? { allowPagePublication } : {}),
            ...(allowEvidenceVerification === true ? { allowEvidenceVerification } : {}),
            ...(allowSourceVerification === true ? { allowSourceVerification } : {}),
          };
          if (!isAmplificationComputeRequest(request)) return scoped;
          if (request.op === 'supplement' && allowSupplement !== true) return null;
          const http = await resolveHttpRoute(resolveRoute, Object.freeze({ kind: 'compute', request, binding }), signal);
          return http && !signal?.aborted ? { ...scoped, compute: http.compute } : null;
        },
      };
    },
  });
}
