import { amplificationRequestDigest } from './context-amplification-http-digests.js';
import { createHash } from 'node:crypto';
import {
  hasProvedAmplificationLimits,
  type AmplificationAdapter,
  type AmplificationDispatchBinding,
  type AmplificationLimits,
  type FinalAmplificationRequest,
} from './context-amplification-budget.js';
import { fingerprintAmplificationRoute, type AmplificationRouteProbe } from './context-amplification-route-probe.js';
import type { AmplificationRunOptions, LocalAmplificationReceipt } from './context-amplification-runner.js';

/** Returned by a trusted host route registry after external verification. This
 * module validates the contract and its use; it does not attest a provider. */
export interface AttestedAmplificationRoute {
  readonly attestationId: string;
  readonly provider: string;
  readonly model: string;
  readonly transportRevision: string;
  readonly serializerRevision: string;
  readonly counterRevision: string;
  readonly countContract: 'final-input-upper-bound/v1';
  readonly expiresAtMs: number;
  readonly limits: Omit<AmplificationLimits, 'routeRevision'>;
}

type Sealed = Readonly<FinalAmplificationRequest & { readonly requestDigest: string }>;
interface RouteProofPorts {
  readAttestation(): AttestedAmplificationRoute | null;
  /** Serialize once into the exact envelope sent by the nominated transport. */
  serialize(draft: Readonly<FinalAmplificationRequest>): Pick<FinalAmplificationRequest, 'body' | 'maxOutput'> | null;
  /** A real upper bound, tied to the same final envelope, not a usage estimate. */
  count(image: Sealed, signal?: AbortSignal): Promise<unknown>;
  /** Dispatch only this exact envelope. No automatic retry or fallback route. */
  send(image: Sealed, reservationId: string, signal?: AbortSignal, binding?: AmplificationDispatchBinding): Promise<unknown>;
  nowMs?(): number;
}

type RouteReceipt = Pick<LocalAmplificationReceipt, 'stop' | 'usage' | 'value'> & {
  readonly requestDigest: string;
  readonly routeRevision: string;
  readonly reservationId: string;
};
const hash = (data: unknown): string => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const acceptedStop = (stop: unknown): stop is 'complete' | 'truncated' | 'input-rejected' | 'shard-failed' | 'failed' =>
  stop === 'complete' || stop === 'truncated' || stop === 'input-rejected' || stop === 'shard-failed' || stop === 'failed';

function pinRoute(attestation: AttestedAmplificationRoute | null, at: number): AmplificationLimits | null {
  if (!attestation?.limits || !Number.isSafeInteger(at) || at < 0) return null;
  const { attestationId, provider, model, transportRevision, serializerRevision, counterRevision, countContract, expiresAtMs } = attestation;
  if (![attestationId, provider, model, transportRevision, serializerRevision, counterRevision].every(key) ||
      countContract !== 'final-input-upper-bound/v1' || !positive(expiresAtMs) || at >= expiresAtMs) return null;
  const { input, total, output, inputGuard, extraReasoning } = attestation.limits;
  const routeRevision = hash(['attested-amplification/v1', attestationId, provider, model, transportRevision,
    serializerRevision, counterRevision, countContract, expiresAtMs, input, total, output, inputGuard, extraReasoning]);
  const limits = Object.freeze({ routeRevision, input, total, output, inputGuard, extraReasoning });
  return hasProvedAmplificationLimits(limits) ? limits : null;
}

/** Closed adapter over host-owned transport and counter capabilities. It can
 * serve both resolveRouteProbe and compute, but has no network defaults. */
export function createAttestedAmplificationRoute(ports: RouteProofPorts, policy: AmplificationRunOptions) {
  const read = ports.readAttestation.bind(ports), now = ports.nowMs?.bind(ports) ?? Date.now;
  const serialize = ports.serialize.bind(ports), count = ports.count.bind(ports), transmit = ports.send.bind(ports);
  function current() { try { return pinRoute(read(), now()); } catch { return null; } }
  const limits = current(), options = Object.freeze({ ...policy });
  if (!limits || !fingerprintAmplificationRoute(limits, options.extractOutput, options.reduceOutput, options.responseFormat)) return null;
  const revision = limits.routeRevision;
  const currentRouteRevision = () => current()?.routeRevision === revision ? revision : null;
  const admittedImages = new WeakMap<Readonly<FinalAmplificationRequest>, { image: Sealed; inputUpper: number }>();
  const adapter: AmplificationAdapter<LocalAmplificationReceipt | null> = {
    currentRouteRevision,
    finalizeRequest(draft) {
      if (currentRouteRevision() !== draft.routeRevision || !positive(draft.maxOutput) || draft.maxOutput > limits.output) return null;
      const final = serialize(draft);
      return final && typeof final.body === 'string' && final.body.length && final.maxOutput === draft.maxOutput && currentRouteRevision() === revision
        ? { routeRevision: revision, body: final.body, maxOutput: final.maxOutput } : null;
    },
    async countInput(image, signal) {
      admittedImages.delete(image);
      if (signal?.aborted || currentRouteRevision() !== revision || image.routeRevision !== revision ||
          !Object.isFrozen(image) || !positive(image.maxOutput) || image.maxOutput > limits.output || typeof image.body !== 'string' || !image.body) {
        throw new Error('amplification-count-unproved');
      }
      const sealed = Object.freeze({ routeRevision: revision, body: image.body, maxOutput: image.maxOutput,
        requestDigest: amplificationRequestDigest(image) });
      const receipt = await count(sealed, signal) as { kind?: unknown; routeRevision?: unknown; requestDigest?: unknown; tokens?: unknown } | null;
      if (signal?.aborted || currentRouteRevision() !== revision || receipt?.kind !== 'proved-upper-bound' ||
          receipt.routeRevision !== revision || receipt.requestDigest !== sealed.requestDigest || !positive(receipt.tokens)) {
        throw new Error('amplification-count-unproved');
      }
      admittedImages.set(image, { image: sealed, inputUpper: receipt.tokens });
      return receipt.tokens;
    },
    async send(image, signal, reservationId, binding) {
      const measured = admittedImages.get(image);
      admittedImages.delete(image);
      if (!measured || !key(reservationId) || signal?.aborted || currentRouteRevision() !== revision) return null;
      const guarded = measured.inputUpper + limits.inputGuard, total = guarded + image.maxOutput + limits.extraReasoning;
      if (!Number.isSafeInteger(total) || (limits.input !== null && guarded > limits.input) || (limits.total !== null && total > limits.total)) return null;
      const reply = await transmit(measured.image, reservationId, signal, binding) as Partial<RouteReceipt> | null;
      if (signal?.aborted || currentRouteRevision() !== revision || reply?.routeRevision !== revision ||
          reply.requestDigest !== measured.image.requestDigest || reply.reservationId !== reservationId || !acceptedStop(reply.stop)) return null;
      return { image, stop: reply.stop, ...(reply.usage === undefined ? {} : { usage: reply.usage }), value: reply.value };
    },
  };
  // Deliberately don't put send on the preflight capability.
  const { finalizeRequest, countInput } = adapter;
  const probe: AmplificationRouteProbe = Object.freeze({ limits, extractOutput: options.extractOutput, reduceOutput: options.reduceOutput,
    ...(options.responseFormat ? { responseFormat: options.responseFormat } : {}),
    meter: Object.freeze({ currentRouteRevision, countInput, ...(finalizeRequest ? { finalizeRequest } : {}) }),
  });
  return Object.freeze({ probe, compute: Object.freeze({ limits, options, adapter: Object.freeze(adapter) }) });
}
