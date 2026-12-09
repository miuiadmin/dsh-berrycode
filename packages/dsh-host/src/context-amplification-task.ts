import { createHash } from 'node:crypto';

/** Bound task metadata before serialization; never truncate the task. */
export function validAmplificationObjective(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 8192 && value.trim().length > 0;
}

export type AmplificationResponseFormat = 'claim-linked/v1' | 'claim-select/v1' | 'claim-union/v1';
export function validAmplificationResponseFormat(value: unknown): value is AmplificationResponseFormat | undefined {
  return value === undefined || value === 'claim-linked/v1' || value === 'claim-select/v1' || value === 'claim-union/v1';
}

/** Same logical envelope for both startup probe and actual work. */
export function encodeAmplificationWork(work: object, maxOutput: number, objective?: string, responseFormat?: AmplificationResponseFormat): string {
  return JSON.stringify({ ...work, ...(objective === undefined ? {} : { objective }), ...(responseFormat ? { responseFormat } : {}), maxOutput });
}

interface ClaimImage {
  readonly statement: string;
  readonly citations: readonly { readonly id: string; readonly start: number; readonly end: number }[];
}

export function amplificationClaimId(claim: ClaimImage): string {
  return createHash('sha256').update(JSON.stringify(['claim/v1', claim.statement,
    claim.citations.map(c => [c.id, c.start, c.end]),
  ])).digest('hex');
}

export function amplificationClaimNode(format: AmplificationResponseFormat, claims: readonly ClaimImage[]) {
  return { claims: format === 'claim-select/v1' ? claims.map(claim => ({ ...claim, claimId: amplificationClaimId(claim) })) : claims };
}

export const maxAmplificationClaimPages = 32;
export function validAmplificationPageLimit(limit: unknown, format: AmplificationResponseFormat | undefined): boolean {
  return limit === undefined || (format === 'claim-union/v1' && typeof limit === 'number' && Number.isSafeInteger(limit) &&
    limit >= 1 && limit <= maxAmplificationClaimPages);
}

/** Best-effort extraction is opt-in, and only meaningful for local union. */
export function validAmplificationSkipLimit(limit: unknown, format: AmplificationResponseFormat | undefined): boolean {
  return limit === undefined || limit === 0 || (format === 'claim-union/v1' && typeof limit === 'number' &&
    Number.isSafeInteger(limit) && limit >= 1 && limit <= 32);
}
