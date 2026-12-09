import { describe, expect, it } from 'vitest';
import { combinePublishedAmplificationCoverage as combine } from '../src/context-amplification-coverage.js';

const materialsIdentity = 'a'.repeat(64);
const sourceExtents = [{ id: 'source', lengthUtf16: 5, sha256: 'c'.repeat(64) }];
const span = (start: number, end: number) => ({ id: 'source', start, end });
const root = { id: 'root', result: { status: 'partial', materialsIdentity, sourceExtents, covered: [span(0, 1), span(4, 5)], uncovered: [span(1, 4)] } };
const child = { id: 'child', result: { status: 'partial', materialsIdentity, sourceExtents, supplementOf: 'root',
  requestedRanges: [span(1, 4)], covered: [span(2, 3)], uncovered: [span(1, 2), span(3, 4)] } };
const end = { id: 'end', result: { status: 'complete', materialsIdentity, sourceExtents, supplementOf: 'child',
  requestedRanges: [span(1, 2), span(3, 4)], covered: [span(1, 2), span(3, 4)] } };

describe('published supplement coverage', () => {
  it('coalesces coverage across a linear chain while preserving interior holes', () => {
    expect(combine([root, child])).toEqual({ status: 'coverage-partial', covered: [span(0, 1), span(2, 3), span(4, 5)],
      uncovered: [span(1, 2), span(3, 4)] });
    expect(combine([root, child, end])).toEqual({ status: 'coverage-complete', covered: [span(0, 5)], uncovered: [] });
  });

  it('can validate a targeted root for repair without certifying whole-source coverage', () => {
    const targeted = { id: 'targeted', result: { ...root.result, requestedRanges: [span(1, 4)],
      covered: [span(1, 2)], uncovered: [span(2, 4)] } };
    expect(combine([targeted])).toBeNull();
    expect(combine([targeted], true)).toEqual({ status: 'coverage-partial', covered: [span(1, 2)], uncovered: [span(2, 4)] });
  });

  it('rejects omitted tails or sources even when all reported intervals are marked complete', () => {
    const complete = { id: 'whole', result: { status: 'complete', materialsIdentity, sourceExtents, covered: [span(0, 5)] } };
    expect(combine([complete])).toMatchObject({ status: 'coverage-complete' });
    for (const patch of [
      { sourceExtents: undefined }, { sourceExtents: [...sourceExtents, { id: 'second', lengthUtf16: 1, sha256: 'd'.repeat(64) }] },
      { sourceExtents: [...sourceExtents, ...sourceExtents] }, { covered: [span(0, 4)] },
      { covered: [span(0, 6)] }, { uncovered: null },
    ]) expect(combine([{ ...complete, result: { ...complete.result, ...patch } }])).toBeNull();
    expect(combine([root, { ...child, result: { ...child.result, sourceExtents: [{ ...sourceExtents[0]!, lengthUtf16: 4 }] } }])).toBeNull();
  });

  it('requires actual full intervals even with an explicit extraction-complete marker', () => {
    const result = { ...root.result, extractionCoverage: 'complete', covered: [span(0, 5)], uncovered: [] };
    expect(combine([{ id: 'root', result }])).toMatchObject({ status: 'coverage-complete' });
    expect(combine([{ id: 'root', result: { ...result, covered: [span(0, 4)] } }])).toBeNull();
    expect(combine([{ id: 'root', result: { ...result, uncovered: [span(4, 5)] } }])).toBeNull();
    expect(combine([{ id: 'root', result: { ...result, extractionCoverage: undefined } }])).toBeNull();
  });

  it('cannot fill a gap with overlapping reports, different material, or unrelated publications', () => {
    for (const patch of [
      { supplementOf: 'different' }, { materialsIdentity: 'b'.repeat(64) },
      { sourceExtents: [{ ...sourceExtents[0]!, sha256: 'd'.repeat(64) }] },
      { sourceExtents: [{ id: 'source', lengthUtf16: 5 }] },
      { requestedRanges: [span(0, 4)] }, { covered: [span(0, 3)] },
      { uncovered: [span(1, 3), span(3, 4)] }, { covered: [span(2, 3), span(2, 3)] },
      { status: 'complete' }, { uncovered: [] },
    ]) expect(combine([root, { ...child, result: { ...child.result, ...patch } }])).toBeNull();
    expect(combine([root, end])).toBeNull();
    expect(combine([child])).toBeNull();
  });
});
