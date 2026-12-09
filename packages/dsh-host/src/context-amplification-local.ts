import { createAmplificationExcerptAudit, hasConsistentAmplificationEvidence, indexAmplificationEvidenceCoverage } from './context-amplification-evidence.js';
import {
  combinePublishedAmplificationCoverage,
  maxCoveragePublications,
  snapshotAmplificationSourceExtents,
  verifyPublishedAmplificationPartition,
  type PublishedCoverageFields,
} from './context-amplification-coverage.js';
import { amplificationMaterialsIdentity, snapshotAmplificationRanges } from './context-amplification-ranges.js';
import { maxAmplificationClaimPages } from './context-amplification-task.js';
import { openLocalAmplificationArtifacts } from './context-amplification-artifacts.js';
import type { AmplificationAdapter, AmplificationLimits } from './context-amplification-budget.js';
import { openLocalAmplificationInbox } from './context-amplification-inbox.js';
import {
  admitVerifiedAmplificationReadback,
  readAmplificationArtifact,
  readVerifiedAmplificationSources,
  type AmplificationHostBounds,
  type AmplificationHostPorts,
} from './context-amplification-host.js';
import { openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';
import type { AmplificationRunOptions } from './context-amplification-runner.js';

interface LocalFiles { readonly journal: string; readonly artifacts: string; readonly inbox: string }
interface AuthorizedScope { readonly runId: string; readonly snapshotId: string; readonly receiverId: string }
type Content = Pick<AmplificationHostPorts, 'authorize' | 'readSource' | 'countReply'> & {
  /** Optional narrower source reader for read-only evidence audits. */
  readonly authorizeSubset?: AmplificationHostPorts['authorize'];
};
type Journal = ReturnType<typeof openLocalAmplificationPublicationJournal>;
type Inbox = ReturnType<typeof openLocalAmplificationInbox>;
type CoverageRecord = PublishedCoverageFields & { readonly reason?: unknown; readonly evidenceOmitted?: unknown; readonly supplementEligibility?: unknown };
type PublishedEvidenceRecord = CoverageRecord & {
  readonly artifact?: unknown;
  readonly runId?: unknown;
  readonly snapshotId?: unknown;
  readonly claimPageRefs?: unknown;
  readonly calls?: unknown;
  readonly reservedTokens?: unknown;
  readonly settledTokens?: unknown;
  readonly heldTokens?: unknown;
  readonly claims?: unknown;
  readonly evidence?: unknown;
};
interface EvidenceSourceAuthority {
  readonly sourcePlanDigest: string;
  readonly objective?: string;
  /** If supplied, authorizes exactly these ordered source IDs. */
  readonly sources?: readonly string[];
}
type CoverageEntry = { id: string; result: CoverageRecord };
const isSupplementEligible = (result: CoverageRecord) => result.status === 'partial' && result.supplementEligibility === 'known-outcome/v1';
const hasEvidenceDeliveryFailure = (result: CoverageRecord) => result.status === 'partial' &&
  (result.extractionCoverage === 'complete' || result.evidenceOmitted === 'claim-union-budget' ||
    result.reason === 'claim-page-byte-budget' || result.reason === 'claim-page-artifact-unproved');
const publicationIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isPublicationId = (id: unknown): id is string => typeof id === 'string' && publicationIdPattern.test(id);
const defaultEvidenceAuditBytes = 8 * 1024 * 1024;
const positiveSize = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const unavailable = { status: 'local-storage-unavailable' } as const;
const evidenceUnproved = { status: 'evidence-storage-unproved' } as const;

/** Host-only local composition. Paths and scope must come from trusted host
 * configuration/authorization, not the model or the tool request. Does not
 * provision missing state or register a command. Each operation owns its handles. */
export function createLocalAmplification(
  files: LocalFiles, authorized: AuthorizedScope, rawBounds: AmplificationHostBounds, content: Content,
  stillCurrent?: () => boolean,
) {
  const paths = { ...files }, bounds = { ...rawBounds };
  const scope = Object.freeze({ runId: authorized.runId, snapshotId: authorized.snapshotId });
  const receiverId = authorized.receiverId;
  // Capture the trusted content capabilities, not arbitrary port overrides.
  const authorize = content.authorize.bind(content), readSource = content.readSource.bind(content);
  const countReply = content.countReply.bind(content);
  const authorizeSubset = content.authorizeSubset?.bind(content);
  async function withStores<T>(signal: AbortSignal | undefined, use: (journal: Journal, inbox: Inbox) => Promise<T>, readOnly = false) {
    if (signal?.aborted) return { status: 'cancelled' } as const;
    if (stillCurrent && !stillCurrent()) return { status: 'session-detached' } as const;
    let journal: Journal | undefined, inbox: Inbox | undefined;
    let artifacts: ReturnType<typeof openLocalAmplificationArtifacts> | undefined;
    try {
      try {
        journal = openLocalAmplificationPublicationJournal(paths.journal, readOnly);
        artifacts = openLocalAmplificationArtifacts(paths.artifacts, scope, readOnly);
        inbox = openLocalAmplificationInbox(paths.inbox, {
          authorize, readSource, countReply, putArtifact: artifacts.putArtifact, readArtifact: artifacts.readArtifact,
        }, readOnly);
      } catch { return unavailable; }
      if (inbox.receiverId !== receiverId) return { status: 'receiver-mismatch' } as const;
      if (stillCurrent) {
        const append = inbox.appendReplyIfCurrent;
        inbox.appendReplyIfCurrent = function (reply, abort, binding) {
          return stillCurrent() ? append.call(this, reply, abort, binding) : 'not-written';
        };
      }
      return await use(journal, inbox);
    } finally {
      try { inbox?.close(); }
      finally { try { artifacts?.close(); } finally { journal?.close(); } }
    }
  }
  function verifiedWire(publicationId: string, journal: Journal, inbox: Inbox): string | null {
    const binding = journal.confirmedBinding(publicationId, scope, receiverId);
    return binding && inbox.readPublished(binding, scope, bounds.maxReplyBytes);
  }
  function parseReference(raw: unknown) {
    const ref = raw as Partial<Parameters<typeof readAmplificationArtifact>[1]> | null;
    if (!ref || ref.runId !== scope.runId || ref.snapshotId !== scope.snapshotId || typeof ref.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.key !== ref.sha256 || !positiveSize(ref.bytes) ||
        !positiveSize(bounds.maxArtifactBytes) || ref.bytes > bounds.maxArtifactBytes) return null;
    return { ...scope, key: ref.key, sha256: ref.sha256, bytes: ref.bytes };
  }
  async function readReference(raw: unknown, inbox: Inbox, signal?: AbortSignal): Promise<string | null> {
    const ref = parseReference(raw);
    return ref ? readAmplificationArtifact(scope, ref, bounds.maxArtifactBytes, inbox, signal) : null;
  }
  async function followResultReference(envelope: { status?: unknown; reason?: unknown; artifact?: unknown }, inbox: Inbox,
    signal?: AbortSignal): Promise<string | null> {
    const body = await readReference(envelope.artifact, inbox, signal);
    if (!body) return null;
    const result = JSON.parse(body) as { status?: unknown; reason?: unknown } | null;
    return result && !Object.hasOwn(result, 'artifact') && result.status === envelope.status && result.reason === envelope.reason
      ? body : null;
  }
  async function readResult(publicationId: string, journal: Journal, inbox: Inbox, signal?: AbortSignal) {
    const wire = verifiedWire(publicationId, journal, inbox);
    if (!wire) return null;
    return decodePublishedResult(wire, inbox, signal);
  }
  async function decodePublishedResult(wire: string, inbox: Inbox, signal?: AbortSignal) {
    const envelope = JSON.parse(wire) as PublishedEvidenceRecord | null;
    if (!envelope) return null;
    if (!Object.hasOwn(envelope, 'artifact')) return envelope;
    const full = await followResultReference(envelope, inbox, signal);
    return full ? JSON.parse(full) as typeof envelope : null;
  }
  async function readCoverageFields(id: string, journal: Journal, inbox: Inbox, signal?: AbortSignal): Promise<CoverageRecord | null> {
    const result = await readResult(id, journal, inbox, signal);
    if (!result || signal?.aborted || (stillCurrent && !stillCurrent())) return null;
    const {
      status, reason, evidenceOmitted, materialsIdentity, supplementOf, requestedRanges, covered, uncovered,
      sourceExtents, supplementEligibility, extractionCoverage,
    } = result;
    return {
      status, reason, evidenceOmitted, materialsIdentity, supplementOf, requestedRanges, covered, uncovered,
      sourceExtents, supplementEligibility, extractionCoverage,
    };
  }
  /** A stored claim-page record must match its manifest and be internally consistent. */
  function claimPageRecordValid(record: (PublishedEvidenceRecord & { kind?: unknown; page?: unknown; totalPages?: unknown; partialReason?: unknown }) | null,
    manifest: PublishedEvidenceRecord, page: number, totalPages: number,
    covered: NonNullable<ReturnType<typeof indexAmplificationEvidenceCoverage>>,
    audit: ReturnType<typeof createAmplificationExcerptAudit>, sharedAudit: boolean): boolean {
    if (record?.kind !== 'claim-page/v1' || record.runId !== scope.runId || record.snapshotId !== scope.snapshotId ||
        record.page !== page || record.totalPages !== totalPages || Object.hasOwn(record, 'artifact') ||
        Object.hasOwn(record, 'claimPageRefs')) return false;
    if (manifest.status === 'partial' ? typeof manifest.reason === 'string' && record.partialReason === manifest.reason
      : record.partialReason === undefined) {
      return hasConsistentAmplificationEvidence(record, true, covered, audit.record) && (sharedAudit || audit.isConsistent());
    }
    return false;
  }
  async function readEvidencePage(manifest: PublishedEvidenceRecord, page: number, inbox: Inbox,
    covered: NonNullable<ReturnType<typeof indexAmplificationEvidenceCoverage>>, signal?: AbortSignal,
    sharedAudit?: ReturnType<typeof createAmplificationExcerptAudit>): Promise<string | null> {
    const pages = manifest.claimPageRefs;
    if ((manifest.status !== 'complete' && manifest.status !== 'partial') || !Array.isArray(pages) ||
        pages.length < page || pages.length > maxAmplificationClaimPages) return null;
    const body = await readReference(pages[page - 1], inbox, signal);
    if (!body || signal?.aborted || (stillCurrent && !stillCurrent())) return null;
    const record = JSON.parse(body) as (PublishedEvidenceRecord & { kind?: unknown; page?: unknown; totalPages?: unknown; partialReason?: unknown }) | null;
    const audit = sharedAudit ?? createAmplificationExcerptAudit();
    return claimPageRecordValid(record, manifest, page, pages.length, covered, audit, sharedAudit !== undefined) ? body : null;
  }
  /** The published extents must match the authorized source plan and mapping. */
  function sourceAuthorityMatches(published: PublishedEvidenceRecord, authority: EvidenceSourceAuthority,
    expected: NonNullable<ReturnType<typeof snapshotAmplificationSourceExtents>>): boolean {
    if (typeof authority.sourcePlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(authority.sourcePlanDigest) ||
        (stillCurrent && !stillCurrent())) return false;
    const ids = expected.map(e => e.id), authorizedIds = authority.sources;
    if (authorizedIds && (authorizedIds.length !== ids.length || ids.some((id, i) => id !== authorizedIds[i]))) {
      return false;
    }
    return published.materialsIdentity === amplificationMaterialsIdentity(authority.sourcePlanDigest, ids, authority.objective);
  }
  async function verifyEvidenceSources(published: PublishedEvidenceRecord, audit: ReturnType<typeof createAmplificationExcerptAudit>,
    authority: EvidenceSourceAuthority, signal?: AbortSignal) {
    const sourceUnproved = { status: 'evidence-source-unproved' } as const;
    const expected = snapshotAmplificationSourceExtents(published.sourceExtents);
    if (!expected || !sourceAuthorityMatches(published, authority, expected)) return sourceUnproved;
    const ids = expected.map(e => e.id);
    // The complete mapping and task identity above remain mandatory.
    // Only then project the underlying source reads to the citations.
    const cited = audit.citedSourceIds();
    if (cited.size === 0) return { status: 'evidence-not-published' } as const;
    const citedExtents = expected.filter(e => cited.has(e.id));
    if (!positiveSize(bounds.maxSources) || ids.length > bounds.maxSources || citedExtents.length !== cited.size) return sourceUnproved;
    const auditedExtents = authorizeSubset ? citedExtents : expected;
    const authorizeAudit = authorizeSubset ?? authorize;
    const verified = await readVerifiedAmplificationSources({ ...scope, sources: auditedExtents.map(e => e.id) }, bounds, {
      async authorize(request, abort) {
        if (abort?.aborted || (stillCurrent && !stillCurrent())) return null;
        const manifest = await authorizeAudit(request, abort);
        return stillCurrent && !stillCurrent() ? null : manifest;
      },
      async *readSource(snapshot, ref, abort) {
        if (abort?.aborted || (stillCurrent && !stillCurrent())) return;
        yield* readSource(snapshot, ref, abort);
      },
    }, auditedExtents, signal);
    if (signal?.aborted || verified.status === 'cancelled') return { status: 'cancelled' } as const;
    if (stillCurrent && !stillCurrent()) return sourceUnproved;
    if (verified.status !== 'verified-sources') return { ...sourceUnproved, reason: verified.status } as const;
    return audit.matchesSources(verified.sources) ? { status: 'evidence-source-verified' } as const
      : { status: 'evidence-source-mismatch' } as const;
  }
  async function readVerifiedClaimPage(publicationId: string, page: number, journal: Journal, inbox: Inbox, signal?: AbortSignal,
    sourceAuthority?: EvidenceSourceAuthority) {
    const unproved = { status: 'published-claim-page-unproved' } as const;
    if (!Number.isSafeInteger(page) || page < 1 || page > maxAmplificationClaimPages) return unproved;
    try {
      const wire = verifiedWire(publicationId, journal, inbox);
      if (!wire) return { status: 'published-result-unproved' } as const;
      const manifest = await decodePublishedResult(wire, inbox, signal);
      if (signal?.aborted) return { status: 'cancelled' } as const;
      if (!manifest || manifest.runId !== scope.runId || manifest.snapshotId !== scope.snapshotId) return unproved;
      const covered = indexAmplificationEvidenceCoverage(manifest.covered);
      if (!covered) return unproved;
      const audit = sourceAuthority ? createAmplificationExcerptAudit() : undefined;
      const body = await readEvidencePage(manifest, page, inbox, covered, signal, audit);
      if (signal?.aborted) return { status: 'cancelled' } as const;
      if (!body || (audit && !audit.isConsistent())) return unproved;
      if (sourceAuthority && audit) {
        const verified = await verifyEvidenceSources(manifest, audit, sourceAuthority, signal);
        if (verified.status !== 'evidence-source-verified') return verified;
      }
      return { status: 'published-claim-page', wire: body } as const;
    } catch { return signal?.aborted ? { status: 'cancelled' } as const : unproved; }
  }
  /** Load the published envelope under the aggregate audit byte budget. */
  async function loadPublishedEnvelope(journal: Journal, inbox: Inbox, publicationId: string, signal?: AbortSignal):
    Promise<{ failure: { readonly status: 'evidence-storage-unproved' } | { readonly status: 'evidence-audit-budget' } } |
    { result: PublishedEvidenceRecord | null; remaining: number }> {
    const unproved = evidenceUnproved;
    const budget = { status: 'evidence-audit-budget' } as const;
    let remaining = bounds.maxEvidenceAuditBytes === undefined ? defaultEvidenceAuditBytes : bounds.maxEvidenceAuditBytes;
    if (!positiveSize(remaining)) return { failure: budget };
    if (!positiveSize(bounds.maxReplyBytes)) return { failure: unproved };
    const binding = journal.confirmedBinding(publicationId, scope, receiverId);
    if (!binding) return { failure: unproved };
    const inboxBytes = inbox.readPublishedBytes(binding);
    if (inboxBytes === null || inboxBytes > bounds.maxReplyBytes) return { failure: unproved };
    if (inboxBytes > remaining) return { failure: budget };
    const wire = inbox.readPublished(binding, scope, inboxBytes);
    if (!wire || Buffer.byteLength(wire, 'utf8') !== inboxBytes) return { failure: unproved };
    remaining -= inboxBytes;
    let result = JSON.parse(wire) as PublishedEvidenceRecord | null;
    if (result && Object.hasOwn(result, 'artifact')) {
      const ref = parseReference(result.artifact);
      if (!ref) return { failure: unproved };
      if (ref.bytes > remaining) return { failure: budget };
      remaining -= ref.bytes;
      const manifest = await followResultReference(result, inbox, signal);
      result = manifest ? JSON.parse(manifest) as PublishedEvidenceRecord : null;
    }
    return { result, remaining };
  }
  function verifyEvidence(publicationId: string, signal?: AbortSignal, sourceAuthority?: EvidenceSourceAuthority, requireComplete = false) {
    const unproved = evidenceUnproved;
    const authority = sourceAuthority && { ...sourceAuthority, ...(sourceAuthority.sources ? { sources: sourceAuthority.sources.slice() } : {}) };
    if (!isPublicationId(publicationId)) return Promise.resolve(unproved);
    return withStores(signal, async (journal, inbox) => {
      try {
        const loaded = await loadPublishedEnvelope(journal, inbox, publicationId, signal);
        if ('failure' in loaded) return loaded.failure;
        let { result, remaining } = loaded;
        if (signal?.aborted) return { status: 'cancelled' } as const;
        if (!result || (stillCurrent && !stillCurrent()) || result.runId !== scope.runId || result.snapshotId !== scope.snapshotId ||
            (result.status !== 'complete' && result.status !== 'partial')) return unproved;
        if (requireComplete && result.status !== 'complete') return { status: 'publication-incomplete' } as const;
        const audit = createAmplificationExcerptAudit();
        async function finish(pages: number, published: PublishedEvidenceRecord) {
          if (!audit.isConsistent()) return unproved;
          if (!authority) return { status: 'evidence-storage-verified', pages } as const;
          const source = await verifyEvidenceSources(published, audit, authority, signal);
          if (source.status !== 'evidence-source-verified') return source;
          if (!requireComplete) return { ...source, pages } as const;
          const { calls, reservedTokens, settledTokens, heldTokens } = published;
          if (!positiveSize(calls) || !positiveSize(reservedTokens) || !positiveSize(settledTokens) || heldTokens !== 0 || reservedTokens !== settledTokens) {
            return { status: 'publication-accounting-unproved' } as const;
          }
          return { ...source, pages, accounting: { calls, settledTokens } } as const;
        }
        const paged = Object.hasOwn(result, 'claimPageRefs');
        if (!paged && !Object.hasOwn(result, 'claims') && !Object.hasOwn(result, 'evidence')) return { status: 'evidence-not-published' } as const;
        const covered = indexAmplificationEvidenceCoverage(result.covered);
        if (!covered) return unproved;
        if (!paged) {
          return hasConsistentAmplificationEvidence(result, false, covered, audit.record) ? await finish(0, result) : unproved;
        }
        return verifyPagedEvidence(result, inbox, covered, audit, remaining, signal, finish);
      } catch { return signal?.aborted ? { status: 'cancelled' } as const : unproved; }
    }, true);
  }
  /** Verify every declared page against the manifest and the shared audit. */
  async function verifyPagedEvidence(result: PublishedEvidenceRecord, inbox: Inbox,
    covered: NonNullable<ReturnType<typeof indexAmplificationEvidenceCoverage>>,
    audit: ReturnType<typeof createAmplificationExcerptAudit>, remaining: number, signal: AbortSignal | undefined,
    finish: (pages: number, published: PublishedEvidenceRecord) => Promise<{ readonly status: string; [key: string]: unknown }>) {
    const unproved = evidenceUnproved;
    const refs = result.claimPageRefs;
    if (!Array.isArray(refs) || refs.length === 0 || refs.length > maxAmplificationClaimPages ||
        Object.hasOwn(result, 'claims') || Object.hasOwn(result, 'evidence')) return unproved;
    // Preflight all declared page sizes before opening even the first
    // one. The artifact reader then verifies exactly those lengths.
    for (const raw of refs) {
      const ref = parseReference(raw);
      if (!ref) return unproved;
      if (ref.bytes > remaining) return { status: 'evidence-audit-budget' } as const;
      remaining -= ref.bytes;
    }
    for (let page = 1; page <= refs.length; page++) {
      const body = await readEvidencePage(result, page, inbox, covered, signal, audit);
      if (signal?.aborted) return { status: 'cancelled' } as const;
      if (!body) return unproved;
    }
    return finish(refs.length, result);
  }
  /** Walk the supplement ancestry, keeping the prospective child ID out of it
   * and reserving one entry so its chain remains readable later. */
  async function collectSupplementChain(sourcePublicationId: string, publicationId: string, identity: string,
    journal: Journal, inbox: Inbox, signal?: AbortSignal):
    Promise<{ chain: CoverageEntry[] } | { status: 'cancelled' | 'supplement-source-unproved' }> {
    const chain: CoverageEntry[] = [];
    const seen = new Set([publicationId]);
    let ancestor: unknown = sourcePublicationId;
    while (ancestor !== undefined) {
      if (!isPublicationId(ancestor) || seen.has(ancestor) || chain.length >= maxCoveragePublications - 1) {
        return { status: 'supplement-source-unproved' };
      }
      const currentId: string = ancestor;
      seen.add(currentId);
      const result = await readCoverageFields(currentId, journal, inbox, signal);
      if (signal?.aborted) return { status: 'cancelled' };
      if (!result || !isSupplementEligible(result) || result.materialsIdentity !== identity) {
        return { status: 'supplement-source-unproved' };
      }
      chain.push({ id: currentId, result });
      ancestor = result.supplementOf;
    }
    return { chain };
  }
  return {
    run(publicationId: string, sources: readonly string[], limits: AmplificationLimits,
      options: AmplificationRunOptions, adapter: AmplificationAdapter<unknown>, signal?: AbortSignal, sourcePlanDigest?: string) {
      return withStores(signal, (journal, inbox) => journal.runAndPublish(publicationId, { ...scope, sources },
        limits, options, bounds, inbox, adapter, signal, sourcePlanDigest));
    },
    /** Host-authorized only. Derives work from a confirmed partial publication,
     * not caller-supplied offsets. Produces an independent scoped publication. */
    supplement(sourcePublicationId: string, publicationId: string, sources: readonly string[], limits: AmplificationLimits,
      options: AmplificationRunOptions, adapter: AmplificationAdapter<unknown>, sourcePlanDigest: string, signal?: AbortSignal) {
      const ids = [...sources], policy = { ...limits }, settings = { ...options };
      return withStores(signal, async (journal, inbox) => {
        const unproved = { status: 'supplement-source-unproved' } as const;
        if (!isPublicationId(sourcePublicationId) || !isPublicationId(publicationId) || sourcePublicationId === publicationId ||
            typeof sourcePlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(sourcePlanDigest) ||
            settings.responseFormat !== 'claim-union/v1' || settings.extractRanges !== undefined) return unproved;
        const identity = amplificationMaterialsIdentity(sourcePlanDigest, ids, settings.objective);
        let target: ReturnType<typeof snapshotAmplificationRanges>;
        let partition: ReturnType<typeof verifyPublishedAmplificationPartition>;
        try {
          const walked = await collectSupplementChain(sourcePublicationId, publicationId, identity, journal, inbox, signal);
          if ('status' in walked) return walked.status === 'cancelled' ? { status: 'cancelled' } as const : unproved;
          const parent = walked.chain[0]!.result;
          // Host-selected root ranges can be repaired, but only the public
          // full-source coverage path may claim whole-snapshot coverage.
          if (combinePublishedAmplificationCoverage(walked.chain.reverse(), true)?.status !== 'coverage-partial') return unproved;
          target = snapshotAmplificationRanges(parent.uncovered, ids);
          partition = verifyPublishedAmplificationPartition(parent);
        } catch { return signal?.aborted ? { status: 'cancelled' } as const : unproved; }
        const expected = partition?.extents;
        if (!target || !expected || expected.length !== ids.length || expected.some((e, i) => e.id !== ids[i]) ||
            (stillCurrent && !stillCurrent())) return unproved;
        return journal.runAndPublish(publicationId, { ...scope, sources: ids }, policy, { ...settings, extractRanges: target },
          bounds, inbox, adapter, signal, sourcePlanDigest, sourcePublicationId, expected);
      });
    },
    /** Read-only coverage across the original publication and a linear chain. */
    readCombinedCoverage(rootPublicationId: string, supplements: readonly string[], signal?: AbortSignal) {
      const unproved = { status: 'combined-coverage-unproved' } as const;
      if (!Array.isArray(supplements) || supplements.length >= maxCoveragePublications) return Promise.resolve(unproved);
      const ids = [rootPublicationId, ...supplements];
      if (new Set(ids).size !== ids.length || !ids.every(isPublicationId)) {
        return Promise.resolve(unproved);
      }
      return withStores(signal, async (journal, inbox) => {
        try {
          const chain: CoverageEntry[] = [];
          for (const id of ids) {
            const result = await readCoverageFields(id, journal, inbox, signal);
            if (signal?.aborted) return { status: 'cancelled' } as const;
            if (!result) return unproved;
            chain.push({ id, result });
          }
          const combined = combinePublishedAmplificationCoverage(chain);
          if (!combined) return unproved;
          let reason: 'supplement-eligible' | 'supplement-ineligible' | 'evidence-delivery-incomplete' | undefined;
          if (combined.status === 'coverage-partial') {
            const tail = chain.at(-1)!.result;
            const extents = snapshotAmplificationSourceExtents(tail.sourceExtents);
            // Eligibility of the durable record only. Authorization, remaining
            // budget, and current source verification still gate dispatch.
            const eligible = chain.length < maxCoveragePublications && extents && extents.length <= bounds.maxSources &&
              chain.every(({ result }) => isSupplementEligible(result)) && snapshotAmplificationRanges(tail.uncovered, extents.map(e => e.id));
            reason = eligible ? 'supplement-eligible' : 'supplement-ineligible';
          } else if (chain.some(({ result }) => hasEvidenceDeliveryFailure(result))) {
            reason = 'evidence-delivery-incomplete';
          }
          return { ...combined, publicationIds: ids, ...(reason === undefined ? {} : { reason }) };
        } catch { return signal?.aborted ? { status: 'cancelled' } as const : unproved; }
      });
    },
    resume(publicationId: string, signal?: AbortSignal) {
      return withStores(signal, (journal, inbox) => journal.resumePublication(publicationId, scope, bounds, inbox, signal));
    },
    /** Historical read only; the returned wire is not an append permit. */
    readPublished(publicationId: string, signal?: AbortSignal) {
      return withStores(signal, async (journal, inbox) => {
        try {
          const wire = verifiedWire(publicationId, journal, inbox);
          return wire === null ? { status: 'published-result-unproved' } as const : { status: 'published', wire } as const;
        } catch { return { status: 'published-result-unproved' } as const; }
      });
    },
    /** Follow only the single reference in a verified publication. Historical
     * artifact bytes are not an append permit or a main-window token check. */
    readPublishedArtifact(publicationId: string, signal?: AbortSignal) {
      return withStores(signal, async (journal, inbox) => {
        const unproved = { status: 'published-artifact-unproved' } as const;
        try {
          const wire = verifiedWire(publicationId, journal, inbox);
          if (wire === null) return { status: 'published-result-unproved' } as const;
          const envelope = JSON.parse(wire) as { status?: unknown; reason?: unknown; artifact?: unknown } | null;
          if (!envelope || !Object.hasOwn(envelope, 'artifact')) return { status: 'no-published-artifact' } as const;
          const body = await followResultReference(envelope, inbox, signal);
          if (signal?.aborted) return { status: 'cancelled' } as const;
          if (body === null) return unproved;
          return { status: 'published-artifact', wire: body } as const;
        } catch { return signal?.aborted ? { status: 'cancelled' } as const : unproved; }
      });
    },
    /** Verify stored evidence under the aggregate byte budget; no source I/O. */
    verifyPublishedEvidence(publicationId: string, signal?: AbortSignal) {
      return verifyEvidence(publicationId, signal);
    },
    /** Separate host-authorized option: compare quotes to the authorized,
     * digest-verified immutable source plan. Does not re-extract claims. */
    verifyPublishedEvidenceAgainstSource(publicationId: string, authority: EvidenceSourceAuthority, signal?: AbortSignal, requireComplete = false) {
      if (signal?.aborted) return Promise.resolve({ status: 'cancelled' } as const);
      if (!authority || typeof authority.sourcePlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(authority.sourcePlanDigest)) {
        return Promise.resolve({ status: 'evidence-source-unproved' } as const);
      }
      return verifyEvidence(publicationId, signal, authority, requireComplete);
    },
    /** Read one published claim page (1-based), never an arbitrary artifact. */
    readPublishedClaimPage(publicationId: string, page: number, signal?: AbortSignal) {
      return withStores(signal, (journal, inbox) => readVerifiedClaimPage(publicationId, page, journal, inbox, signal));
    },
    /** Explicit host-only delivery. The operation returns status, not page text.
     * A new publication ID deduplicates the append, not the source publication. */
    publishClaimPage(sourcePublicationId: string, page: number, publicationId: string, signal?: AbortSignal) {
      return withStores(signal, (journal, inbox) => journal.publishPageDelivery(publicationId, sourcePublicationId, page, scope, inbox,
        () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => {
          const source = await readVerifiedClaimPage(sourcePublicationId, page, journal, inbox, signal);
          return source.status === 'published-claim-page' && (!stillCurrent || stillCurrent())
            ? JSON.stringify({ kind: 'claim-page-delivery/v1', sourcePublicationId, page: JSON.parse(source.wire) }) : null;
        }, signal), signal));
    },
    /** Verify only the selected page against the original snapshot before
     * counting or appending. Ordinary page delivery stays independent. */
    publishSourceVerifiedClaimPage(sourcePublicationId: string, page: number, publicationId: string,
      authority: EvidenceSourceAuthority, signal?: AbortSignal) {
      if (signal?.aborted) return Promise.resolve({ status: 'cancelled' } as const);
      if (!authority || typeof authority.sourcePlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(authority.sourcePlanDigest) ||
          (authority.sources !== undefined && (!Array.isArray(authority.sources) || !authority.sources.length))) {
        return Promise.resolve({ status: 'evidence-source-unproved' } as const);
      }
      const pinned = { ...authority, ...(authority.sources ? { sources: authority.sources.slice() } : {}) };
      const key = amplificationMaterialsIdentity(pinned.sourcePlanDigest, pinned.sources ?? [], pinned.objective);
      return withStores(signal, async (journal, inbox) => {
        let failure: { readonly status: string; readonly reason?: string } | undefined;
        const result = await journal.publishPageDelivery(publicationId, sourcePublicationId, page, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => {
            const source = await readVerifiedClaimPage(sourcePublicationId, page, journal, inbox, signal, pinned);
            if (source.status !== 'published-claim-page') {
              failure = source;
              return null;
            }
            if (stillCurrent && !stillCurrent()) return null;
            return JSON.stringify({ kind: 'claim-page-source-verified-delivery/v1', sourcePublicationId, page: JSON.parse(source.wire) });
          }, signal), signal, key);
        return result.status === 'published-claim-page-unproved' && failure ? failure : result;
      });
    },
    reconcile(publicationId: string, signal?: AbortSignal) {
      return withStores(signal, async (journal, inbox) => ({ status: await journal.reconcile(publicationId, inbox, signal, scope) }));
    },
  };
}
