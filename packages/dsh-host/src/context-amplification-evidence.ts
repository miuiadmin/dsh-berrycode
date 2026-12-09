import type { AmplificationSource, AmplificationSpan } from './context-amplification-runner.js';

type ContainsSpan = (span: AmplificationSpan) => boolean;
export type CheckAmplificationExcerpt = (span: AmplificationSpan, text: string) => boolean;

function readSpan(raw: unknown): AmplificationSpan | null {
  if (!raw || typeof raw !== 'object') return null;
  const { id, start, end } = raw as { id?: unknown; start?: unknown; end?: unknown };
  if (typeof id !== 'string' || !id.trim() || typeof start !== 'number' || typeof end !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null;
  return { id, start, end };
}
const spanKey = ({ id, start, end }: AmplificationSpan) => JSON.stringify([id, start, end]);

/** Keep shard boundaries: a quote must come from one accepted extraction,
 * not be assembled across a gap or even across two adjacent shard replies. */
export function indexAmplificationEvidenceCoverage(raw: unknown): ContainsSpan | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > 8192) return null;
  const bySource = new Map<string, AmplificationSpan[]>();
  for (const item of raw) {
    const span = readSpan(item);
    if (!span) return null;
    const spans = bySource.get(span.id);
    if (spans) spans.push(span);
    else bySource.set(span.id, [span]);
  }
  for (const spans of bySource.values()) {
    spans.sort((a, b) => a.start - b.start);
    if (spans.some((span, i) => i > 0 && spans[i - 1]!.end > span.start)) return null;
  }
  return span => {
    const spans = bySource.get(span.id);
    if (!spans) return false;
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (spans[mid]!.start <= span.start) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && span.end <= spans[lo - 1]!.end;
  };
}

/** Accumulates only unique excerpts, not page bodies. Callers bound the
 * total serialized input before reading. Sort once, then compare each entry
 * against the prior interval with the furthest end: if prior entries agree,
 * that interval covers the entire overlap with the new entry. */
export function createAmplificationExcerptAudit() {
  const unique = new Map<string, AmplificationSpan & { text: string }>();
  const record: CheckAmplificationExcerpt = (span, text) => {
    const key = spanKey(span), prior = unique.get(key);
    if (prior) return prior.text === text;
    unique.set(key, { ...span, text });
    return true;
  };
  function isConsistent(): boolean {
    const ordered = [...unique.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.start - b.start || b.end - a.end);
    let furthest: (typeof ordered)[number] | undefined;
    for (const entry of ordered) {
      if (furthest?.id === entry.id && entry.start < furthest.end) {
        const overlap = Math.min(furthest.end, entry.end) - entry.start;
        const offset = entry.start - furthest.start;
        for (let i = 0; i < overlap; i++) {
          if (entry.text.charCodeAt(i) !== furthest.text.charCodeAt(offset + i)) return false;
        }
        if (entry.end <= furthest.end) continue;
      }
      furthest = entry;
    }
    return true;
  }
  function matchesSources(sources: readonly AmplificationSource[]): boolean {
    const byId = new Map(sources.map(({ id, text }) => [id, text]));
    const splitsPair = (text: string, i: number) => {
      const left = text.charCodeAt(i - 1), right = text.charCodeAt(i);
      return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
    };
    for (const { id, start, end, text } of unique.values()) {
      const source = byId.get(id);
      if (source === undefined || end > source.length || splitsPair(source, start) || splitsPair(source, end) ||
          source.slice(start, end) !== text) return false;
    }
    return true;
  }
  const citedSourceIds = () => new Set([...unique.values()].map(span => span.id));
  return { record, isConsistent, matchesSources, citedSourceIds };
}

type EvidencePayload = { claims?: unknown; evidence?: unknown };
type EvidencePorts = { contains?: ContainsSpan | undefined; checkExcerpt?: CheckAmplificationExcerpt | undefined };

function collectExcerptKeys(evidence: readonly any[], ports: EvidencePorts): Set<string> | null {
  const excerpts = new Set<string>();
  for (const item of evidence) {
    const span = readSpan(item);
    if (!span || (ports.contains && !ports.contains(span)) || typeof item.text !== 'string' ||
        item.text.length !== span.end - span.start) return null;
    const key = spanKey(span);
    if (excerpts.has(key) || (ports.checkExcerpt && !ports.checkExcerpt(span, item.text))) return null;
    excerpts.add(key);
  }
  return excerpts;
}

function claimsReferenceAllExcerpts(claims: readonly any[], excerpts: ReadonlySet<string>): boolean {
  const referenced = new Set<string>();
  for (const claim of claims) {
    if (typeof claim?.statement !== 'string' || !claim.statement.trim() ||
        !Array.isArray(claim.citations) || !claim.citations.length) return false;
    for (const citation of claim.citations) {
      const span = readSpan(citation);
      if (!span) return false;
      const key = spanKey(span);
      if (!excerpts.has(key)) return false;
      referenced.add(key);
    }
  }
  return referenced.size === excerpts.size;
}

/** Verify the internal links of a digest-verified payload, not the truth of a
 * statement or its entailment. The caller bounds the serialized byte size. */
export function hasConsistentAmplificationEvidence(payload: EvidencePayload, requireClaims = false,
  contains?: ContainsSpan, checkExcerpt?: CheckAmplificationExcerpt): boolean {
  if (!Array.isArray(payload.evidence)) return false;
  const excerpts = collectExcerptKeys(payload.evidence, { contains, checkExcerpt });
  if (excerpts === null) return false;
  if (payload.claims === undefined) return !requireClaims && excerpts.size > 0;
  if (!Array.isArray(payload.claims)) return false;
  return claimsReferenceAllExcerpts(payload.claims, excerpts);
}
