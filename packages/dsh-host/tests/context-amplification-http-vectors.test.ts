import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { amplificationLedgerImageDigest, amplificationRequestDigest } from '../src/context-amplification-http-digests.js';

it('matches the gateway handoff vector and binds whitespace and Unicode in the counted body', () => {
  const vector = JSON.parse(readFileSync(new URL('./context-amplification-http-vectors.json', import.meta.url), 'utf8'));
  const { image, countReceipt, requestDigest, ledgerImageDigest } = vector;
  expect(amplificationRequestDigest(image)).toBe(requestDigest);
  expect(amplificationLedgerImageDigest(image)).toBe(ledgerImageDigest);
  expect(countReceipt).toMatchObject({ routeRevision: image.routeRevision, requestDigest });
  for (const altered of [{ ...image, body: JSON.stringify(JSON.parse(image.body)) }, { ...image, maxOutput: image.maxOutput + 1 },
    { ...image, routeRevision: '0'.repeat(64) }]) {
    expect(amplificationRequestDigest(altered)).not.toBe(requestDigest);
    expect(amplificationLedgerImageDigest(altered)).not.toBe(ledgerImageDigest);
  }
});
