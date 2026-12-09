import { describe, expect, it } from 'vitest';
import { packAmplificationClaimPages } from '../src/context-amplification-claim-pages.js';

const scope = { runId: 'r1', snapshotId: 's1' };
const text = '规则 🧪"\\\n';
const logical = (id: string) => {
  const span = { id, start: 0, end: text.length };
  return { claims: [{ statement: text, citations: [span] }], evidence: [{ ...span, text }] };
};

describe('serialized claim page byte budget', () => {
  it('accounts for escaped text, Unicode bytes, and the decimal widths of page metadata', () => {
    const pages = Array.from({ length: 10 }, (_, i) => logical(`s${i}`));
    const wire = packAmplificationClaimPages(scope, pages, 10, 1000)!;
    expect(wire).toHaveLength(10);
    const cap = Buffer.byteLength(wire[9]!, 'utf8');
    expect(cap).toBe(Buffer.byteLength(wire[0]!, 'utf8') + 1);
    expect(packAmplificationClaimPages(scope, pages, 10, cap)).toEqual(wire);
    expect(packAmplificationClaimPages(scope, pages, 10, cap - 1)).toBeNull();
  });

  it('keeps each claim indivisible with all of its referenced excerpts', () => {
    const a = logical('a'), b = logical('b');
    const claim = { statement: text, citations: [...a.claims[0]!.citations, ...b.claims[0]!.citations] };
    const joined = [{ claims: [claim], evidence: [...a.evidence, ...b.evidence] }];
    const wire = packAmplificationClaimPages(scope, joined, 2, 1000)!;
    expect(wire).toHaveLength(1);
    expect(JSON.parse(wire[0]!).evidence).toHaveLength(2);
    expect(packAmplificationClaimPages(scope, joined, 2, Buffer.byteLength(wire[0]!, 'utf8') - 1)).toBeNull();
  });
});
