import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createCanaryApprovalFileReader } from './context-amplification-canary-approval.js';
import { amplificationCanaryScopeDigest } from './context-amplification-canary-profile.js';
import { createGitAmplificationSnapshot } from './context-amplification-git-source.js';
import { createLocalAmplification } from './context-amplification-local.js';
import { validAmplificationObjective } from './context-amplification-task.js';
import {
  composeAmplificationStagingCanary,
  isExternalAmplificationOperatorFile,
  parseAmplificationOperatorRoute,
  readAmplificationOperatorJson,
} from './context-amplification-operator-config.js';
import { AMPLIFIED_T3_MODE, openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';
import { hasAmplificationAccountingTrust, maxPublicationMeters, verifyAmplificationPublicationMeters } from './context-amplification-signed-usage.js';

/** Readback-only content ports: the audit never dispatches model work. */
function readbackOnlyContent() {
  return {
    async countReply(): Promise<number> { throw new Error('publication-readback-only'); },
    async authorize() { return null; },
    async *readSource(): AsyncGenerator<never> { throw new Error('publication-readback-only'); },
  };
}

/** Parse the operator config and resolve the staging canary it describes. */
function resolveStagedCanary(configPath: string, data: Record<string, unknown>, objectiveFile: string | undefined,
  meterFile: string | undefined):
  { route: NonNullable<ReturnType<typeof parseAmplificationOperatorRoute>>; scoped: NonNullable<ReturnType<typeof composeAmplificationStagingCanary>> } |
  { status: 'invalid-config' } {
  const route = parseAmplificationOperatorRoute(data);
  if (!route || !isExternalAmplificationOperatorFile(route.workspaceRoot, configPath)) return { status: 'invalid-config' };
  if (meterFile !== undefined && (!objectiveFile || !isAbsolute(meterFile) || !hasAmplificationAccountingTrust(data))) {
    return { status: 'invalid-config' };
  }
  const scoped = composeAmplificationStagingCanary(data, route, readbackOnlyContent());
  if (!scoped) return { status: 'invalid-config' };
  return { route, scoped };
}

/** Storage files must be distinct, absolute, and external to the workspace. */
function storageFilesProved(files: { journal: string; inbox: string; artifacts: string }, workspaceRoot: string): boolean {
  const identities = new Set<string>();
  for (const path of [files.journal, files.inbox, files.artifacts]) {
    if (!isAbsolute(path) || !isExternalAmplificationOperatorFile(workspaceRoot, path)) return false;
    const file = lstatSync(path), id = `${file.dev}:${file.ino}`;
    if (!file.isFile() || identities.has(id)) return false;
    identities.add(id);
  }
  return true;
}

/** Read and validate the operator-owned objective file. */
function readObjective(objectiveFile: string, workspaceRoot: string): string | { status: 'invalid-objective-file' } {
  try {
    if (!isAbsolute(objectiveFile) || !isExternalAmplificationOperatorFile(workspaceRoot, objectiveFile)) {
      return { status: 'invalid-objective-file' };
    }
    const raw = readAmplificationOperatorJson(objectiveFile) as { objective?: unknown } | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1 || !validAmplificationObjective(raw.objective)) {
      return { status: 'invalid-objective-file' };
    }
    return raw.objective;
  } catch { return { status: 'invalid-objective-file' }; }
}

/** Operator readback scoped to the configured publication. Not a replay,
 * attestation of answer correctness. The optional source audit requires a live grant. */
export async function verifyStagedPublication(configPath: string, data: Record<string, unknown>, runId: string,
  signal?: AbortSignal, objectiveFile?: string, meterFile?: string) {
  if (signal?.aborted) return { status: 'cancelled' } as const;
  const resolved = resolveStagedCanary(configPath, data, objectiveFile, meterFile);
  if ('status' in resolved) return resolved;
  const { route, scoped } = resolved;
  const { canary } = scoped;
  const content = readbackOnlyContent();
  const files = { ...canary.files, journal: route.journal };
  try {
    if (!storageFilesProved(files, route.workspaceRoot)) return { status: 'publication-storage-unproved' } as const;
    const identity = { runId, workspaceRoot: realpathSync(route.workspaceRoot) };
    const journal = openLocalAmplificationPublicationJournal(files.journal, true);
    try {
      if (journal.readRunMode(identity) !== AMPLIFIED_T3_MODE) return { status: 'publication-scope-unproved' } as const;
    } finally { journal.close(); }
    const scope = { runId, snapshotId: canary.baselineCommit, receiverId: canary.receiverId };
    if (objectiveFile === undefined) {
      return await createLocalAmplification(files, scope, canary.bounds, content).verifyPublishedEvidence(canary.publicationId, signal);
    }
    const source = createGitAmplificationSnapshot({ runId, workspaceRoot: identity.workspaceRoot,
      commit: canary.baselineCommit, sources: canary.sources, maxSourceBytes: canary.bounds.maxSourceBytes,
      maxInputBytes: canary.bounds.maxInputBytes });
    const approvalScope = {
      profileId: route.profileId, sessionId: scoped.sessionId, publicationId: canary.publicationId,
      receiverId: canary.receiverId, sourcePlanDigest: source.sourcePlanDigest,
    };
    const approval = canary.approvalFile && createCanaryApprovalFileReader(route.workspaceRoot, approvalScope, canary.approvalFile);
    const approved = () => approval?.() === runId;
    if (!approved()) return { status: 'source-audit-not-approved' } as const;
    const matchesOriginalCanary = (db: ReturnType<typeof openLocalAmplificationPublicationJournal>) =>
      db.canaryScope(identity, { publicationId: canary.publicationId, receiverId: canary.receiverId,
        snapshotId: canary.baselineCommit, sourcePlanDigest: source.sourcePlanDigest }, amplificationCanaryScopeDigest(approvalScope), 'match');
    if (meterFile !== undefined) {
      const original = openLocalAmplificationPublicationJournal(files.journal, true);
      try {
        if (!matchesOriginalCanary(original)) return { status: 'canary-scope-unproved' } as const;
      } finally { original.close(); }
    }
    const objective = readObjective(objectiveFile, route.workspaceRoot);
    if (typeof objective !== 'string') return objective;
    const local = createLocalAmplification(files, scope, canary.bounds, { ...source, countReply: content.countReply }, approved);
    const result = await local.verifyPublishedEvidenceAgainstSource(canary.publicationId, {
      objective, sourcePlanDigest: source.sourcePlanDigest, sources: canary.sources.map(s => s.id),
    }, signal, meterFile !== undefined);
    if (signal?.aborted) return { status: 'cancelled' } as const;
    if (!approved()) return { status: 'source-audit-not-approved' } as const;
    if (meterFile === undefined || result.status !== 'evidence-source-verified') return result;
    return verifyPublicationMeter(route, identity, files.journal, canary.publicationId, result, data, approved, signal, meterFile,
      matchesOriginalCanary, scope.snapshotId);
  } catch { return { status: 'publication-storage-unproved' } as const; }
}

/** Cross-check the publication meter against settled accounting. */
async function verifyPublicationMeter(route: { profileId: string }, identity: { runId: string; workspaceRoot: string },
  journalPath: string, publicationId: string, result: { status: string; pages?: number; accounting?: unknown },
  data: Record<string, unknown>, approved: () => boolean, signal: AbortSignal | undefined, meterFile: string,
  matchesOriginalCanary: (db: ReturnType<typeof openLocalAmplificationPublicationJournal>) => boolean, snapshotId: string) {
  const unproved = { status: 'publication-meter-unproved' } as const;
  let envelopes: unknown;
  try { envelopes = readAmplificationOperatorJson(meterFile, 1048576); }
  catch { return unproved; }
  const meterJournal = openLocalAmplificationPublicationJournal(journalPath, true);
  try {
    if (!matchesOriginalCanary(meterJournal)) return { status: 'canary-scope-unproved' } as const;
    const budget = meterJournal.listPublicationRequestBudgets(identity, publicationId, undefined, maxPublicationMeters);
    const meter = verifyAmplificationPublicationMeters(envelopes, {
      profileId: route.profileId, keyId: String(data.usageKeyId), publicKeyPem: String(data.usagePublicKeyPem),
    }, { runId: identity.runId, publicationId }, budget);
    if (signal?.aborted) return { status: 'cancelled' } as const;
    if (!approved()) return { status: 'source-audit-not-approved' } as const;
    if (meter.status !== 'publication-meter-evidence') return unproved;
    const published = 'accounting' in result ? result.accounting : undefined;
    const settled = meter.dispatches.reduce((total, { usage }) => total + usage.input + usage.output + usage.extraReasoning, 0);
    const runBudget = meterJournal.readRunBudget(identity);
    if (!published || typeof published !== 'object' || !('calls' in published) || !('settledTokens' in published) ||
        !Number.isSafeInteger(settled) || published.calls !== meter.dispatchCount || published.settledTokens !== settled ||
        !runBudget || runBudget.held !== 0 || runBudget.settled !== settled) return { status: 'publication-accounting-unproved' } as const;
    return { status: 'canary-evidence-verified', runId: identity.runId, publicationId, snapshotId, pages: result.pages,
      dispatchCount: meter.dispatchCount, costCurrency: meter.costCurrency, totalCostMicros: meter.totalCostMicros } as const;
  } finally { meterJournal.close(); }
}
