import type { AmplificationSpan } from './context-amplification-runner.js';

export const maxCoveragePublications = 32;
export interface PublishedCoverageFields {
  readonly status?: unknown;
  readonly extractionCoverage?: unknown;
  readonly materialsIdentity?: unknown;
  readonly supplementOf?: unknown;
  readonly requestedRanges?: unknown;
  readonly covered?: unknown;
  readonly uncovered?: unknown;
  readonly sourceExtents?: unknown;
}

// Reject overlap instead of normalizing it away. Adjacent intervals coalesce.
function normalize(raw: unknown): AmplificationSpan[] | null {
  if (!Array.isArray(raw) || raw.length > 8192) return null;
  const sorted: AmplificationSpan[] = [];
  for (const item of raw) {
    const id = item?.id, start = item?.start, end = item?.end;
    if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null;
    sorted.push({ id, start, end });
  }
  sorted.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.start - b.start);
  const result: AmplificationSpan[] = [];
  for (const span of sorted) {
    const last = result.at(-1);
    if (last?.id !== span.id || last.end < span.start) result.push(span);
    else if (last.end === span.start) result[result.length - 1] = { ...last, end: span.end };
    else return null;
  }
  return result;
}

export interface AmplificationSourceExtent {
  readonly id: string;
  readonly lengthUtf16: number;
  readonly sha256: string;
}

export function snapshotAmplificationSourceExtents(raw: unknown): AmplificationSourceExtent[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) return null;
  const ids = new Set<string>(), extents: AmplificationSourceExtent[] = [];
  for (const entry of raw) {
    const { id, lengthUtf16, sha256 } = entry ?? {};
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || !Number.isSafeInteger(lengthUtf16) || lengthUtf16 <= 0 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return null;
    ids.add(id);
    extents.push({ id, lengthUtf16, sha256 });
  }
  return extents;
}

/** Reconstruct a single result's extraction target and prove that covered
 * and uncovered form its exact, disjoint partition. This does not prove ancestry. */
export function verifyPublishedAmplificationPartition(result: PublishedCoverageFields) {
  if (result.status !== 'complete' && result.status !== 'partial') return null;
  if (result.extractionCoverage !== undefined && result.extractionCoverage !== 'complete') return null;
  const done = result.status === 'complete' || result.extractionCoverage === 'complete';
  const extents = snapshotAmplificationSourceExtents(result.sourceExtents);
  if (!extents) return null;
  const lengths = new Map(extents.map(e => [e.id, e.lengthUtf16]));
  if (result.supplementOf !== undefined && (typeof result.supplementOf !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(result.supplementOf) || result.requestedRanges === undefined)) return null;
  const target = normalize(result.requestedRanges === undefined
    ? extents.map(e => ({ id: e.id, start: 0, end: e.lengthUtf16 })) : result.requestedRanges);
  if (!target?.length || target.some(span => span.end > (lengths.get(span.id) ?? 0))) return null;
  const covered = normalize(result.covered), uncovered = normalize(result.uncovered === undefined ? [] : result.uncovered);
  if (!covered?.length || !uncovered || done !== (uncovered.length === 0)) return null;
  const partition = normalize([...covered, ...uncovered]);
  if (!partition || JSON.stringify(partition) !== JSON.stringify(target)) return null;
  return { extents, target, covered, uncovered };
}

/** Only for confirmed, scope-verified publications. This checks reported
 * interval coverage, not claim truth, saved evidence pages or T3 completion. */
export function combinePublishedAmplificationCoverage(chain: readonly { id: string; result: PublishedCoverageFields }[],
  allowTargetedRoot = false) {
  if (!chain.length || chain.length > maxCoveragePublications || new Set(chain.map(item => item.id)).size !== chain.length) return null;
  const identity = chain[0]!.result.materialsIdentity;
  if (typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity)) return null;
  let expectedExtents: string | undefined;
  let covered: AmplificationSpan[] = [], remaining: AmplificationSpan[] = [];
  for (const [i, { result }] of chain.entries()) {
    if (result.materialsIdentity !== identity) return null;
    const current = verifyPublishedAmplificationPartition(result);
    if (!current) return null;
    const extents = JSON.stringify(current.extents);
    if (i === 0) {
      if (result.supplementOf !== undefined || (!allowTargetedRoot && result.requestedRanges !== undefined)) return null;
      expectedExtents = extents;
    } else if (extents !== expectedExtents || result.supplementOf !== chain[i - 1]!.id || !remaining.length ||
        JSON.stringify(current.target) !== JSON.stringify(remaining)) return null;
    const { covered: next, uncovered: missing } = current;
    const combined = normalize([...covered, ...next]);
    if (!combined) return null;
    covered = combined;
    remaining = missing;
  }
  return { status: remaining.length ? 'coverage-partial' as const : 'coverage-complete' as const, covered, uncovered: remaining };
}
