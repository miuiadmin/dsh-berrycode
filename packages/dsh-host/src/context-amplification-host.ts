import { snapshotAmplificationSourceExtents, type AmplificationSourceExtent } from './context-amplification-coverage.js';
import { snapshotAmplificationRanges } from './context-amplification-ranges.js';
import { packAmplificationClaimPages } from './context-amplification-claim-pages.js';
import { createHash } from 'node:crypto';
import type { AmplificationAdapter, AmplificationLimits } from './context-amplification-budget.js';
import { runLocalAmplification, type AmplificationRunOptions, type AmplificationSource } from './context-amplification-runner.js';

interface Scope { readonly runId: string; readonly snapshotId: string }
interface SourceRef { readonly id: string; readonly bytes: number; readonly sha256: string }
interface Input extends Scope { readonly sources: readonly string[] }
interface ArtifactRef extends Scope { readonly key: string; readonly bytes: number; readonly sha256: string }
export interface StoredAmplificationResult {
  readonly artifact: ArtifactRef;
  readonly revision: string;
}
export interface StoredAmplificationOffer {
  readonly artifact: ArtifactRef;
  readonly revision: string;
}

/** Trusted ports. authorize/read must enforce the caller's real authorization;
 * IDs are opaque, not filesystem paths. The store enforces the scope on put/get. */
export interface AmplificationReplyMeter {
  /** Non-reused conversation/route/counting/framing revision. Remaining can
   * change within it, already net of other input and reserved output. */
  readReplyWindow(): { readonly revision: string; readonly remaining: number } | null;
  /** Proven token upper bound of this exact reply including host framing. */
  countReply(wire: string, revision: string, signal?: AbortSignal): Promise<number>;
}

export interface AmplificationHostPorts extends AmplificationReplyMeter {
  authorize(request: Readonly<Input>, signal?: AbortSignal): Promise<(Scope & { readonly sources: readonly SourceRef[] }) | null>;
  readSource(scope: Readonly<Scope>, ref: Readonly<SourceRef>, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  putArtifact(ref: Readonly<ArtifactRef>, body: string, signal?: AbortSignal): Promise<boolean>;
  readArtifact(ref: Readonly<ArtifactRef>, signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface AmplificationHostBounds {
  readonly maxSources: number;
  readonly maxSourceBytes: number;
  readonly maxInputBytes: number;
  readonly maxReplyBytes: number;
  readonly maxArtifactBytes: number;
  /** Aggregate UTF-8 read budget used only by full evidence verification. */
  readonly maxEvidenceAuditBytes?: number;
}

type AdmittedReply = { readonly kind: 'reply'; readonly wire: string; readonly revision: string; readonly tokens: number };
type PauseReason = 'result-artifact-unproved' | 'reply-budget' | 'reply-window-unproved' | 'reply-count-unproved' | 'reply-window-changed' | 'cancelled';
type Reply = AdmittedReply | { readonly kind: 'paused'; readonly reason: PauseReason };
type AppendOutcome = 'appended' | 'not-written' | 'window-changed' | 'reply-budget' | 'cancelled';
export interface AmplificationPublicationBinding {
  readonly publicationId: string;
  readonly imageDigest: string;
  readonly receiverId: string;
}

export interface AmplificationReplyAppender extends AmplificationReplyMeter {
  /** Stable, trusted identity of the authoritative receiving mailbox. */
  readonly publicationReceiverId: string;
  /** The same owner that supplied the meter must atomically compare the
   * revision/remaining capacity, debit the budget, and append this exact wire.
   * A non-appended return must certify no append. Throw if outcome is unknown.
   * This is a synchronous local boundary, never an awaitable network request. */
  appendReplyIfCurrent(reply: AdmittedReply, signal?: AbortSignal, publication?: AmplificationPublicationBinding): AppendOutcome;
}

type AppendState = 'ready' | 'appending' | 'appended' | 'unknown';
const admittedReplies = new WeakMap<AdmittedReply, { owner: AmplificationReplyMeter; scope: Scope; state: AppendState }>();
const busyOwners = new WeakSet<AmplificationReplyMeter>();
export type AmplificationAppendResult = AppendOutcome | 'unproved-reply' | 'window-unproved' |
  'append-in-progress' | 'historical' | 'append-outcome-unknown';

function readWindow(meter: AmplificationReplyMeter) {
  try {
    const snapshot = meter.readReplyWindow();
    if (!snapshot) return null;
    const { revision, remaining } = snapshot;
    return typeof revision === 'string' && revision.trim() && Number.isSafeInteger(remaining) && remaining >= 0
      ? { revision, remaining } : null;
  } catch { return null; }
}

/** Read-only recheck for a future host append boundary, not a reservation or
 * an append. Caller must place the check at that boundary without a gap. */
export function isAmplificationReplyCurrent(reply: Reply, meter: AmplificationReplyMeter): boolean {
  if (reply.kind !== 'reply') return false;
  const entry = admittedReplies.get(reply);
  if (entry?.owner !== meter || entry.state !== 'ready') return false;
  const current = readWindow(meter);
  return current?.revision === reply.revision && reply.tokens <= current.remaining;
}

/** The publication binding must name this owner and this exact reply image. */
function publicationBindingMatches(publication: AmplificationPublicationBinding, owner: AmplificationReplyAppender, reply: Reply): boolean {
  if (reply.kind !== 'reply') return false;
  return publication.receiverId === owner.publicationReceiverId &&
    publication.imageDigest === amplificationPublicationDigest(reply, owner);
}

/** Apply the owner's synchronous append outcome to the shared entry state. */
function classifyAppendOutcome(result: AppendOutcome, entry: { state: AppendState }): AmplificationAppendResult {
  if (result === 'appended') {
    entry.state = 'appended';
    return result;
  }
  if (result === 'not-written' || result === 'window-changed' || result === 'reply-budget' || result === 'cancelled') return result;
  entry.state = 'unknown';
  return 'append-outcome-unknown';
}

/** One local offer, one append. A lost acknowledgement does not rearm it. */
export function appendAmplificationReply(reply: Reply, owner: AmplificationReplyAppender,
  signal?: AbortSignal, publication?: AmplificationPublicationBinding): AmplificationAppendResult {
  if (reply.kind !== 'reply') return 'unproved-reply';
  if (publication && !publicationBindingMatches(publication, owner, reply)) return 'unproved-reply';
  const entry = admittedReplies.get(reply);
  if (entry?.owner !== owner) return 'unproved-reply';
  if (entry.state === 'appended') return 'historical';
  if (entry.state === 'unknown') return 'append-outcome-unknown';
  if (signal?.aborted) return 'cancelled';
  if (entry.state === 'appending' || busyOwners.has(owner)) return 'append-in-progress';
  busyOwners.add(owner);
  entry.state = 'appending';
  try {
    const current = readWindow(owner);
    if (signal?.aborted) return 'cancelled';
    if (!current) return 'window-unproved';
    if (current.revision !== reply.revision) return 'window-changed';
    if (reply.tokens > current.remaining) return 'reply-budget';
    return classifyAppendOutcome(owner.appendReplyIfCurrent(reply, signal, publication), entry);
  } catch {
    entry.state = 'unknown';
    return 'append-outcome-unknown';
  } finally {
    if (entry.state === 'appending') entry.state = 'ready';
    busyOwners.delete(owner);
  }
}

const sized = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
const opaque = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id);
const hashKey = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const sameScope = (a: Scope, b: Scope): boolean => a.runId === b.runId && a.snapshotId === b.snapshotId;
const digest = (v: Uint8Array | string): string => createHash('sha256').update(v).digest('hex');

export function amplificationReplyImageDigest(scope: Scope, image: Pick<AdmittedReply, 'revision' | 'tokens' | 'wire'>): string {
  return digest(JSON.stringify([scope.runId, scope.snapshotId, image.revision, image.tokens, image.wire]));
}

/** Journal binding for authenticated in-process offers, including replies
 * whose compact wire does not carry the run/snapshot fields. */
export function amplificationPublicationDigest(reply: Reply, owner: AmplificationReplyMeter): string | null {
  if (reply.kind !== 'reply') return null;
  const entry = admittedReplies.get(reply);
  if (entry?.owner !== owner) return null;
  return amplificationReplyImageDigest(entry.scope, reply);
}

async function readExact(stream: AsyncIterable<Uint8Array>, ref: Pick<SourceRef, 'bytes' | 'sha256'>,
  signal?: AbortSignal): Promise<string | null> {
  const bytes = new Uint8Array(ref.bytes);
  let offset = 0;
  for await (const chunk of stream) {
    if (signal?.aborted || !(chunk instanceof Uint8Array) || !chunk.length || chunk.length > bytes.length - offset) return null;
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (signal?.aborted || offset !== bytes.length || digest(bytes) !== ref.sha256) return null;
  const text = Buffer.from(bytes).toString('utf8');
  return Buffer.byteLength(text, 'utf8') === bytes.length && digest(text) === ref.sha256 ? text : null;
}

/** Validate the request shape, bounds, and expected-extent pairing. */
function validatedSourceRequest(input: Input, bounds: Pick<AmplificationHostBounds, 'maxSources' | 'maxSourceBytes' | 'maxInputBytes'>,
  expectedExtents: readonly AmplificationSourceExtent[] | undefined):
  { failure: 'source-read-budget' | 'invalid-snapshot-request' | 'source-snapshot-changed' } |
  { scope: Scope; ids: readonly string[]; expected: ReturnType<typeof snapshotAmplificationSourceExtents> | undefined } {
  const scope = Object.freeze({ runId: input.runId, snapshotId: input.snapshotId });
  if (![bounds.maxSources, bounds.maxSourceBytes, bounds.maxInputBytes].every(sized)) return { failure: 'source-read-budget' };
  if (!opaque(scope.runId) || !opaque(scope.snapshotId) || !Array.isArray(input.sources) ||
      !input.sources.length || input.sources.length > bounds.maxSources) return { failure: 'invalid-snapshot-request' };
  const ids = Object.freeze([...input.sources]);
  if (!ids.every(opaque) || new Set(ids).size !== ids.length) return { failure: 'invalid-snapshot-request' };
  const expected = expectedExtents === undefined ? undefined : snapshotAmplificationSourceExtents(expectedExtents);
  if (expectedExtents !== undefined && (!expected || expected.length !== ids.length || expected.some((entry, i) => entry.id !== ids[i]))) {
    return { failure: 'source-snapshot-changed' };
  }
  return { scope, ids, expected };
}

/** Verify the manifest's ordered, bounded references against the request. */
function verifiedManifestRefs(manifest: Awaited<ReturnType<AmplificationHostPorts['authorize']>>, ids: readonly string[],
  expected: ReturnType<typeof snapshotAmplificationSourceExtents> | undefined, scope: Scope,
  bounds: Pick<AmplificationHostBounds, 'maxSourceBytes' | 'maxInputBytes'>):
  { failure: 'snapshot-unproved' | 'source-snapshot-changed' | 'source-read-budget' } | { refs: readonly SourceRef[] } {
  if (!manifest || !sameScope(scope, manifest) || !Array.isArray(manifest.sources) || manifest.sources.length !== ids.length) {
    return { failure: 'snapshot-unproved' };
  }
  const refs = manifest.sources.map(x => Object.freeze({ id: x?.id, bytes: x?.bytes, sha256: x?.sha256 }));
  let total = 0;
  for (const [i, ref] of refs.entries()) {
    if (ref.id !== ids[i] || !sized(ref.bytes) || !hashKey(ref.sha256)) return { failure: 'snapshot-unproved' };
    if (expected && ref.sha256 !== expected[i]?.sha256) return { failure: 'source-snapshot-changed' };
    if (ref.bytes > bounds.maxSourceBytes || ref.bytes > bounds.maxInputBytes - total) return { failure: 'source-read-budget' };
    total += ref.bytes;
  }
  return { refs };
}

/** Read and verify a bounded snapshot with no model or reply-window access. */
export async function readVerifiedAmplificationSources(input: Input,
  rawBounds: Pick<AmplificationHostBounds, 'maxSources' | 'maxSourceBytes' | 'maxInputBytes'>,
  ports: Pick<AmplificationHostPorts, 'authorize' | 'readSource'>,
  expectedExtents?: readonly AmplificationSourceExtent[], signal?: AbortSignal) {
  const failure = <T extends string>(status: T) => ({ status });
  if (signal?.aborted) return failure('cancelled');
  const bounds = { ...rawBounds };
  const validated = validatedSourceRequest(input, bounds, expectedExtents);
  if ('failure' in validated) return failure(validated.failure);
  const { scope, ids, expected } = validated;
  let manifest: Awaited<ReturnType<AmplificationHostPorts['authorize']>>;
  try { manifest = await ports.authorize(Object.freeze({ ...scope, sources: ids }), signal); }
  catch { return signal?.aborted ? failure('cancelled') : failure('snapshot-unproved'); }
  if (signal?.aborted) return failure('cancelled');
  const manifestRefs = verifiedManifestRefs(manifest, ids, expected, scope, bounds);
  if ('failure' in manifestRefs) return failure(manifestRefs.failure);
  const refs = manifestRefs.refs;
  const sources: AmplificationSource[] = [];
  for (const [i, ref] of refs.entries()) {
    if (signal?.aborted) return failure('cancelled');
    let text: string | null;
    try { text = await readExact(ports.readSource(scope, ref, signal), ref, signal); }
    catch { text = null; }
    if (signal?.aborted) return failure('cancelled');
    if (text === null) return failure('source-unverified');
    if (expected && text.length !== expected[i]?.lengthUtf16) return failure('source-snapshot-changed');
    sources.push({ id: ref.id, text });
  }
  const extents = sources.map(({ id, text }, i) => ({ id, lengthUtf16: text.length, sha256: refs[i]!.sha256 }));
  return { status: 'verified-sources' as const, sources, extents };
}

/** Local bridge only. This returns a counted candidate, not actual delivery;
 * caller must not change its serialization or skip the receiving-side fence. */
type HostRunResult = Awaited<ReturnType<typeof runLocalAmplification>>;

/** Gate the run request shape and lineage pairing before any counting. */
function hostRequestGate(input: Input, bounds: AmplificationHostBounds, scope: Scope,
  lineage: Readonly<{ materialsIdentity: string; supplementOf?: string; expectedExtents?: readonly AmplificationSourceExtent[] }> | undefined):
  { reason: string } | { ids: readonly string[]; expected: ReturnType<typeof snapshotAmplificationSourceExtents> | undefined } {
  if (!opaque(scope.runId) || !opaque(scope.snapshotId) || !Array.isArray(input.sources) ||
      !input.sources.length || input.sources.length > bounds.maxSources) return { reason: 'invalid-snapshot-request' };
  const ids = Object.freeze([...input.sources]);
  const expected = lineage?.expectedExtents === undefined ? undefined : snapshotAmplificationSourceExtents(lineage.expectedExtents);
  if (lineage?.supplementOf !== undefined && (!expected || expected.length !== ids.length || expected.some((e, i) => e.id !== ids[i]))) {
    return { reason: 'supplement-material-unproved' };
  }
  if (!ids.every(opaque) || new Set(ids).size !== ids.length) return { reason: 'invalid-snapshot-request' };
  return { ids, expected };
}

/** Render the result wire, splitting oversized claim payloads into pages. */
async function renderResultWire(scope: Scope, result: HostRunResult,
  metadata: Omit<HostRunResult, 'claimPages'> & Record<string, unknown>,
  claimPages: HostRunResult['claimPages'], runOptions: AmplificationRunOptions, bounds: AmplificationHostBounds,
  revision: string, ports: AmplificationHostPorts, signal: AbortSignal | undefined): Promise<{ wire: string } | Reply> {
  let wire = JSON.stringify({ ...scope, ...metadata });
  const maxPages = runOptions.maxClaimPages ?? 1;
  const logical = claimPages ?? (runOptions.responseFormat === 'claim-union/v1' && maxPages > 1 &&
    (result.status === 'complete' || result.status === 'partial') && metadata.claims?.length && metadata.evidence &&
    Buffer.byteLength(wire, 'utf8') > bounds.maxArtifactBytes
    ? [{ claims: metadata.claims, evidence: metadata.evidence }] : undefined);
  if (!logical) return { wire };
  const { summary: _summary, claims: _claims, evidence: _evidence, ...pageMetadata } = metadata;
  const pages = packAmplificationClaimPages(scope, logical, maxPages, bounds.maxArtifactBytes, result.status === 'partial' ? result.reason : undefined);
  if (!pages) {
    return { wire: JSON.stringify({ ...scope, ...pageMetadata, status: 'partial', reason: 'claim-page-byte-budget' }) };
  }
  const claimPageRefs: ArtifactRef[] = [];
  for (const page of pages) {
    const saved = await saveResult(scope, page, revision, bounds.maxArtifactBytes, ports, signal);
    if (signal?.aborted) return { kind: 'paused' as const, reason: 'cancelled' };
    if (!saved) break;
    claimPageRefs.push(saved.artifact);
  }
  return { wire: claimPageRefs.length === pages.length ? JSON.stringify({ ...scope, ...pageMetadata, claimPageRefs }) :
    JSON.stringify({ ...scope, ...pageMetadata, status: 'partial', reason: 'claim-page-artifact-unproved' }) };
}

/** Persist a paused reply only when the caller's checkpoint accepts it. */
async function checkpointPausedReply(scope: Scope, wire: string, reply: Reply, revision: string, bounds: ResultBounds,
  ports: AmplificationHostPorts, checkpointPausedResult: ((saved: StoredAmplificationResult) => boolean) | undefined,
  signal: AbortSignal | undefined): Promise<Reply> {
  if (reply.kind !== 'paused' || reply.reason === 'cancelled' || signal?.aborted || !checkpointPausedResult) return reply;
  const saved = await saveResult(scope, wire, revision, bounds.maxArtifactBytes, ports, signal);
  if (signal?.aborted) return { kind: 'paused', reason: 'cancelled' };
  if (!saved || !checkpointPausedResult(saved)) return { kind: 'paused', reason: 'result-artifact-unproved' };
  return reply;
}

export async function runAmplificationHost(
  input: Input, limits: AmplificationLimits, options: AmplificationRunOptions, rawBounds: AmplificationHostBounds,
  ports: AmplificationHostPorts, adapter: AmplificationAdapter<unknown>, signal?: AbortSignal,
  checkpointPausedResult?: (saved: StoredAmplificationResult) => boolean,
  lineage?: Readonly<{ materialsIdentity: string; supplementOf?: string; expectedExtents?: readonly AmplificationSourceExtent[] }>,
): Promise<Reply> {
  const bounds = { ...rawBounds }, runLimits = { ...limits }, runOptions = { ...options };
  const scope = Object.freeze({ runId: input.runId, snapshotId: input.snapshotId });
  const pause = (reason: PauseReason): Reply => ({ kind: 'paused', reason });
  if (signal?.aborted) return pause('cancelled');
  if (![bounds.maxReplyBytes, bounds.maxSources, bounds.maxSourceBytes, bounds.maxInputBytes, bounds.maxArtifactBytes].every(sized)) {
    return pause('reply-budget');
  }
  const initial = readWindow(ports);
  if (!initial) return pause('reply-window-unproved');
  const revision = initial.revision;
  function checkCurrent(tokens: number): PauseReason | null {
    if (signal?.aborted) return 'cancelled';
    const now = readWindow(ports);
    if (!now) return 'reply-window-unproved';
    if (now.revision !== revision) return 'reply-window-changed';
    return tokens > now.remaining ? 'reply-budget' : null;
  }
  const admitted = (wire: string): Promise<Reply> => admitMeasuredReply(scope, wire, revision, bounds.maxReplyBytes, ports, signal);
  const blocked = (reason: string): Promise<Reply> => admitted(JSON.stringify({ status: 'blocked', reason }));
  const gate = hostRequestGate(input, bounds, scope, lineage);
  if ('reason' in gate) return blocked(gate.reason);
  const { ids, expected } = gate;
  if (runOptions.extractRanges !== undefined) {
    const ranges = runOptions.responseFormat === 'claim-union/v1' ? snapshotAmplificationRanges(runOptions.extractRanges, ids) : null;
    if (!ranges) return blocked('invalid-extract-ranges');
    runOptions.extractRanges = ranges;
  }
  const minimum = await blocked('reply-budget');
  if (minimum.kind === 'paused') return minimum;
  const loaded = await readVerifiedAmplificationSources({ ...scope, sources: ids }, bounds, ports, expected ?? undefined, signal);
  if (loaded.status !== 'verified-sources') {
    if (loaded.status === 'cancelled') return pause('cancelled');
    return blocked(loaded.status === 'source-snapshot-changed' ? 'supplement-material-changed' : loaded.status);
  }
  const { sources, extents } = loaded;
  const beforeRun = checkCurrent(minimum.tokens);
  if (beforeRun) return pause(beforeRun);
  const result = await runLocalAmplification(sources, runLimits, runOptions, adapter, signal);
  if (signal?.aborted) return pause('cancelled');
  const { claimPages, ...resultMetadata } = result;
  // Capture file extents from the same verified snapshot that fed extraction,
  // never from a model reply or from the last reported covered interval.
  const sourceExtents = runOptions.responseFormat === 'claim-union/v1' && lineage
    ? extents : undefined;
  const metadata = {
    ...resultMetadata,
    ...(lineage ? { materialsIdentity: lineage.materialsIdentity, supplementOf: lineage.supplementOf } : {}),
    ...(sourceExtents ? { sourceExtents } : {}),
  };
  const rendered = await renderResultWire(scope, result, metadata, claimPages, runOptions, bounds, revision, ports, signal);
  if ('wire' in rendered) {
    const reply = await packageResult(scope, rendered.wire, revision, bounds, ports, signal);
    return checkpointPausedReply(scope, rendered.wire, reply, revision, bounds, ports, checkpointPausedResult, signal);
  }
  return rendered;
}

type ResultBounds = Pick<AmplificationHostBounds, 'maxReplyBytes' | 'maxArtifactBytes'>;

function resultReference(scope: Scope, wire: string, maxBytes: number): ArtifactRef | null {
  const bytes = Buffer.byteLength(wire, 'utf8');
  if (!sized(maxBytes) || bytes > maxBytes) return null;
  const sha256 = digest(wire);
  return Object.freeze({ ...scope, key: sha256, bytes, sha256 });
}

async function saveResult(scope: Scope, wire: string, revision: string, maxBytes: number,
  owner: AmplificationHostPorts, signal?: AbortSignal): Promise<StoredAmplificationResult | null> {
  const artifact = resultReference(scope, wire, maxBytes);
  if (!artifact || signal?.aborted) return null;
  try {
    return await owner.putArtifact(artifact, wire, signal) === true && !signal?.aborted
      ? Object.freeze({ artifact, revision }) : null;
  } catch { return null; }
}

async function packageResult(scope: Scope, wire: string, revision: string, bounds: ResultBounds,
  owner: AmplificationHostPorts, signal?: AbortSignal, existing?: ArtifactRef): Promise<Reply> {
  const admit = (body: string) => admitMeasuredReply(scope, body, revision, bounds.maxReplyBytes, owner, signal);
  const inline = await admit(wire);
  if (inline.kind === 'reply') return inline;
  if (inline.reason !== 'reply-budget' && inline.reason !== 'reply-count-unproved') return inline;
  const artifact = existing ?? resultReference(scope, wire, bounds.maxArtifactBytes);
  if (!artifact) return { kind: 'paused', reason: 'reply-budget' };
  const { status, reason } = JSON.parse(wire) as { status: string; reason?: string };
  const reference = await admit(JSON.stringify({ status, reason, artifact }));
  if (reference.kind === 'paused' || existing) return reference;
  const saved = await saveResult(scope, wire, revision, bounds.maxArtifactBytes, owner, signal);
  if (signal?.aborted) return { kind: 'paused', reason: 'cancelled' };
  const now = readWindow(owner);
  if (!now) return { kind: 'paused', reason: 'reply-window-unproved' };
  if (now.revision !== revision) return { kind: 'paused', reason: 'reply-window-changed' };
  if (reference.tokens > now.remaining) return { kind: 'paused', reason: 'reply-budget' };
  return saved ? reference : admit(JSON.stringify({ status: 'blocked', reason: 'artifact-unavailable' }));
}

/** Packages a previously computed result; cannot dispatch model work. */
export async function prepareStoredAmplificationResult(scope: Scope, saved: StoredAmplificationResult,
  bounds: ResultBounds, owner: AmplificationHostPorts, signal?: AbortSignal): Promise<Reply | null> {
  const trustedScope = Object.freeze({ runId: scope.runId, snapshotId: scope.snapshotId });
  const current = readWindow(owner);
  if (!current) return { kind: 'paused', reason: 'reply-window-unproved' };
  if (current.revision !== saved.revision) return { kind: 'paused', reason: 'reply-window-changed' };
  const wire = await readAmplificationArtifact(trustedScope, saved.artifact, bounds.maxArtifactBytes, owner, signal);
  if (signal?.aborted) return { kind: 'paused', reason: 'cancelled' };
  return wire === null ? null : packageResult(trustedScope, wire, saved.revision, bounds, owner, signal, saved.artifact);
}

/** The current scope comes from the host, not the caller's artifact reference. */
export async function readAmplificationArtifact(scope: Scope, requested: ArtifactRef,
  maxBytes: number, ports: Pick<AmplificationHostPorts, 'readArtifact'>, signal?: AbortSignal): Promise<string | null> {
  const ref = Object.freeze({ runId: requested.runId, snapshotId: requested.snapshotId, key: requested.key,
    bytes: requested.bytes, sha256: requested.sha256 });
  if (signal?.aborted || !opaque(scope.runId) || !opaque(scope.snapshotId) || !sameScope(scope, ref) ||
      !hashKey(ref.sha256) || ref.key !== ref.sha256 || !sized(maxBytes) || !sized(ref.bytes) || ref.bytes > maxBytes) return null;
  try {
    const body = await readExact(ports.readArtifact(ref, signal), ref, signal);
    if (body === null) return null;
    const embedded = JSON.parse(body) as Scope | null;
    return embedded && sameScope(scope, embedded) ? body : null;
  } catch { return null; }
}


async function admitMeasuredReply(scope: Scope, wire: string, revision: string, maxReplyBytes: number,
  meter: AmplificationReplyMeter, signal?: AbortSignal): Promise<Reply> {
  const pause = (reason: PauseReason): Reply => ({ kind: 'paused', reason });
  const checkWindow = () => {
    if (signal?.aborted) return { reason: 'cancelled' } as const;
    const current = readWindow(meter);
    if (!current) return { reason: 'reply-window-unproved' } as const;
    if (current.revision !== revision) return { reason: 'reply-window-changed' } as const;
    return current;
  };
  const first = checkWindow();
  if ('reason' in first) return pause(first.reason);
  if (!sized(maxReplyBytes) || Buffer.byteLength(wire, 'utf8') > maxReplyBytes) return pause('reply-budget');
  let tokens: number;
  try { tokens = await meter.countReply(wire, revision, signal); }
  catch { tokens = NaN; }
  const current = checkWindow();
  if ('reason' in current) return pause(current.reason);
  if (!sized(tokens)) return pause('reply-count-unproved');
  if (tokens > current.remaining) return pause('reply-budget');
  const reply = Object.freeze({ kind: 'reply', wire, revision, tokens } as const);
  admittedReplies.set(reply, { owner: meter, scope, state: 'ready' });
  return reply;
}

/** Trusted readback only: loadVerified must produce the exact scoped page
 * from an authoritative publication, not accept text supplied by the caller. */
export async function admitVerifiedAmplificationReadback(scope: Scope, maxReplyBytes: number, meter: AmplificationReplyMeter,
  loadVerified: () => Promise<string | null>, signal?: AbortSignal): Promise<Reply | null> {
  if (signal?.aborted) return { kind: 'paused', reason: 'cancelled' };
  const current = readWindow(meter);
  if (!current) return { kind: 'paused', reason: 'reply-window-unproved' };
  const wire = await loadVerified();
  if (signal?.aborted) return { kind: 'paused', reason: 'cancelled' };
  if (!wire) return null;
  return admitMeasuredReply(scope, wire, current.revision, maxReplyBytes, meter, signal);
}

/** Save the already counted wire, not raw input or an unadmitted payload. */
export async function storeAmplificationOffer(reply: Reply, owner: AmplificationHostPorts,
  maxArtifactBytes: number, signal?: AbortSignal): Promise<StoredAmplificationOffer | null> {
  if (reply.kind !== 'reply' || signal?.aborted || !sized(maxArtifactBytes)) return null;
  const entry = admittedReplies.get(reply);
  if (entry?.owner !== owner || entry.state !== 'ready' || !opaque(entry.scope.runId) || !opaque(entry.scope.snapshotId)) return null;
  const body = JSON.stringify({ ...entry.scope, wire: reply.wire });
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > maxArtifactBytes) return null;
  const sha256 = digest(body);
  const artifact = Object.freeze({ ...entry.scope, key: sha256, bytes, sha256 });
  try {
    const written = await owner.putArtifact(artifact, body, signal);
    return written === true && !signal?.aborted ? Object.freeze({ artifact, revision: reply.revision }) : null;
  } catch { return null; }
}

/** The journal supplies the stored reference; the caller supplies current
 * trusted scope. This neither starts work nor appends the recovered wire. */
export async function reofferAmplificationReply(scope: Scope, saved: StoredAmplificationOffer,
  bounds: Pick<AmplificationHostBounds, 'maxReplyBytes' | 'maxArtifactBytes'>,
  owner: AmplificationHostPorts, signal?: AbortSignal): Promise<Reply | null> {
  const current = readWindow(owner);
  if (!current) return { kind: 'paused', reason: 'reply-window-unproved' };
  if (current.revision !== saved.revision) return { kind: 'paused', reason: 'reply-window-changed' };
  const trustedScope = Object.freeze({ runId: scope.runId, snapshotId: scope.snapshotId });
  const body = await readAmplificationArtifact(trustedScope, saved.artifact, bounds.maxArtifactBytes, owner, signal);
  if (signal?.aborted) return { kind: 'paused', reason: 'cancelled' };
  if (body === null) return null;
  const wire: unknown = (JSON.parse(body) as { wire?: unknown }).wire;
  return typeof wire === 'string' && wire.length
    ? admitMeasuredReply(trustedScope, wire, saved.revision, bounds.maxReplyBytes, owner, signal)
    : null;
}
