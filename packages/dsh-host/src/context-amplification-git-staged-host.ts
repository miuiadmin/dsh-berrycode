import { validAmplificationObjective } from './context-amplification-task.js';
import { canonWs } from '@berrycode/engines';
import type { CommandDeps, CommandExecContext } from './commands.js';
import { createGitAmplificationSnapshot } from './context-amplification-git-source.js';
import { createStagedT3Host } from './context-amplification-staged-host.js';
import { isAmplificationComputeRequest, type LocalAmplificationRequest } from './context-amplification-tool.js';
import type { SessionRunBinding } from './service.js';

type StagedPorts = Parameters<typeof createStagedT3Host>[2];
type StagedGrant = NonNullable<Awaited<ReturnType<StagedPorts['authorize']>>>;
type GitGrant = Omit<StagedGrant, 'scope' | 'content' | 'sourcePlanDigest' | 'sourceVerification'> & {
  readonly receiverId: string;
  readonly allowSourceVerification?: true;
  readonly countReply: StagedGrant['content']['countReply'];
  readonly sources?: Parameters<typeof createGitAmplificationSnapshot>[0]['sources'];
};
type GitHostPorts = Omit<StagedPorts, 'authorize'> & {
  /** Authorize the actual operation and caller; for source operations, return the exact ID
   * to path mapping. Host-only runtime configuration, not tool input. */
  authorize(request: LocalAmplificationRequest, binding: SessionRunBinding, commit: string,
    signal?: AbortSignal): Promise<GitGrant | null>;
};

/** Local ingress with a concrete source resolver. The Run store, not a grant
 * or tool input, chooses the exact Git object read by the snapshot adapter. */
export function createGitStagedT3Host(context: CommandExecContext, deps: CommandDeps, ports: GitHostPorts) {
  const ctx = Object.freeze({ ...context }), workspace = canonWs(ctx.workspaceRoot);
  function readBaseline(binding: SessionRunBinding): { commit: string; objective: string } | null {
    try {
      if (canonWs(binding.workspaceRoot) !== workspace) return null;
      const store = deps.state.stores.get(binding.workspaceRoot) ?? deps.state.stores.get(workspace);
      const row = store?.runInShortTx(tx => tx.getRun(binding.runId));
      if (!row || row.workspaceRoot !== workspace || row.ownerSessionId !== ctx.sessionId || row.tier !== 3) return null;
      const { baseCommitSha: commit, originalObjective: objective } = row;
      return typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) &&
        /[1-9a-f]/.test(commit) && validAmplificationObjective(objective) ? { commit, objective } : null;
    } catch { return null; }
  }

  type GrantCommon = {
    readonly files: GitGrant['files'];
    readonly bounds: GitGrant['bounds'];
    readonly scope: { readonly runId: string; readonly snapshotId: string; readonly receiverId: string };
    readonly stillCurrent: () => boolean;
    readonly countReply: StagedGrant['content']['countReply'];
  };
  /** Non-compute operations keep the pre-authorized files and no Git source access. */
  function passthroughGrant(request: LocalAmplificationRequest, grant: GitGrant, common: GrantCommon): StagedGrant {
    const { files, bounds, scope, stillCurrent, countReply } = common;
    return { files, bounds, scope, stillCurrent,
      ...(request.op === 'publish-page' && grant.allowPagePublication === true ? { allowPagePublication: true as const } : {}),
      ...(request.op === 'coverage' && grant.allowCoverage === true ? { allowCoverage: true as const } : {}),
      ...(request.op === 'verify-evidence' && grant.allowEvidenceVerification === true ? { allowEvidenceVerification: true as const } : {}),
      content: { countReply, async authorize() { return null; }, async *readSource() { return; } },
    };
  }
  /** Compute and source-audit requests need the exact approved source mapping. */
  function sourcesApproved(request: LocalAmplificationRequest & { sources: readonly string[] }, grant: GitGrant,
    sourceAudit: boolean): NonNullable<GitGrant['sources']> | null {
    const approved = grant.sources;
    if ((sourceAudit ? grant.allowSourceVerification !== true : !grant.compute) ||
        (request.op === 'publish-verified-page' && grant.allowPagePublication !== true) || !Array.isArray(approved) ||
        approved.length !== request.sources.length || request.sources.some((id, i) => approved[i]?.id !== id)) return null;
    return approved;
  }

  return createStagedT3Host(ctx, deps, {
    journal: ports.journal,
    maxRunTokens: ports.maxRunTokens,
    async resolveRouteProbe(intent, signal) {
      if (!validAmplificationObjective(intent.objective)) return null;
      const plan = await ports.resolveRouteProbe(intent, signal);
      return plan ? { ...plan, objective: intent.objective } : null;
    },
    async authorize(request, binding, signal) {
      const baseline = readBaseline(binding);
      if (!baseline || signal?.aborted) return null;
      const { commit, objective } = baseline;
      const unchanged = () => {
        const current = readBaseline(binding);
        return current?.commit === commit && current.objective === objective;
      };
      const grant = await ports.authorize(request, binding, commit, signal);
      if (!grant || signal?.aborted || !unchanged()) return null;
      const { files, receiverId, compute } = grant;
      const bounds = Object.freeze({ ...grant.bounds });
      const scope = Object.freeze({ runId: binding.runId, snapshotId: commit, receiverId });
      const stillCurrent = () => unchanged() && (grant.stillCurrent?.() ?? true);
      const countReply: StagedGrant['content']['countReply'] = (wire, revision, abort) => grant.countReply(wire, revision, abort);
      const sourceAudit = request.op === 'verify-source' || request.op === 'publish-verified-page';
      const common: GrantCommon = { files, bounds, scope, stillCurrent, countReply };
      if (!isAmplificationComputeRequest(request) && !sourceAudit) {
        return passthroughGrant(request, grant, common);
      }
      if (!sourcesApproved(request, grant, sourceAudit)) return null;
      const source = createGitAmplificationSnapshot({ runId: binding.runId, workspaceRoot: workspace, commit, sources: grant.sources!,
        maxSourceBytes: bounds.maxSourceBytes, maxInputBytes: bounds.maxInputBytes });
      const content = { countReply, authorize: source.authorize, readSource: source.readSource };
      if (sourceAudit) {
        return { files, bounds, scope, stillCurrent, content: { ...content, authorizeSubset: source.authorizeSubset },
          ...(request.op === 'publish-verified-page' ? { allowPagePublication: true as const } : {}),
          sourceVerification: { sourcePlanDigest: source.sourcePlanDigest, objective } };
      }
      if (!compute) return null;
      return { files, bounds, scope, stillCurrent, compute: { ...compute, options: { ...compute.options, objective } },
        ...(request.op === 'supplement' && grant.allowSupplement === true ? { allowSupplement: true as const } : {}),
        sourcePlanDigest: source.sourcePlanDigest, content };
    },
  });
}
