import { canonWs } from '@berrycode/engines';
import { amplificationCanaryApprovalSigningInput, type CanaryApprovalPayload, type CanaryApprovalScope } from './context-amplification-canary-approval.js';
import { amplificationCanaryScopeDigest } from './context-amplification-canary-profile.js';
import { createGitAmplificationSnapshot } from './context-amplification-git-source.js';
import { probeStagedBerryHttpIngress } from './context-amplification-http-ingress.js';
import { inspectAmplificationReception } from './context-amplification-journal-init.js';
import {
  composeAmplificationStagingCanary,
  isExternalAmplificationOperatorFile,
  parseAmplificationOperatorRoute,
} from './context-amplification-operator-config.js';
import { openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';
import { hasAmplificationAccountingTrust } from './context-amplification-signed-usage.js';

/** Read the pinned route from the journal and confirm it matches the probed contract. */
function readPinnedCanaryRoute(route: { journal: string; workspaceRoot: string }, ready: { contract: { routeRevision: string; budgetDigest: string } },
  canary: { baselineCommit: string }, scope: CanaryApprovalScope, runId: string):
  { pin: { routeRevision: string } } | { status: 'run-route-unproved' | 'canary-scope-unproved' | 'journal-unavailable' } {
  try {
    const journal = openLocalAmplificationPublicationJournal(route.journal, true);
    try {
      const identity = { runId, workspaceRoot: canonWs(route.workspaceRoot) };
      const pin = journal.readPinnedRoute(identity);
      if (!pin || pin.routeRevision !== ready.contract.routeRevision || pin.budgetDigest !== ready.contract.budgetDigest) {
        return { status: 'run-route-unproved' };
      }
      if (!journal.canaryScope(identity, { ...scope, snapshotId: canary.baselineCommit }, amplificationCanaryScopeDigest(scope), 'inspect')) {
        return { status: 'canary-scope-unproved' };
      }
      return { pin };
    } finally { journal.close(); }
  } catch { return { status: 'journal-unavailable' }; }
}

/** Prepare only unsigned bytes for an independent approval issuer. A route
 * pin does not certify the Run's real DSH session/baseline; those must be
 * reviewed by the operator and are rechecked by the actual host grant. */
export async function prepareAmplificationCanaryChallenge(configPath: string, data: Record<string, unknown>, runId: string,
  signal?: AbortSignal, now: () => number = Date.now) {
  if (signal?.aborted) return { status: 'cancelled' } as const;
  const route = parseAmplificationOperatorRoute(data);
  if (!route || !isExternalAmplificationOperatorFile(route.workspaceRoot, configPath)) return { status: 'invalid-config' } as const;
  if (!hasAmplificationAccountingTrust(data)) return { status: 'accounting-trust-unproved' } as const;
  const reception = inspectAmplificationReception(route.workspaceRoot, route.journal, data.inbox, data.artifacts);
  if (reception !== 'configured') return { status: reception };
  const scoped = composeAmplificationStagingCanary(data, route, { async countReply(): Promise<number> { throw new Error('offline-canary-challenge'); } });
  if (!scoped || !scoped.canary.approvalFile) return { status: 'invalid-config' } as const;
  const { keyId } = scoped.canary.approvalFile;
  const { profile, sessionId, canary } = scoped;
  const ready = await probeStagedBerryHttpIngress(profile, { workspaceRoot: route.workspaceRoot, sessionId }, signal, 'check');
  if (ready.status !== 'configured' || !('contract' in ready)) return { status: ready.status };
  const snapshot = createGitAmplificationSnapshot({ runId: 'canary-provisioning', workspaceRoot: route.workspaceRoot,
    commit: canary.baselineCommit, sources: canary.sources, maxSourceBytes: canary.bounds.maxSourceBytes,
    maxInputBytes: canary.bounds.maxInputBytes });
  const scope = { profileId: route.profileId, sessionId, publicationId: canary.publicationId, receiverId: canary.receiverId,
    sourcePlanDigest: snapshot.sourcePlanDigest };
  let sourceMetadata;
  const pinned = readPinnedCanaryRoute(route, ready, canary, scope, runId);
  if ('status' in pinned) return { status: pinned.status } as const;
  const pin = pinned.pin;
  try { sourceMetadata = await snapshot.inspectMetadata(signal); }
  catch { sourceMetadata = null; }
  if (signal?.aborted) return { status: 'cancelled' } as const;
  if (!sourceMetadata) return { status: 'source-metadata-unproved' } as const;
  const at = now(), expiresAtMs = at + 10 * 60 * 1000;
  if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(expiresAtMs)) return { status: 'clock-unavailable' } as const;
  const claims: CanaryApprovalPayload = { ...scope, runId, notBeforeMs: at, expiresAtMs };
  const bytes = Buffer.from(JSON.stringify(claims), 'utf8');
  return {
    status: 'unsigned-canary-challenge', keyId, baselineCommit: canary.baselineCommit, routeRevision: pin.routeRevision,
    sourceMetadata, claims, payload: bytes.toString('base64url'),
    signingInput: amplificationCanaryApprovalSigningInput(keyId, bytes).toString('base64url'),
  } as const;
}
