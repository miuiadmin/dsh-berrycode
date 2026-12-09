import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { createSignedAmplificationCanaryProfile } from './context-amplification-canary-profile.js';
import { inspectAmplificationReception } from './context-amplification-journal-init.js';
import { hasAmplificationAccountingTrust } from './context-amplification-signed-usage.js';
import type { createSignedStagedBerryHttpProfile } from './context-amplification-signed-profile.js';

type ProfileBase = Omit<Parameters<typeof createSignedStagedBerryHttpProfile>[0], 'authorize'>;
type Canary = Parameters<typeof createSignedAmplificationCanaryProfile>[1];
type HostPorts = Pick<Canary, 'countReply'> & { readonly authorization?: () => string | null };

export function readAmplificationOperatorJson(path: string, maxBytes: 8192 | 1048576 = 8192): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const data = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < data.length) {
      const n = readSync(fd, data, length, data.length - length, length);
      if (!n) break;
      length += n;
    }
    if (length === data.length) return null;
    const bytes = data.subarray(0, length), text = bytes.toString('utf8');
    return Buffer.from(text).equals(bytes) ? JSON.parse(text) : null;
  } finally { closeSync(fd); }
}
const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** The config-driven canary and its preflight share this exact wire policy.
 * JSON cannot supply a URL, serializer, counter, or a credential. */
export function parseAmplificationOperatorRoute(value: unknown, authorization?: () => string | null): ProfileBase | null {
  const data = record(value);
  if (!data) return null;
  const fields = ['workspaceRoot', 'journal', 'routeProofFile', 'profileId', 'keyId', 'publicKeyPem'] as const;
  if (Object.keys(data).some(k => ![...fields, 'maxRunTokens', 'requireAuthorization', 'usageKeyId', 'usagePublicKeyPem',
    'inbox', 'artifacts', 'canary'].includes(k)) || !fields.every(k => nonempty(data[k])) || !positive(data.maxRunTokens) ||
    (data.requireAuthorization !== undefined && typeof data.requireAuthorization !== 'boolean')) return null;
  const { workspaceRoot, journal, routeProofFile, profileId, keyId, publicKeyPem } = data as Record<typeof fields[number], string>;
  return { workspaceRoot, journal, routeProofFile, profileId, keyId, publicKeyPem, maxRunTokens: data.maxRunTokens,
    serializerRevision: 'berry-work-json/v1', serialize: draft => draft,
    transport: { maxRequestBytes: 4096, maxResponseBytes: 4096, timeoutMs: 15_000,
      ...(data.requireAuthorization === true && authorization ? { authorization } : {}) },
    policy: { responseFormat: 'claim-union/v1', maxShardChars: 80, maxGroupSize: 2, maxSummaryChars: 128,
      maxCitations: 8, maxEvidenceChars: 128, maxTotalTokens: data.maxRunTokens, maxChecks: 5, maxCalls: 5, extractOutput: 40, reduceOutput: 40 },
  };
}

type CanaryScopeRecord = Record<string, unknown> | null | undefined;
type CanaryBounds = Record<'maxSources' | 'maxSourceBytes' | 'maxInputBytes' | 'maxReplyBytes' | 'maxArtifactBytes', number>;

/** Shape-check the canary scope, approval, and reception objects. */
function canaryScopeParts(scope: CanaryScopeRecord, approval: CanaryScopeRecord, bounds: CanaryScopeRecord,
  inbox: CanaryScopeRecord, artifacts: CanaryScopeRecord):
  { sessionId: string; baselineCommit: string; publicationId: string; sources: unknown[];
    approval: { path: string; keyId: string; publicKeyPem: string }; bounds: Record<string, unknown>;
    inbox: NonNullable<CanaryScopeRecord>; artifacts: NonNullable<CanaryScopeRecord> } | null {
  if (!scope || Object.keys(scope).length !== 6 || !approval || Object.keys(approval).length !== 3 || !bounds ||
      !nonempty(scope.sessionId) || !nonempty(scope.baselineCommit) || !nonempty(scope.publicationId) ||
      !nonempty(approval.path) || !nonempty(approval.keyId) || !nonempty(approval.publicKeyPem) ||
      !Array.isArray(scope.sources) || !scope.sources.length || scope.sources.length > 256 ||
      !nonempty(inbox?.path) || !nonempty(artifacts?.path) || !nonempty(inbox.receiverId)) return null;
  return { sessionId: scope.sessionId, baselineCommit: scope.baselineCommit, publicationId: scope.publicationId,
    sources: scope.sources, approval: { path: approval.path, keyId: approval.keyId, publicKeyPem: approval.publicKeyPem },
    bounds, inbox, artifacts };
}

/** The canary bounds must be positive and within the provisioned stores. */
function canaryBoundsValid(bounds: Record<string, unknown>, artifacts: Record<string, unknown>): boolean {
  const fields = ['maxSources', 'maxSourceBytes', 'maxInputBytes', 'maxReplyBytes', 'maxArtifactBytes'] as const;
  return fields.every(k => positive(bounds[k])) && Object.keys(bounds).length === fields.length &&
    Number(bounds.maxArtifactBytes) <= Number(artifacts.maxArtifactBytes);
}

/** Parse the ordered id/path source pairs from the scope. */
function parseCanarySources(sources: readonly unknown[]): { id: string; path: string }[] | null {
  const parsed: { id: string; path: string }[] = [];
  for (const raw of sources) {
    const source = record(raw);
    if (!source || Object.keys(source).length !== 2 || !nonempty(source.id) || !nonempty(source.path)) return null;
    parsed.push({ id: source.id, path: source.path });
  }
  return parsed;
}

function canaryPolicy(data: Record<string, unknown>, host: HostPorts): Canary | null {
  const scope = record(data.canary), inbox = record(data.inbox), artifacts = record(data.artifacts);
  const parts = canaryScopeParts(scope, record(scope?.approvalFile), record(scope?.bounds), inbox, artifacts);
  if (!parts) return null;
  if (!canaryBoundsValid(parts.bounds, parts.artifacts)) return null;
  const sources = parseCanarySources(parts.sources);
  if (!sources) return null;
  const { path, keyId, publicKeyPem } = parts.approval;
  return { sessionId: parts.sessionId, baselineCommit: parts.baselineCommit, publicationId: parts.publicationId,
    receiverId: parts.inbox.receiverId as string, files: { inbox: parts.inbox.path as string, artifacts: parts.artifacts.path as string },
    bounds: parts.bounds as CanaryBounds, sources, countReply: host.countReply.bind(host),
    approvalFile: { path, keyId, publicKeyPem } };
}

export function composeAmplificationStagingCanary(data: Record<string, unknown>, route: ProfileBase, host: HostPorts): {
  profile: NonNullable<ReturnType<typeof createSignedAmplificationCanaryProfile>>;
  sessionId: string;
  canary: Pick<Canary, 'baselineCommit' | 'publicationId' | 'receiverId' | 'sources' | 'bounds' | 'approvalFile' | 'files'>;
} | null {
  const canary = canaryPolicy(data, host);
  const profile = canary && createSignedAmplificationCanaryProfile(route, canary);
  return canary && profile ? { profile, sessionId: canary.sessionId, canary } : null;
}

export function isExternalAmplificationOperatorFile(workspace: string, path: string): boolean {
  try {
    const rel = relative(realpathSync(workspace), realpathSync(path));
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  } catch { return false; }
}

/** Operator config is read once at assembly, not supplied by a command or a
 * model. Route proof and approval are still checked live by their readers. */
export function loadAmplificationStagingCanary(configPath: string, host: HostPorts) {
  try {
    if (!isAbsolute(configPath) || typeof host?.countReply !== 'function') return null;
    const data = record(readAmplificationOperatorJson(configPath));
    if (!data || !hasAmplificationAccountingTrust(data) || (data.requireAuthorization === true && typeof host.authorization !== 'function')) return null;
    const route = parseAmplificationOperatorRoute(data, host.authorization?.bind(host));
    if (!route) return null;
    if (!isExternalAmplificationOperatorFile(route.workspaceRoot, configPath)) return null;
    if (inspectAmplificationReception(route.workspaceRoot, route.journal, data.inbox, data.artifacts) !== 'configured') return null;
    return composeAmplificationStagingCanary(data, route, host)?.profile ?? null;
  } catch { return null; }
}
