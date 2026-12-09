import { createPublicKey, verify } from 'node:crypto';
import type { AmplificationFinalUsage, AmplificationUsageAuthority, openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';

/** A final usage assertion is signed by a dedicated accounting trust anchor.
 * imageDigest is the ledger SHA-256 of JSON.stringify([routeRevision, maxOutput, body]).
 * No workspace path or prompt content is supplied in the portable receipt. */
export type AmplificationUsagePayload = Omit<AmplificationFinalUsage, 'workspaceRoot'> & { readonly profileId: string };
interface UsageTrust { readonly profileId: string; readonly keyId: string; readonly publicKeyPem: string }
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function decode(text: unknown, limit: number): Buffer | null {
  if (typeof text !== 'string' || !text.length || text.length > Math.ceil(limit * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.length <= limit && bytes.toString('base64url') === text ? bytes : null;
}

export function amplificationUsageSigningInput(keyId: string, json: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`berry-amplification-final-usage/v1\0${keyId}\0`, 'ascii'), json]);
}

export function amplificationMeterSigningInput(keyId: string, json: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`berry-amplification-metered-dispatch/v1\0${keyId}\0`, 'ascii'), json]);
}

function accountingKey(profileId: unknown, keyId: unknown, publicKeyPem: unknown) {
  if (!id(profileId) || !id(keyId) || typeof publicKeyPem !== 'string' || publicKeyPem.length > 4096 ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[\s\S]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(publicKeyPem)) return null;
  try {
    const key = createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch { return null; }
}

/** Validate the configured accounting trust anchor without a receipt or network. */
export function hasAmplificationAccountingTrust(config: Record<string, unknown>): boolean {
  return accountingKey(config.profileId, config.usageKeyId, config.usagePublicKeyPem) !== null;
}

function verifiedPayload(source: unknown, trust: UsageTrust, signingInput: typeof amplificationUsageSigningInput) {
  try {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const { keyId, payload, signature } = source as Record<string, unknown>;
    if (keyId !== trust.keyId || Object.keys(source).length !== 3) return null;
    const bytes = decode(payload, 4096), signed = decode(signature, 64);
    if (!bytes || signed?.length !== 64) return null;
    const key = accountingKey(trust.profileId, keyId, trust.publicKeyPem);
    if (!key || !verify(null, signingInput(trust.keyId, bytes), key, signed)) return null;
    const json = bytes.toString('utf8');
    if (!Buffer.from(json).equals(bytes)) return null;
    const data: unknown = JSON.parse(json);
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch { return null; }
}

function finalUsage(data: Record<string, unknown>, trust: UsageTrust): AmplificationUsagePayload | null {
  const { profileId, final, runId, reservationId, publicationId, imageDigest, routeRevision, input, output, extraReasoning } = data;
  if (profileId !== trust.profileId || final !== true || !id(runId) || !id(reservationId) || !id(publicationId) ||
      !digest(imageDigest) || !digest(routeRevision) || !count(input) || !count(output) || !count(extraReasoning)) return null;
  return Object.freeze({ profileId, final, runId, reservationId, publicationId, imageDigest, routeRevision, input, output, extraReasoning });
}

export function verifyAmplificationFinalUsage(source: unknown, trust: UsageTrust): AmplificationUsagePayload | null {
  const data = verifiedPayload(source, trust, amplificationUsageSigningInput);
  return data && Object.keys(data).length === 10 ? finalUsage(data, trust) : null;
}

export type AmplificationMeterPayload = AmplificationUsagePayload & {
  readonly dispatched: true;
  readonly requestDigest: string;
  readonly model: string;
  readonly costCurrency: 'USD';
  readonly costMicros: number;
};

export function verifyAmplificationMeterReceipt(source: unknown, trust: UsageTrust): AmplificationMeterPayload | null {
  const data = verifiedPayload(source, trust, amplificationMeterSigningInput);
  if (!data || Object.keys(data).length !== 15) return null;
  const base = finalUsage(data, trust);
  const { dispatched, requestDigest, model, costCurrency, costMicros } = data;
  return base && dispatched === true && digest(requestDigest) && typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model) &&
    costCurrency === 'USD' && count(costMicros) ? Object.freeze({ ...base, dispatched, requestDigest, model, costCurrency, costMicros }) : null;
}

/** The meter signature proves the issuer's observation; the local reservation
 * proves admitted bounds and prior settlement. Neither is inferred from the other. */
export function matchAmplificationMeterReceipt(receipt: AmplificationMeterPayload,
  budget: ReturnType<ReturnType<typeof openLocalAmplificationPublicationJournal>['readPublicationRequestBudget']>) {
  if (!budget || budget.publicationId !== receipt.publicationId || budget.reservationId !== receipt.reservationId ||
      budget.routeRevision !== receipt.routeRevision || budget.requestDigest !== receipt.requestDigest || budget.imageDigest !== receipt.imageDigest ||
      budget.settlement !== 'settled' || budget.used !== receipt.input + receipt.output + receipt.extraReasoning ||
      budget.inputUpper === null || budget.inputGuard === null || budget.guardedInput === null ||
      budget.outputCap === null || budget.extraReasoningCap === null ||
      receipt.input > budget.guardedInput || receipt.output > budget.outputCap || receipt.extraReasoning > budget.extraReasoningCap) return null;
  return { runId: receipt.runId, publicationId: receipt.publicationId, costCurrency: receipt.costCurrency, dispatch: {
    audit: 'verified', requestDigest: receipt.requestDigest, routeRevision: receipt.routeRevision, reservationId: receipt.reservationId,
    model: receipt.model, inputUpper: budget.inputUpper, inputGuard: budget.inputGuard, outputCap: budget.outputCap,
    extraReasoningCap: budget.extraReasoningCap, settlement: 'settled', costMicros: receipt.costMicros,
    usage: { input: receipt.input, output: receipt.output, extraReasoning: receipt.extraReasoning },
  } };
}

export const maxPublicationMeters = 100;
type PublicationBudget = NonNullable<ReturnType<ReturnType<typeof openLocalAmplificationPublicationJournal>['listPublicationRequestBudgets']>>;

/** Exact set comparison against a single bounded read of the publication's
 * reservations. This proves neither a terminal Run nor a zero-dispatch case. */
export function verifyAmplificationPublicationMeters(input: unknown, trust: UsageTrust, scope: { runId: string; publicationId: string },
  budget: PublicationBudget | null) {
  const unproved = { status: 'publication-meter-unproved' } as const;
  if (!budget || budget.next !== null || !budget.reservations.length || budget.reservations.length > maxPublicationMeters ||
      !Array.isArray(input) || input.length !== budget.reservations.length) return unproved;
  const receipts = new Map<string, AmplificationMeterPayload>();
  for (const envelope of input) {
    const receipt = verifyAmplificationMeterReceipt(envelope, trust);
    if (!receipt || receipt.runId !== scope.runId || receipt.publicationId !== scope.publicationId || receipts.has(receipt.reservationId)) {
      return unproved;
    }
    receipts.set(receipt.reservationId, receipt);
  }
  const dispatches = [];
  let totalCostMicros = 0;
  for (const row of budget.reservations) {
    const receipt = receipts.get(row.reservationId);
    if (!receipt || row.publicationId !== scope.publicationId) return unproved;
    receipts.delete(row.reservationId);
    const evidence = matchAmplificationMeterReceipt(receipt, row);
    if (!evidence) return unproved;
    totalCostMicros += receipt.costMicros;
    if (!count(totalCostMicros)) return unproved;
    dispatches.push(evidence.dispatch);
  }
  return { status: 'publication-meter-evidence', ...scope, costCurrency: 'USD', dispatchCount: dispatches.length,
    totalCostMicros, dispatches } as const;
}

export function createSignedUsageAuthority(source: unknown, trust: UsageTrust) {
  const receipt = verifyAmplificationFinalUsage(source, trust);
  if (!receipt) return null;
  const authority: AmplificationUsageAuthority = Object.freeze({
    routeRevision: receipt.routeRevision,
    async readFinalUsage(binding: Parameters<AmplificationUsageAuthority['readFinalUsage']>[0], signal?: AbortSignal) {
      if (signal?.aborted || binding.runId !== receipt.runId || binding.reservationId !== receipt.reservationId ||
          binding.publicationId !== receipt.publicationId || binding.imageDigest !== receipt.imageDigest ||
          binding.routeRevision !== receipt.routeRevision) return null;
      return { ...receipt, workspaceRoot: binding.workspaceRoot };
    },
  });
  return Object.freeze({ runId: receipt.runId, reservationId: receipt.reservationId, authority });
}
