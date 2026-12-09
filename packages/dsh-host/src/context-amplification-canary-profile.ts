import { createHash } from 'node:crypto';
import { createCanaryApprovalFileReader, type CanaryApprovalFile, type CanaryApprovalScope } from './context-amplification-canary-approval.js';
import { isAbsolute } from 'node:path';
import { canonWs } from '@berrycode/engines';
import type { StagedBerryHttpIngressOptions } from './context-amplification-http-ingress.js';
import { createSignedStagedBerryHttpProfile } from './context-amplification-signed-profile.js';
import { createGitAmplificationSnapshot } from './context-amplification-git-source.js';
import { openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';

type Profile = Parameters<typeof createSignedStagedBerryHttpProfile>[0];
type Grant = NonNullable<Awaited<ReturnType<Profile['authorize']>>>;
interface CanaryPolicy {
  readonly sessionId: string;
  readonly baselineCommit: string;
  readonly publicationId: string;
  readonly receiverId: string;
  readonly files: Grant['files'];
  readonly bounds: Grant['bounds'];
  readonly sources: NonNullable<Grant['sources']>;
  readonly countReply: Grant['countReply'];
}
type CanaryApproval = { readonly approvalFile: CanaryApprovalFile; readonly readApprovedRunId?: never } |
  { readonly approvalFile?: never; /** Explicit, trusted host approval. Never infer from the active session. */ readApprovedRunId(): string | null };
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function amplificationCanaryScopeDigest(scope: CanaryApprovalScope): string {
  return createHash('sha256').update(JSON.stringify(['berry-amplification-canary-scope/v1', scope.profileId, scope.sessionId,
    scope.publicationId, scope.receiverId, scope.sourcePlanDigest])).digest('hex');
}

/** Narrow isolated-trial profile. Approves only a fixed Git mapping and one
 * publication, on a separately approved Run. No default registration. */
export function createSignedAmplificationCanaryProfile(config: Omit<Profile, 'authorize'>,
  policy: CanaryPolicy & CanaryApproval): StagedBerryHttpIngressOptions | null {
  const { sessionId, baselineCommit, publicationId, receiverId } = policy;
  if (![sessionId, publicationId, receiverId].every(value => typeof value === 'string' && id.test(value)) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baselineCommit) || !/[1-9a-f]/.test(baselineCommit) || !Array.isArray(policy.sources)) return null;
  if (!isAbsolute(config.workspaceRoot)) return null;
  const workspaceRoot = canonWs(config.workspaceRoot);
  const files = Object.freeze({ ...policy.files }), bounds = Object.freeze({ ...policy.bounds });
  const caps = [bounds.maxSources, bounds.maxSourceBytes, bounds.maxInputBytes, bounds.maxReplyBytes, bounds.maxArtifactBytes,
    ...(bounds.maxEvidenceAuditBytes === undefined ? [] : [bounds.maxEvidenceAuditBytes])];
  if (!caps.every(n => Number.isSafeInteger(n) && n > 0) || policy.sources.length > bounds.maxSources) return null;
  let sources: CanaryPolicy['sources'], snapshot: ReturnType<typeof createGitAmplificationSnapshot>;
  try {
    if (policy.sources.length < 1 || policy.sources.length > 256) return null;
    sources = Object.freeze(policy.sources.map(({ id: sourceId, path }) => Object.freeze({ id: sourceId, path })));
    // Reuse the actual snapshot capability's validation without opening Git.
    snapshot = createGitAmplificationSnapshot({ runId: 'canary-provisioning', workspaceRoot, commit: baselineCommit, sources,
      maxSourceBytes: bounds.maxSourceBytes, maxInputBytes: bounds.maxInputBytes });
  } catch { return null; }
  const { sourcePlanDigest } = snapshot;
  const countReply = policy.countReply.bind(policy);
  const scope = { profileId: config.profileId, sessionId, publicationId, receiverId, sourcePlanDigest };
  const scopeDigest = amplificationCanaryScopeDigest(scope), journalPath = config.journal;
  const journalScope = { publicationId, receiverId, snapshotId: baselineCommit, sourcePlanDigest };
  function withJournal(work: (db: ReturnType<typeof openLocalAmplificationPublicationJournal>) => boolean, readOnly: boolean) {
    try {
      const db = openLocalAmplificationPublicationJournal(journalPath, readOnly);
      try { return work(db); } finally { db.close(); }
    } catch { return false; }
  }
  const readApproved = policy.approvalFile ? createCanaryApprovalFileReader(workspaceRoot, scope, policy.approvalFile) : policy.readApprovedRunId?.bind(policy);
  if (!readApproved) return null;
  const approved = (runId: string) => {
    try { return readApproved() === runId; } catch { return false; }
  };
  const profile = createSignedStagedBerryHttpProfile({ ...config, workspaceRoot,
    async authorize(request, binding, commit, signal) {
      const { runId } = binding;
      if (signal?.aborted || binding.tier !== 3 || canonWs(binding.workspaceRoot) !== workspaceRoot || commit !== baselineCommit ||
          request.publicationId !== publicationId || !approved(runId)) return null;
      if ((request.op === 'run' || request.op === 'verify-source') &&
          (request.sources.length !== sources.length || request.sources.some((sourceId, index) => sourceId !== sources[index]?.id))) return null;
      // Pin only for an approved run operation, never for malformed scope or readback.
      const identity = { runId, workspaceRoot };
      const compute = request.op === 'run';
      if (!withJournal(db => db.canaryScope(identity, journalScope, scopeDigest, compute ? 'pin' : 'match'), !compute)) return null;
      const common = { files, bounds, receiverId, countReply, stillCurrent: () => approved(runId) };
      if (request.op === 'run' || request.op === 'verify-source') {
        return request.op === 'run' ? { ...common, sources } : { ...common, sources, allowSourceVerification: true };
      }
      if (request.op === 'verify-evidence') return { ...common, allowEvidenceVerification: true };
      if (request.op === 'resume' || request.op === 'reconcile') return common;
      return null;
    },
  });
  if (!profile) return null;
  return Object.freeze({ enabled: true, workspaceRoot,
    resolveWorkspace(caller: Parameters<StagedBerryHttpIngressOptions['resolveWorkspace']>[0]) {
      if (caller.sessionId !== sessionId || !withJournal(db => db.canFenceCanary(), true)) return null;
      const workspace = profile.resolveWorkspace(caller);
      if (!workspace) return null;
      return Object.freeze({ ...workspace, async checkStart(signal?: AbortSignal) {
        try { return !!await snapshot.inspectMetadata(signal) && !signal?.aborted; }
        catch { return false; }
      } });
    },
  });
}
