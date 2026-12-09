import { createHash } from 'node:crypto';
import type { FinalAmplificationRequest } from './context-amplification-budget.js';

function digest(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

/** Final counted envelope. Hash the body as a string, not as a parsed object. */
export function amplificationRequestDigest(image: Readonly<FinalAmplificationRequest>): string {
  return digest(['amplification-request/v1', image.routeRevision, image.maxOutput, image.body]);
}

/** Stable persisted accounting identity. Do not change the legacy array. */
export function amplificationLedgerImageDigest(image: Readonly<FinalAmplificationRequest>): string {
  return digest([image.routeRevision, image.maxOutput, image.body]);
}
