import { expect, it } from 'vitest';
import { createAmplificationExcerptAudit, hasConsistentAmplificationEvidence, indexAmplificationEvidenceCoverage } from '../src/context-amplification-evidence.js';

it('checks exact UTF-16 excerpt lengths and citation links without judging claims', () => {
  const span = { id: 'a', start: 3, end: 5 };
  const valid = { claims: [{ statement: 'Unchecked inference', citations: [span] }], evidence: [{ ...span, text: '🧪' }] };
  expect(hasConsistentAmplificationEvidence(valid, true)).toBe(true);
  for (const patch of [
    { evidence: [] }, { evidence: [...valid.evidence, ...valid.evidence] }, { evidence: [{ ...span, text: 'X' }] },
    { claims: [] }, { claims: [{ ...valid.claims[0], citations: [{ ...span, id: 'other' }] }] },
    { claims: [{ ...valid.claims[0], citations: [] }] }, { claims: undefined },
  ]) expect(hasConsistentAmplificationEvidence({ ...valid, ...patch }, true)).toBe(false);
  expect(hasConsistentAmplificationEvidence({ claims: [], evidence: [] }, true)).toBe(true);
  expect(hasConsistentAmplificationEvidence({ evidence: valid.evidence })).toBe(true);
});

it('allows interior citations but not fabricated coverage, gaps or stitches across shards', () => {
  const span = (start: number, end: number, id = 'a') => ({ id, start, end });
  const index = indexAmplificationEvidenceCoverage([span(6, 9), span(0, 2), span(2, 4)]);
  expect(index).not.toBeNull();
  expect(index!(span(6, 8))).toBe(true);
  expect(index!(span(0, 2))).toBe(true);
  expect(index!(span(1, 3))).toBe(false);
  expect(index!(span(3, 7))).toBe(false);
  expect(index!(span(8, 10))).toBe(false);
  expect(index!(span(0, 2, 'other'))).toBe(false);
  expect(indexAmplificationEvidenceCoverage([span(0, 3), span(2, 4)])).toBeNull();
});

it('compares exact code units only for identical source coordinates', () => {
  const compare = createAmplificationExcerptAudit().record;
  const span = { id: 'a', start: 0, end: 1 };
  expect(compare(span, '\ud800')).toBe(true);
  expect(compare(span, '\ud801')).toBe(false);
  expect(compare(span, '\ud800')).toBe(true);
  expect(compare({ ...span, id: 'b' }, '\ud801')).toBe(true);
  expect(compare({ ...span, start: 1, end: 2 }, '\ud801')).toBe(true);
  expect(createAmplificationExcerptAudit().record(span, '\ud801')).toBe(true);
});

it('checks nested overlaps against the furthest earlier end, independent of page order', () => {
  const audit = (tail: string, id = 'a') => {
    const excerpts = createAmplificationExcerptAudit();
    excerpts.record({ id, start: 3, end: 7 }, tail);
    excerpts.record({ id: 'a', start: 1, end: 2 }, 'b');
    excerpts.record({ id: 'a', start: 0, end: 6 }, 'abcdef');
    return excerpts.isConsistent();
  };
  expect(audit('defg')).toBe(true);
  expect(audit('dXfg')).toBe(false);
  expect(audit('dXfg', 'b')).toBe(true);
});
