import { maxCoveragePublications } from './context-amplification-coverage.js';
import { maxAmplificationClaimPages } from './context-amplification-task.js';
import { createLocalAmplification } from './context-amplification-local.js';
import type { AmplificationAdapter, AmplificationLimits } from './context-amplification-budget.js';
import type { AmplificationRunOptions } from './context-amplification-runner.js';

export type LocalAmplificationRequest = Readonly<{ op: 'run'; publicationId: string; sources: readonly string[] }> |
  Readonly<{ op: 'supplement'; publicationId: string; sourcePublicationId: string; sources: readonly string[] }> |
  Readonly<{ op: 'verify-source'; publicationId: string; sources: readonly string[] }> |
  Readonly<{ op: 'coverage'; publicationId: string; supplements: readonly string[] }> |
  Readonly<{ op: 'resume' | 'reconcile' | 'verify-evidence'; publicationId: string }> |
  Readonly<{ op: 'publish-verified-page'; publicationId: string; sourcePublicationId: string; page: number; sources: readonly string[] }> |
  Readonly<{ op: 'publish-page'; publicationId: string; sourcePublicationId: string; page: number }>;
export function isAmplificationComputeRequest(request: LocalAmplificationRequest): request is Extract<LocalAmplificationRequest, { op: 'run' | 'supplement' }> {
  return request.op === 'run' || request.op === 'supplement';
}
type LocalArgs = Parameters<typeof createLocalAmplification>;
export interface LocalAmplificationGrant {
  readonly files: LocalArgs[0];
  readonly scope: LocalArgs[1];
  readonly bounds: LocalArgs[2];
  readonly content: LocalArgs[3];
  readonly stillCurrent?: () => boolean;
  /** Trusted session gate. Covers the whole compute/publication operation. */
  readonly acquireCompute?: () => (() => void) | 'run-busy' | 'tool-not-authorized';
  /** Explicit per-call write grant. Other read/recovery grants don't imply this. */
  readonly allowPagePublication?: true;
  readonly allowSupplement?: true;
  /** Allows checking only the publication chain approved for this call. */
  readonly allowCoverage?: true;
  /** Allows scanning evidence for this one publication, not delivering it. */
  readonly allowEvidenceVerification?: true;
  /** Independent source-read authority, not implied by evidence verification. */
  readonly sourceVerification?: Omit<Parameters<ReturnType<typeof createLocalAmplification>['verifyPublishedEvidenceAgainstSource']>[1], 'sources'>;
  /** Host-only identity of the authorized mappings underlying the opaque IDs. */
  readonly sourcePlanDigest?: string;
  readonly compute?: Readonly<{
    limits: AmplificationLimits;
    options: AmplificationRunOptions;
    adapter: AmplificationAdapter<unknown>;
  }>;
}

const publicationIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const sourceIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const statusOnly = ({ status, reason }: { status: string; reason?: string }) =>
  reason === undefined ? { status } : { status, reason };

/** Collect unique, well-formed source IDs (also bounds the parse work). */
function validSourceIds(sources: readonly unknown[]): string[] | null {
  const ids: string[] = [];
  for (let i = 0; i < sources.length; i++) {
    const id: unknown = sources[i];
    if (!Object.hasOwn(sources, i) || typeof id !== 'string' || !sourceIdPattern.test(id)) return null;
    ids.push(id);
  }
  return new Set(ids).size === ids.length ? ids : null;
}

/** The supplement/page target must be a different, well-formed publication ID. */
function checkedSourcePublicationId(raw: Record<string, unknown>, publicationId: string): string | null {
  const { sourcePublicationId } = raw;
  if (!Object.hasOwn(raw, 'sourcePublicationId') || typeof sourcePublicationId !== 'string' ||
      !publicationIdPattern.test(sourcePublicationId) || sourcePublicationId === publicationId) return null;
  return sourcePublicationId;
}

function parseCoverageRequest(raw: Record<string, unknown>, keys: readonly (string | symbol)[], publicationId: string): LocalAmplificationRequest | null {
  const { op, supplements } = raw;
  if (keys.length !== 3 || !Object.hasOwn(raw, 'supplements') || !Array.isArray(supplements) ||
      supplements.length >= maxCoveragePublications) return null;
  const seen = new Set([publicationId]), ids: string[] = [];
  for (let i = 0; i < supplements.length; i++) {
    const id: unknown = supplements[i];
    if (!Object.hasOwn(supplements, i) || typeof id !== 'string' || !publicationIdPattern.test(id) || seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return Object.freeze({ op: 'coverage', publicationId, supplements: Object.freeze(ids) });
}

function parsePublishPageRequest(raw: Record<string, unknown>, keys: readonly (string | symbol)[], publicationId: string): LocalAmplificationRequest | null {
  const { op, sourcePublicationId, page } = raw;
  if (keys.length !== 4 || !Object.hasOwn(raw, 'sourcePublicationId') || !Object.hasOwn(raw, 'page') ||
      typeof sourcePublicationId !== 'string' || !publicationIdPattern.test(sourcePublicationId) || sourcePublicationId === publicationId ||
      typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > maxAmplificationClaimPages) return null;
  return Object.freeze({ op: 'publish-page', publicationId, sourcePublicationId, page });
}

function parseSourcesRequest(raw: Record<string, unknown>, keys: readonly (string | symbol)[], publicationId: string,
  op: 'run' | 'supplement' | 'verify-source' | 'publish-verified-page', sources: unknown): LocalAmplificationRequest | null {
  // Bound parsing work separately from the per-run host-supplied source cap.
  if (keys.length !== (op === 'publish-verified-page' ? 5 : op === 'supplement' ? 4 : 3) || !Object.hasOwn(raw, 'sources') || !Array.isArray(sources) ||
      sources.length === 0 || sources.length > 256) return null;
  const ids = validSourceIds(sources);
  if (!ids) return null;
  const sourceIds = Object.freeze(ids);
  if (op === 'run' || op === 'verify-source') return Object.freeze({ op, publicationId, sources: sourceIds });
  const sourcePublicationId = checkedSourcePublicationId(raw, publicationId);
  if (sourcePublicationId === null) return null;
  if (op === 'publish-verified-page') {
    const { page } = raw;
    if (!Object.hasOwn(raw, 'page') || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > maxAmplificationClaimPages) return null;
    return Object.freeze({ op, publicationId, sourcePublicationId, page, sources: sourceIds });
  }
  return Object.freeze({ op, publicationId, sourcePublicationId, sources: sourceIds });
}

function parseRequest(raw: unknown): LocalAmplificationRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { op, publicationId, sources } = raw as Record<string, unknown>;
  if (!Object.hasOwn(raw, 'op') || !Object.hasOwn(raw, 'publicationId') ||
      typeof publicationId !== 'string' || !publicationIdPattern.test(publicationId)) return null;
  const keys = Reflect.ownKeys(raw);
  if (op === 'coverage') return parseCoverageRequest(raw as Record<string, unknown>, keys, publicationId);
  if (op === 'publish-page') return parsePublishPageRequest(raw as Record<string, unknown>, keys, publicationId);
  if (op === 'run' || op === 'supplement' || op === 'verify-source' || op === 'publish-verified-page') {
    return parseSourcesRequest(raw as Record<string, unknown>, keys, publicationId, op, sources);
  }
  return keys.length === 2 && (op === 'resume' || op === 'reconcile' || op === 'verify-evidence') ? Object.freeze({ op, publicationId }) : null;
}

/** Static grant/request pairing: each operation needs its explicit permission. */
function grantCoversRequest(request: LocalAmplificationRequest, grant: LocalAmplificationGrant): boolean {
  if ((isAmplificationComputeRequest(request) && !grant.compute) ||
      ((request.op === 'publish-page' || request.op === 'publish-verified-page') && grant.allowPagePublication !== true) ||
      (request.op === 'coverage' && grant.allowCoverage !== true) ||
      (request.op === 'verify-evidence' && grant.allowEvidenceVerification !== true) ||
      ((request.op === 'verify-source' || request.op === 'publish-verified-page') && !grant.sourceVerification) ||
      (request.op === 'supplement' && (grant.allowSupplement !== true || typeof grant.sourcePlanDigest !== 'string'))) {
    return false;
  }
  return true;
}

/** Dispatch one authorized operation against the local amplification ports. */
async function dispatchLocalAmplification(
  local: ReturnType<typeof createLocalAmplification>,
  request: LocalAmplificationRequest,
  grant: LocalAmplificationGrant,
  compute: LocalAmplificationGrant['compute'],
  signal: AbortSignal | undefined,
): Promise<{ readonly status: string; readonly reason?: string }> {
  switch (request.op) {
    case 'run': {
      if (!compute) return { status: 'tool-not-authorized' };
      const result = await local.run(request.publicationId, request.sources,
        compute.limits, compute.options, compute.adapter, signal, grant.sourcePlanDigest);
      return statusOnly(result);
    }
    case 'supplement': {
      if (!compute || !grant.sourcePlanDigest) return { status: 'tool-not-authorized' };
      return statusOnly(await local.supplement(request.sourcePublicationId, request.publicationId, request.sources,
        compute.limits, compute.options, compute.adapter, grant.sourcePlanDigest, signal));
    }
    case 'publish-verified-page': {
      if (!grant.sourceVerification) return { status: 'tool-not-authorized' };
      if (request.sources.length > grant.bounds.maxSources) return { status: 'invalid-tool-request' };
      return statusOnly(await local.publishSourceVerifiedClaimPage(request.sourcePublicationId, request.page, request.publicationId,
        { ...grant.sourceVerification, sources: request.sources }, signal));
    }
    case 'publish-page': return statusOnly(await local.publishClaimPage(request.sourcePublicationId, request.page, request.publicationId, signal));
    case 'coverage': return statusOnly(await local.readCombinedCoverage(request.publicationId, request.supplements, signal));
    case 'verify-evidence': return { status: (await local.verifyPublishedEvidence(request.publicationId, signal)).status };
    case 'verify-source': {
      if (!grant.sourceVerification) return { status: 'tool-not-authorized' };
      if (request.sources.length > grant.bounds.maxSources) return { status: 'invalid-tool-request' };
      const result = await local.verifyPublishedEvidenceAgainstSource(request.publicationId,
        { ...grant.sourceVerification, sources: request.sources }, signal);
      return { status: result.status };
    }
    case 'resume': return statusOnly(await local.resume(request.publicationId, signal));
    case 'reconcile': return { status: (await local.reconcile(request.publicationId, signal)).status };
  }
}

/** Local, unregistered tool boundary. The trusted resolver must authorize the
 * actual caller and operation on every invocation, including retries. Its
 * grant supplies the entire runtime configuration, never the request. This
 * tool returns status only; reply bodies go through the inbox or host readback. */
export function createLocalAmplificationTool(
  resolveGrant: (request: LocalAmplificationRequest, signal?: AbortSignal) => Promise<LocalAmplificationGrant | null>,
) {
  return async (raw: unknown, signal?: AbortSignal): Promise<{ readonly status: string; readonly reason?: string }> => {
    if (signal?.aborted) return { status: 'cancelled' };
    let request: LocalAmplificationRequest | null;
    try { request = parseRequest(raw); } catch { request = null; }
    if (!request) return { status: 'invalid-tool-request' };
    let grant: LocalAmplificationGrant | null;
    try { grant = await resolveGrant(request, signal); }
    catch { return { status: signal?.aborted ? 'cancelled' : 'tool-authorization-unproved' }; }
    if (signal?.aborted) return { status: 'cancelled' };
    if (!grant) return { status: 'tool-not-authorized' };
    const compute = grant.compute;
    if (!grantCoversRequest(request, grant)) {
      return { status: 'tool-not-authorized' };
    }
    let release: (() => void) | undefined;
    try {
      if (isAmplificationComputeRequest(request)) {
        if (request.sources.length > grant.bounds.maxSources) return { status: 'invalid-tool-request' };
        const permit = grant.acquireCompute?.();
        if (typeof permit === 'string') return { status: permit };
        release = permit;
      }
      const local = createLocalAmplification(grant.files, grant.scope, grant.bounds, grant.content, grant.stillCurrent);
      return await dispatchLocalAmplification(local, request, grant, compute, signal);
    } catch {
      // Once the local operation starts, an exception is not proof of no effect.
      return { status: 'tool-outcome-unproved' };
    } finally { release?.(); }
  };
}
