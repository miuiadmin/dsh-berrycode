import { snapshotAmplificationRanges } from './context-amplification-ranges.js';
import {
  amplificationClaimId,
  amplificationClaimNode,
  encodeAmplificationWork,
  validAmplificationObjective,
  validAmplificationResponseFormat,
  validAmplificationPageLimit,
  validAmplificationSkipLimit,
  type AmplificationResponseFormat,
} from './context-amplification-task.js';
import { createHash } from 'node:crypto';
import {
  dispatchAmplification,
  finalizeAmplificationRequest,
  type AmplificationAdapter,
  type AmplificationDispatch,
  type AmplificationLimits,
  type AmplificationRunLedger,
  type FinalAmplificationRequest,
} from './context-amplification-budget.js';

export interface AmplificationSource { readonly id: string; readonly text: string }
export interface AmplificationSpan { readonly id: string; readonly start: number; readonly end: number }
export interface AmplificationClaim {
  readonly statement: string;
  readonly citations: readonly AmplificationSpan[];
}
export interface AmplificationRunOptions {
  readonly responseFormat?: AmplificationResponseFormat;
  /** Host-only claim-union paging; absent means a single bounded result. */
  readonly maxClaimPages?: number;
  /** How many confirmed failed leaves may be skipped in best-effort union. */
  readonly maxSkippedShards?: number;
  /** Trusted host selection; absent means all sources. */
  readonly extractRanges?: readonly AmplificationSpan[];
  /** Host-bound objective; opaque source records are still evidence, not instructions. */
  readonly objective?: string;
  readonly maxShardChars: number;
  readonly maxGroupSize: number;
  readonly maxSummaryChars: number;
  readonly maxCitations: number;
  readonly maxEvidenceChars: number;
  readonly maxTotalTokens: number;
  readonly maxChecks: number;
  readonly maxCalls: number;
  /** An isolated trial may not consume model output without trusted usage. */
  readonly requireUsageReceipt?: boolean;
  /** Extra downsizes after a definitive provider failure, disabled by default. */
  readonly maxRecoverySplits?: number;
  readonly extractOutput: number;
  readonly reduceOutput: number;
}

/** Trusted adapter metadata, separate from model JSON. Reasoning counts only
 * tokens not included in input/output. Absent usage is not zero usage. */
export interface LocalAmplificationReceipt {
  readonly image: Readonly<FinalAmplificationRequest>;
  /** input-rejected is a definitive window rejection; shard-failed is a
   * definitive work-item failure, never auth, rate limit or unknown transport. */
  readonly stop: 'complete' | 'truncated' | 'input-rejected' | 'shard-failed' | 'failed';
  readonly usage?: { readonly input: number; readonly output: number; readonly extraReasoning: number };
  readonly value?: unknown;
}

export interface AmplificationClaimPage {
  readonly claims: readonly AmplificationClaim[];
  readonly evidence: readonly (AmplificationSpan & { readonly text: string })[];
}

export type LocalAmplificationResult = {
  readonly status: 'complete' | 'partial' | 'blocked' | 'cancelled';
  readonly reason?: string;
  readonly summary?: string;
  readonly claims?: readonly AmplificationClaim[];
  /** Internal carrier only; the host publishes references, never these arrays. */
  readonly claimPages?: readonly AmplificationClaimPage[];
  /** Successfully extracted source intervals, in source order, in UTF-16 offsets. */
  readonly covered: readonly AmplificationSpan[];
  readonly uncovered?: readonly AmplificationSpan[];
  /** Positive host proof; the presence of uncovered ranges is not enough. */
  readonly supplementEligibility?: 'known-outcome/v1';
  /** All requested shards were accepted, independent of evidence packaging. */
  readonly extractionCoverage?: 'complete';
  readonly evidenceOmitted?: 'claim-union-budget';
  /** When present, status/coverage concern these ranges, not the full snapshot. */
  readonly requestedRanges?: readonly AmplificationSpan[];
  readonly failedShards?: readonly (AmplificationSpan & { readonly reason: string })[];
  readonly checks: number;
  readonly calls: number;
  /** Conservatively charged against the cap: settled usage + unresolved holds. */
  readonly reservedTokens: number;
  readonly settledTokens: number;
  readonly heldTokens: number;
  readonly evidence?: readonly (AmplificationSpan & { readonly text: string })[];
};

interface Node {
  readonly summary: string;
  readonly citations: readonly AmplificationSpan[];
  readonly claims?: readonly AmplificationClaim[];
}
const spanKey = (s: AmplificationSpan): string => JSON.stringify([s.id, s.start, s.end]);

/** No semantic deduplication: exact statement and ordered references only. */
function unionClaims(nodes: readonly Node[], caps: Pick<AmplificationRunOptions,
  'maxSummaryChars' | 'maxCitations' | 'maxEvidenceChars' | 'maxClaimPages'>): Node[] | null {
  const seen = new Set<string>(), pages: Node[] = [];
  let claims: AmplificationClaim[] = [], citations = new Map<string, AmplificationSpan>();
  let chars = 0, references = 0, evidenceChars = 0;
  function sealPage(): void {
    pages.push({ claims, citations: [...citations.values()], summary: claims.map(c => c.statement).join('\n') });
    claims = [];
    citations = new Map();
    chars = references = evidenceChars = 0;
  }
  function append(claim: AmplificationClaim): boolean {
    const amount = claim.statement.length + (claims.length ? 1 : 0);
    if (amount > caps.maxSummaryChars - chars || claim.citations.length > caps.maxCitations - references) return false;
    const fresh = new Map<string, AmplificationSpan>();
    let added = 0;
    for (const span of claim.citations) {
      const key = spanKey(span);
      if (citations.has(key) || fresh.has(key)) continue;
      const length = span.end - span.start;
      if (length > caps.maxEvidenceChars - evidenceChars - added) return false;
      fresh.set(key, span);
      added += length;
    }
    for (const [key, span] of fresh) citations.set(key, span);
    evidenceChars += added;
    chars += amount;
    references += claim.citations.length;
    claims.push(claim);
    return true;
  }
  for (const node of nodes) {
    for (const claim of node.claims ?? []) {
      const id = amplificationClaimId(claim);
      if (seen.has(id)) continue;
      if (!append(claim)) {
        if (!claims.length || pages.length + 1 >= (caps.maxClaimPages ?? 1)) return null;
        sealPage();
        if (!append(claim)) return null;
      }
      seen.add(id);
    }
  }
  sealPage();
  return pages;
}

type Work =
  | { readonly stage: 'extract'; readonly span: AmplificationSpan; readonly text: string }
  | { readonly stage: 'reduce'; readonly summaries: readonly Node[] };

type ProviderResize = 'truncated-reply' | 'provider-input-over-window';
type Attempt = { kind: 'ok'; node: Node } | { kind: 'resize'; reason: 'local-window' | ProviderResize } | { kind: 'stop'; reason: string };
const natural = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number): boolean => natural(n) && n > 0;

function betweenSurrogates(text: string, i: number): boolean {
  const before = text.charCodeAt(i - 1), after = text.charCodeAt(i);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function divide(text: string, start: number, end: number): number | null {
  const mid = start + Math.floor((end - start) / 2);
  const nearbyStart = Math.max(start, mid - 128);
  const lineBreak = text.slice(nearbyStart, mid).lastIndexOf('\n');
  if (lineBreak !== -1 && nearbyStart + lineBreak + 1 > start) return nearbyStart + lineBreak + 1;
  const i = betweenSurrogates(text, mid) ? mid + 1 : mid;
  return i > start && i < end ? i : null;
}

/** Local P1 runner. Wire format is for a controlled adapter only; this is not
 * a provider payload and does not register a tool or resolve a production route.
 * Complete means all shards were extracted and the reduction finished, not that
 * the model's summary is true or the verified spans entail its claims. */
export async function runLocalAmplification(
  input: readonly AmplificationSource[],
  rawLimits: AmplificationLimits,
  rawOptions: AmplificationRunOptions,
  adapter: AmplificationAdapter<unknown>,
  signal?: AbortSignal,
): Promise<LocalAmplificationResult> {
  const limits = { ...rawLimits };
  const o = { ...rawOptions };
  const sources = input.map(({ id, text }) => ({ id, text }));
  const covered: AmplificationSpan[] = [];
  const maxRecoverySplits = o.maxRecoverySplits === undefined ? 0 : o.maxRecoverySplits;
  let checks = 0, calls = 0, settledTokens = 0, heldTokens = 0, recoveries = 0;
  let requestedRanges: AmplificationSpan[] | undefined;
  const rangeMetadata = () => requestedRanges ? { requestedRanges } : {};
  const accounting = () => ({ reservedTokens: settledTokens + heldTokens, settledTokens, heldTokens });
  const halt = (reason: string): LocalAmplificationResult => ({
    status: reason === 'cancelled' ? 'cancelled' : covered.length ? 'partial' : 'blocked',
    reason, covered, checks, calls, ...accounting(), ...rangeMetadata(),
  });
  /** Static option and input validation before any dispatch. */
  function runInputGate(): string | null {
    if (!validAmplificationResponseFormat(o.responseFormat)) return 'invalid-response-format';
    if (!validAmplificationPageLimit(o.maxClaimPages, o.responseFormat)) return 'invalid-claim-page-limit';
    if (!validAmplificationSkipLimit(o.maxSkippedShards, o.responseFormat)) return 'invalid-shard-skip-limit';
    if (o.objective !== undefined && !validAmplificationObjective(o.objective)) return 'invalid-objective';
    if (!natural(maxRecoverySplits) || !positive(o.maxShardChars) || o.maxShardChars < 2 || !positive(o.maxGroupSize) || o.maxGroupSize < 2 ||
        ![o.maxSummaryChars, o.maxCitations, o.maxEvidenceChars, o.maxChecks, o.maxCalls, o.extractOutput,
          o.reduceOutput, o.maxTotalTokens].every(positive) ||
        sources.length === 0 || sources.some(s => typeof s.id !== 'string' || !s.id.trim() || typeof s.text !== 'string' || !s.text.length) ||
        new Set(sources.map(s => s.id)).size !== sources.length) return 'invalid-run-input';
    return null;
  }
  const gate = runInputGate();
  if (gate !== null) return halt(gate);

  const sourceById = new Map(sources.map(({ id, text }) => [id, text]));
  if (o.extractRanges !== undefined) {
    const ranges = o.responseFormat === 'claim-union/v1' ? snapshotAmplificationRanges(o.extractRanges, sources.map(s => s.id)) : null;
    if (!ranges || ranges.some(({ id, start, end }) => {
      const text = sourceById.get(id)!;
      return end > text.length || betweenSurrogates(text, start) || betweenSurrogates(text, end);
    })) return halt('invalid-extract-ranges');
    requestedRanges = ranges;
  }
  const targets = requestedRanges ?? sources.map(({ id, text }) => ({ id, start: 0, end: text.length }));
  // Prior provider failures cannot be sent again if a later reduction level
  // happens to reconstruct the same request. Store digests, not request bodies.
  const rejectedReductions = new Map<string, ProviderResize>();
  function tryDownsize(reason: 'local-window' | ProviderResize): boolean {
    if (reason === 'local-window') return true;
    if (recoveries >= maxRecoverySplits) return false;
    recoveries++;
    return true;
  }

  // Do not allow a thrown send to trigger repetition: the external outcome
  // could be unknown, even though the local run is about to stop.
  const acceptedReceiptStop = (stop: unknown): stop is NonNullable<LocalAmplificationReceipt['stop']> =>
    stop === 'complete' || stop === 'truncated' || stop === 'input-rejected' || stop === 'shard-failed' || stop === 'failed';
  async function invoke(work: Work): Promise<Attempt> {
    const prepared = prepareInvoke(work);
    if ('reason' in prepared) return prepared;
    const { request, reductionKey, maxOutput, format } = prepared;
    let dispatch: AmplificationDispatch<unknown>;
    let sentImage: Readonly<FinalAmplificationRequest> | undefined;
    let shared: NonNullable<ReturnType<AmplificationRunLedger['reserve']>> | undefined;
    let sharedBlock: 'shared-run-token-budget' | 'shared-run-budget-unproved' | undefined;
    const tracked: AmplificationAdapter<unknown> = {
      currentRouteRevision: adapter.currentRouteRevision,
      countInput: adapter.countInput,
      send: (image, abort) => {
        sentImage = image;
        calls++;
        return adapter.send(image, abort, shared?.reservationId);
      },
    };
    try {
      dispatch = await dispatchAmplification(request, limits, tracked,
        signal, (budget, image) => {
          if (budget.reservedTokens > o.maxTotalTokens - settledTokens - heldTokens) return false;
          if (adapter.runLedger) {
            try {
              const reservation = adapter.runLedger.reserve(budget, image);
              if (!reservation) {
                sharedBlock = 'shared-run-token-budget';
                return false;
              }
              shared = reservation;
            } catch {
              sharedBlock = 'shared-run-budget-unproved';
              return false;
            }
          }
          heldTokens += budget.reservedTokens;
          return true;
        });
    } catch {
      return { kind: 'stop', reason: 'dispatch-outcome-unknown' };
    }
    if (dispatch.status === 'blocked') {
      if (dispatch.reason === 'input-over-limit' || dispatch.reason === 'total-over-window') return { kind: 'resize', reason: 'local-window' };
      return { kind: 'stop', reason: sharedBlock ?? dispatch.reason };
    }
    const receipt = dispatch.value as Partial<LocalAmplificationReceipt> | null;
    const stop = receipt?.stop;
    if (!receipt || !sentImage || receipt.image !== sentImage || !acceptedReceiptStop(stop)) {
      return { kind: 'stop', reason: signal?.aborted ? 'cancelled' : 'unproved-dispatch-receipt' };
    }
    const usage = receipt.usage;
    if (o.requireUsageReceipt === true && usage === undefined) return { kind: 'stop', reason: 'dispatch-usage-unproved' };
    const settled = usage === undefined ? null : settleUsage(usage, stop, dispatch, maxOutput, shared);
    if (settled) return settled;
    const classified = classifyReceiptStop(stop, reductionKey);
    if (classified) return classified;
    const reply = receipt.value as (Partial<Node> & { selectedClaimIds?: unknown }) | null;
    const allowed = work.stage === 'reduce' ? new Set(work.summaries.flatMap(n => n.citations.map(spanKey))) : null;
    const allCitations = new Map<string, AmplificationSpan>();
    let evidenceChars = 0, referenceCount = 0;
    function validateCitations(inputCitations: unknown): AmplificationSpan[] | 'invalid-citations' | 'evidence-budget' {
      if (!Array.isArray(inputCitations) || !inputCitations.length || inputCitations.length > o.maxCitations - referenceCount) {
        return 'invalid-citations';
      }
      referenceCount += inputCitations.length;
      const own = new Map<string, AmplificationSpan>();
      for (const c of inputCitations) {
        const id = c?.id, start = c?.start, end = c?.end;
        if (typeof id !== 'string' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
          return 'invalid-citations';
        }
        const span: AmplificationSpan = { id, start, end };
        const key = spanKey(span);
        if (work.stage === 'extract' && (span.id !== work.span.id || span.start < work.span.start || span.end > work.span.end ||
            betweenSurrogates(work.text, span.start - work.span.start) || betweenSurrogates(work.text, span.end - work.span.start))) {
          return 'invalid-citations';
        }
        if (allowed && !allowed.has(key)) return 'invalid-citations';
        if (!allCitations.has(key)) {
          if (span.end - span.start > o.maxEvidenceChars - evidenceChars) return 'evidence-budget';
          evidenceChars += span.end - span.start;
          allCitations.set(key, span);
        }
        own.set(key, span);
      }
      return [...own.values()];
    }
    /** Validate a claims-format reply into a reduction node. */
    function formatReplyResult(reply: (Partial<Node> & { selectedClaimIds?: unknown }) | null, work: Work,
      format: AmplificationResponseFormat, allowed: Set<string> | null): Attempt {
      let incoming = reply?.claims;
      if (format === 'claim-select/v1' && work.stage === 'reduce') {
        const selected = selectIncomingClaims(reply, work);
        if (typeof selected === 'string') return { kind: 'stop', reason: selected };
        incoming = selected;
      }
      if (!Array.isArray(incoming) || incoming.length > o.maxCitations || (incoming.length === 0 && allowed?.size)) {
        return { kind: 'stop', reason: 'invalid-claims' };
      }
      const claims: AmplificationClaim[] = [];
      let chars = 0;
      for (const claim of incoming) {
        const statement = claim?.statement;
        if (typeof statement !== 'string' || statement.length > o.maxSummaryChars - chars - (claims.length ? 1 : 0) || !statement.trim()) {
          return { kind: 'stop', reason: 'invalid-claims' };
        }
        chars += statement.length + (claims.length ? 1 : 0);
        const citations = validateCitations(claim.citations);
        if (typeof citations === 'string') return { kind: 'stop', reason: citations };
        claims.push({ statement, citations });
      }
      return { kind: 'ok', node: { summary: claims.map(c => c.statement).join('\n'), claims, citations: [...allCitations.values()] } };
    }
    /** Validate a plain summary reply into a reduction node. */
    function summaryReplyResult(reply: (Partial<Node> & { selectedClaimIds?: unknown }) | null): Attempt {
      const summary = reply?.summary;
      if (typeof summary !== 'string' || summary.length > o.maxSummaryChars || !summary.trim()) return { kind: 'stop', reason: 'invalid-summary' };
      const citations = validateCitations(reply?.citations);
      if (typeof citations === 'string') return { kind: 'stop', reason: citations };
      return { kind: 'ok', node: { summary, citations } };
    }
    if (format) return formatReplyResult(reply, work, format, allowed);
    return summaryReplyResult(reply);
  }

  /** Budget gates and the final serialized request for one invocation. */
  function prepareInvoke(work: Work): { kind: 'stop'; reason: string } | { kind: 'resize'; reason: ProviderResize } |
    { request: NonNullable<ReturnType<typeof finalizeAmplificationRequest>>; reductionKey: string | null;
      maxOutput: number; format: AmplificationResponseFormat | undefined } {
    if (signal?.aborted) return { kind: 'stop', reason: 'cancelled' };
    if (checks >= o.maxChecks) return { kind: 'stop', reason: 'check-budget' };
    if (calls >= o.maxCalls) return { kind: 'stop', reason: 'call-budget' };
    checks++;
    const maxOutput = work.stage === 'extract' ? o.extractOutput : o.reduceOutput;
    const format = o.responseFormat;
    const logical = format && work.stage === 'reduce'
      ? { stage: work.stage, summaries: work.summaries.map(n => amplificationClaimNode(format, n.claims ?? [])) } : work;
    const draft = Object.freeze({ routeRevision: limits.routeRevision,
      body: encodeAmplificationWork(logical, maxOutput, o.objective, o.responseFormat), maxOutput });
    const request = finalizeAmplificationRequest(draft, adapter);
    if (!request) return { kind: 'stop', reason: 'final-request-unproved' };
    const reductionKey = work.stage === 'reduce' && maxRecoverySplits > 0 ? createHash('sha256').update(request.body).digest('hex') : null;
    const rejected = reductionKey && rejectedReductions.get(reductionKey);
    if (rejected) return { kind: 'resize', reason: rejected };
    return { request, reductionKey, maxOutput, format };
  }

  /** Charge a returned usage receipt against the reservation and ledger. */
  function settleUsage(usage: NonNullable<LocalAmplificationReceipt['usage']>, stop: NonNullable<LocalAmplificationReceipt['stop']>,
    dispatch: Extract<AmplificationDispatch<unknown>, { status: 'dispatched' }>, maxOutput: number,
    shared: NonNullable<ReturnType<AmplificationRunLedger['reserve']>> | undefined): { kind: 'stop'; reason: string } | null {
    if (!usage) return { kind: 'stop', reason: 'invalid-usage' };
    const { input, output, extraReasoning } = usage;
    if (!natural(input) || !natural(output) || !natural(extraReasoning) ||
        (stop === 'complete' && (!positive(input) || !positive(output)))) {
      return { kind: 'stop', reason: 'invalid-usage' };
    }
    const { guardedInput, reservedTokens } = dispatch.budget;
    if (input > guardedInput || output > maxOutput || extraReasoning > limits.extraReasoning) {
      return { kind: 'stop', reason: 'usage-over-reservation' };
    }
    const used = input + output + extraReasoning;
    if (shared) {
      try {
        if (!shared.settle(used)) return { kind: 'stop', reason: 'shared-run-budget-unproved' };
      } catch { return { kind: 'stop', reason: 'shared-run-budget-unproved' }; }
    }
    heldTokens -= reservedTokens;
    settledTokens += used;
    return null;
  }

  /** Classify terminal receipt stops, recording resize-rejected reductions. */
  function classifyReceiptStop(stop: NonNullable<LocalAmplificationReceipt['stop']>, reductionKey: string | null):
    { kind: 'stop'; reason: string } | { kind: 'resize'; reason: ProviderResize } | null {
    if (signal?.aborted) return { kind: 'stop', reason: 'cancelled' };
    if (stop === 'shard-failed') return { kind: 'stop', reason: 'shard-failed' };
    if (stop === 'failed') return { kind: 'stop', reason: 'adapter-failed' };
    if (stop === 'truncated' || stop === 'input-rejected') {
      const reason = stop === 'truncated' ? 'truncated-reply' : 'provider-input-over-window';
      if (maxRecoverySplits === 0) return { kind: 'stop', reason };
      if (reductionKey) rejectedReductions.set(reductionKey, reason);
      return { kind: 'resize', reason };
    }
    return null;
  }

  /** Reconstruct claim-select reduction input from the current group only. */
  function selectIncomingClaims(reply: (Partial<Node> & { selectedClaimIds?: unknown }) | null,
    work: Extract<Work, { stage: 'reduce' }>): readonly AmplificationClaim[] | 'invalid-claim-selection' {
    const candidates = new Map<string, AmplificationClaim>();
    for (const node of work.summaries) {
      for (const claim of node.claims ?? []) {
        const id = amplificationClaimId(claim);
        if (!candidates.has(id)) candidates.set(id, claim);
      }
    }
    const ids = reply?.selectedClaimIds;
    if (!Array.isArray(ids) || ids.length > o.maxCitations || (ids.length === 0 && candidates.size > 0)) {
      return 'invalid-claim-selection';
    }
    const selected = new Set<string>();
    for (const id of ids) {
      if (typeof id !== 'string' || !candidates.has(id) || selected.has(id)) return 'invalid-claim-selection';
      selected.add(id);
    }
    // Reconstruct from the current group in source/order-of-input order.
    // No model-supplied prose or updated citations enter reduction output.
    return [...candidates].flatMap(([id, claim]) => selected.has(id) ? [claim] : []);
  }

  let nodes: Node[] = [];
  const failedShards: (AmplificationSpan & { reason: string })[] = [];
  function skipFailedShard(span: AmplificationSpan, reason: string): boolean {
    if (signal?.aborted || failedShards.length >= (o.maxSkippedShards ?? 0) ||
        (reason !== 'shard-failed' && reason !== 'truncated-reply' && reason !== 'provider-input-over-window')) return false;
    failedShards.push({ ...span, reason });
    return true;
  }
  function stopExtraction(reason: string): LocalAmplificationResult {
    if (reason === 'cancelled' || signal?.aborted) return halt('cancelled');
    const result = halt(reason);
    if (o.responseFormat !== 'claim-union/v1' || (!covered.length && !failedShards.length && !requestedRanges)) return result;
    // Accepted intervals are ordered and disjoint, but failed shards can
    // leave holes before a later success. Compute the actual complement.
    const uncovered = computeUncovered();
    const pages = covered.length ? unionClaims(nodes, o) : null;
    // Only known pre-dispatch stops or proved provider outcomes are eligible.
    // A future stop reason must opt in explicitly; count/ledger/protocol faults
    // and unknown transport outcomes retain coverage but cannot be replayed.
    const canSupplement = supplementEligible(reason);
    return { ...result, uncovered,
      ...(canSupplement && result.status === 'partial' && uncovered.length ? { supplementEligibility: 'known-outcome/v1' as const } : {}),
      ...(failedShards.length ? { failedShards } : {}),
      ...(pages ? renderUnion(pages) : covered.length ? { evidenceOmitted: 'claim-union-budget' as const } : {}) };
  }
  /** Complement of the accepted intervals within the extraction targets. */
  function computeUncovered(): AmplificationSpan[] {
    const uncovered: AmplificationSpan[] = [];
    let i = 0;
    for (const { id, start, end } of targets) {
      let cursor = start;
      while (covered[i]?.id === id && covered[i]!.start < end) {
        const span = covered[i++]!;
        if (span.start > cursor) uncovered.push({ id, start: cursor, end: span.start });
        cursor = span.end;
      }
      if (cursor < end) uncovered.push({ id, start: cursor, end });
    }
    return uncovered;
  }
  /** Stop reasons that may later be replayed as supplements. */
  function supplementEligible(reason: string): boolean {
    return reason === 'call-budget' || reason === 'check-budget' || reason === 'run-token-budget' ||
      reason === 'shared-run-token-budget' || reason === 'shard-failures' || reason === 'shard-failed' ||
      reason === 'truncated-reply' || reason === 'provider-input-over-window' || reason === 'recovery-budget' ||
      reason === 'minimum-shard-over-window';
  }
  function renderUnion(pages: Node[]) {
    const first = pages[0]!;
    return pages.length === 1 ? { summary: first.summary, claims: first.claims ?? [], evidence: readEvidence(first) }
      : { claimPages: pages.map(node => ({ claims: node.claims ?? [], evidence: readEvidence(node) })) };
  }
  /** Extract every target shard, splitting oversized shards on demand. */
  async function extractAllTargets(): Promise<LocalAmplificationResult | null> {
    for (const { id, start, end: targetEnd } of targets) {
      const text = sourceById.get(id)!;
      for (let offset = start; offset < targetEnd;) {
        let end = offset + Math.min(o.maxShardChars, targetEnd - offset);
        if (betweenSurrogates(text, end)) end--;
        const pending = [{ start: offset, end }];
        offset = end;
        while (pending.length) {
          const span = { id, ...pending.pop()! };
          const result = await invoke({ stage: 'extract', span, text: text.slice(span.start, span.end) });
          if (result.kind === 'stop') {
            if (skipFailedShard(span, result.reason)) continue;
            return stopExtraction(result.reason);
          }
          if (result.kind === 'ok') {
            nodes.push(result.node);
            covered.push(span);
            continue;
          }
          const split = divide(text, span.start, span.end);
          if (split === null) {
            if (skipFailedShard(span, result.reason)) continue;
            return stopExtraction(result.reason === 'local-window' ? 'minimum-shard-over-window' : result.reason);
          }
          if (!tryDownsize(result.reason)) return stopExtraction('recovery-budget');
          pending.push({ start: split, end: span.end }, { start: span.start, end: split });
        }
      }
    }
    return null;
  }
  const extraction = await extractAllTargets();
  if (extraction !== null) return extraction;

  if (o.responseFormat === 'claim-union/v1') {
    if (signal?.aborted) return halt('cancelled');
    if (failedShards.length) return stopExtraction('shard-failures');
    const merged = unionClaims(nodes, o);
    if (!merged) return { ...halt('claim-union-budget'), extractionCoverage: 'complete' };
    return { status: 'complete', extractionCoverage: 'complete', covered, checks, calls, ...accounting(), ...rangeMetadata(), ...renderUnion(merged) };
  }
  /** Reduce nodes pairwise until a single summary remains. */
  async function reduceAllNodes(): Promise<LocalAmplificationResult | null> {
    while (nodes.length > 1) {
      const next: Node[] = [];
      for (let i = 0; i < nodes.length;) {
        let width = Math.min(o.maxGroupSize, nodes.length - i);
        let merged = false;
        while (width >= 2) {
          const result = await invoke({ stage: 'reduce', summaries: nodes.slice(i, i + width) });
          if (result.kind === 'stop') return halt(result.reason);
          if (result.kind === 'ok') {
            next.push(result.node);
            i += width;
            merged = true;
            break;
          }
          if (width === 2) {
            if (result.reason !== 'local-window') return halt(result.reason);
            break;
          }
          if (!tryDownsize(result.reason)) return halt('recovery-budget');
          width = Math.max(2, Math.ceil(width / 2));
        }
        if (!merged) next.push(nodes[i++]!);
      }
      if (next.length >= nodes.length) return halt('reduction-no-progress');
      nodes = next;
    }
    return null;
  }
  const reduction = await reduceAllNodes();
  if (reduction !== null) return reduction;
  function readEvidence(node: Node) {
    return node.citations.map(span => ({ ...span, text: sourceById.get(span.id)!.slice(span.start, span.end) }));
  }
  const node = nodes[0]!;
  const evidence = readEvidence(node);
  return { status: 'complete', summary: node.summary, ...(node.claims ? { claims: node.claims } : {}), covered, checks, calls, ...accounting(), evidence };
}
