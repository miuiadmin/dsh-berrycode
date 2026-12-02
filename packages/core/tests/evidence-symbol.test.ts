import { describe, expect, it } from 'vitest';
import { checkEvidenceSymbolInText, EVIDENCE_SYMBOL_KEYWORDS } from '../src/index.js';

const FILE = ['import { x } from "y";', '', 'export function computeTotal(a: number) {', '  return a + 1;', '}', '', '', '', '', 'export const tail = 1;'].join('\n');
const check = (line: number, symbol: string | undefined) => checkEvidenceSymbolInText(FILE, line, symbol, 'REQ-1', 'src/a.ts');

describe('P4 evidenceSymbol window check (pure core)', () => {
  it('rejects a missing or blank symbol', () => {
    expect(check(3, undefined)).toContain('requires a literal evidenceSymbol');
    expect(check(3, '   ')).toContain('requires a literal evidenceSymbol');
  });

  it('rejects a symbol shorter than 4 chars', () => {
    expect(check(3, 'a+1')).toContain('>= 4 non-whitespace chars');
  });

  it('rejects a generic language keyword, case-insensitively', () => {
    expect(EVIDENCE_SYMBOL_KEYWORDS.has('return')).toBe(true);
    expect(check(4, 'return')).toContain('generic language keyword');
    expect(check(3, 'EXPORT')).toContain('generic language keyword');
  });

  it('accepts a symbol within ±3 lines and rejects one outside the window', () => {
    expect(check(3, 'computeTotal')).toBeNull();
    expect(check(6, 'computeTotal')).toBeNull();
    expect(check(7, 'computeTotal')).toContain('not found near src/a.ts:7 (±3 lines)');
    expect(check(3, 'tail = 1')).toContain('not found');
  });

  it('matches across collapsed whitespace', () => {
    expect(check(4, 'return   a +  1')).toBeNull();
  });
});
