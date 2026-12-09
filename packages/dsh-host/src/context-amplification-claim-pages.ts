import type { AmplificationClaimPage, AmplificationSpan } from './context-amplification-runner.js';
import { maxAmplificationClaimPages } from './context-amplification-task.js';

type Scope = { readonly runId: string; readonly snapshotId: string };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const spanKey = (s: AmplificationSpan) => JSON.stringify([s.id, s.start, s.end]);
const encode = (scope: Scope, page: number, totalPages: number, data: AmplificationClaimPage, partialReason?: string) =>
  JSON.stringify({
    ...scope, kind: 'claim-page/v1', page, totalPages,
    ...(partialReason === undefined ? {} : { partialReason }),
    claims: data.claims, evidence: data.evidence,
  });

/** Refine logical pages against the final JSON byte cap. A claim and all of its
 * citations move together; the same excerpt is counted once per page. */
export function packAmplificationClaimPages(scope: Scope, logicalPages: readonly AmplificationClaimPage[],
  maxPages: number, maxBytes: number, partialReason?: string): string[] | null {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > maxAmplificationClaimPages ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) return null;
  function pack(totalPlaceholder: number): AmplificationClaimPage[] | null {
    const output: AmplificationClaimPage[] = [];
    for (const source of logicalPages) {
      const excerpts = new Map(source.evidence.map(e => [spanKey(e), { entry: e, bytes: bytes(e) }]));
      let claims: AmplificationClaimPage['claims'][number][] = [];
      let evidence: AmplificationClaimPage['evidence'][number][] = [];
      let seen = new Set<string>();
      const envelopeBytes = () => Buffer.byteLength(encode(scope, output.length + 1, totalPlaceholder, { claims: [], evidence: [] }, partialReason), 'utf8');
      let filled = envelopeBytes();
      function put(claim: AmplificationClaimPage['claims'][number], claimBytes: number): boolean {
        let extra = claimBytes + (claims.length ? 1 : 0);
        const additions = new Map<string, AmplificationClaimPage['evidence'][number]>();
        for (const ref of claim.citations) {
          const key = spanKey(ref);
          if (seen.has(key) || additions.has(key)) continue;
          const excerpt = excerpts.get(key);
          if (!excerpt) return false;
          extra += excerpt.bytes + (evidence.length + additions.size ? 1 : 0);
          additions.set(key, excerpt.entry);
        }
        if (extra > maxBytes - filled) return false;
        filled += extra;
        claims.push(claim);
        for (const [key, excerpt] of additions) {
          seen.add(key);
          evidence.push(excerpt);
        }
        return true;
      }
      for (const claim of source.claims) {
        const size = bytes(claim);
        if (put(claim, size)) continue;
        if (!claims.length || output.length + 1 >= maxPages) return null;
        output.push({ claims, evidence });
        claims = [];
        evidence = [];
        seen = new Set();
        filled = envelopeBytes();
        if (!put(claim, size)) return null;
      }
      if (claims.length) output.push({ claims, evidence });
      if (output.length > maxPages) return null;
    }
    return output;
  }
  let pages = pack(1);
  // The byte count of an integer field changes with its decimal width. The
  // host page limit is 32, so one retry with two digits is sufficient.
  if (pages && pages.length >= 10) pages = pack(10);
  if (!pages?.length) return null;
  const wire = pages.map((data, i) => encode(scope, i + 1, pages.length, data, partialReason));
  return wire.every(page => Buffer.byteLength(page, 'utf8') <= maxBytes) ? wire : null;
}
