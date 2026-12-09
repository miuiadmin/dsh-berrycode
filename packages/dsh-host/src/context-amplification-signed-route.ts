import { createPublicKey, verify } from 'node:crypto';
import { hasProvedAmplificationLimits } from './context-amplification-budget.js';
import type { AttestedAmplificationHttpRoute } from './context-amplification-http-route.js';

export interface SignedAmplificationHttpRoute {
  readonly keyId: string;
  /** Unpadded base64url of the exact UTF-8 JSON payload. */
  readonly payload: string;
  readonly signature: string;
}
export interface AmplificationHttpRoutePayload {
  readonly profileId: string;
  readonly notBeforeMs: number;
  readonly route: AttestedAmplificationHttpRoute;
}

interface RouteTrust {
  readonly profileId: string;
  readonly keyId: string;
  readonly publicKeyPem: string;
  /** Operator-owned source. Return null if a proof is removed or revoked. */
  readSignedRoute(): SignedAmplificationHttpRoute | null;
  nowMs?(): number;
}
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value);
const ms = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const address = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 2048;
function decode(raw: unknown, maxBytes: number): Buffer | null {
  if (typeof raw !== 'string' || !raw.length || raw.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const bytes = Buffer.from(raw, 'base64url');
  return bytes.length <= maxBytes && bytes.toString('base64url') === raw ? bytes : null;
}

/** Signing input: ASCII `berry-amplification-http-route/v1\0<keyId>\0`
 * followed by the exact UTF-8 JSON payload bytes (no reserialization). */
export function amplificationHttpRouteSigningInput(keyId: string, payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`berry-amplification-http-route/v1\0${keyId}\0`, 'ascii'), payload]);
}

/** Creates a reader for the existing HTTP `proof.readAttestation` port. The
 * trust anchor is pinned by the host, never loaded from the signed envelope. */
export function createSignedAmplificationHttpRouteReader(trust: RouteTrust): () => AttestedAmplificationHttpRoute | null {
  const { profileId, keyId, publicKeyPem } = trust;
  const unavailable = () => null;
  if (!id(profileId) || !id(keyId) || typeof publicKeyPem !== 'string' || publicKeyPem.length > 4096 ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[\s\S]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(publicKeyPem)) return unavailable;
  const read = trust.readSignedRoute.bind(trust), now = trust.nowMs?.bind(trust) ?? Date.now;
  let key;
  try { key = createPublicKey(publicKeyPem); }
  catch { return unavailable; }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') return unavailable;
  const publicKey = key;
  // Live source and clock are checked on every read. Only a matching, already
  // verified envelope can use this one-entry cache; deletion never falls back.
  let cached: { payload: string; signature: string; notBeforeMs: number; route: AttestedAmplificationHttpRoute } | null | undefined;
  /** Verify signature and payload shape, returning the cacheable route entry. */
  function decodeVerifiedRoute(payload: string, signature: string):
    { payload: string; signature: string; notBeforeMs: number; route: AttestedAmplificationHttpRoute } | null {
    const bytes = decode(payload, 8192), sig = decode(signature, 64);
    if (!bytes || sig?.length !== 64 || !verify(null, amplificationHttpRouteSigningInput(keyId, bytes), publicKey, sig)) return null;
    const json = bytes.toString('utf8');
    if (!Buffer.from(json, 'utf8').equals(bytes)) return null;
    const parsed = JSON.parse(json) as Partial<AmplificationHttpRoutePayload> | null;
    const route = parsed?.route, notBefore = parsed?.notBeforeMs;
    if (parsed?.profileId !== profileId || !ms(notBefore) || !route?.limits || !route.httpEndpoints ||
        !ms(route.expiresAtMs) || notBefore >= route.expiresAtMs || route.countContract !== 'final-input-upper-bound/v1' ||
        ![route.attestationId, route.provider, route.model, route.transportRevision, route.serializerRevision, route.counterRevision].every(id) ||
        !address(route.httpEndpoints.countUrl) || !address(route.httpEndpoints.dispatchUrl)) return null;
    const { input, total, output, inputGuard, extraReasoning } = route.limits;
    if (!hasProvedAmplificationLimits({ routeRevision: route.attestationId, input, total, output, inputGuard, extraReasoning })) return null;
    return { payload, signature, notBeforeMs: notBefore, route: Object.freeze({
      attestationId: route.attestationId, provider: route.provider, model: route.model, transportRevision: route.transportRevision,
      serializerRevision: route.serializerRevision, counterRevision: route.counterRevision,
      countContract: route.countContract, expiresAtMs: route.expiresAtMs,
      limits: Object.freeze({ input, total, output, inputGuard, extraReasoning }),
      httpEndpoints: Object.freeze({ countUrl: route.httpEndpoints.countUrl, dispatchUrl: route.httpEndpoints.dispatchUrl }),
    }) };
  }
  return () => {
    try {
      const envelope = read(), at = now();
      if (!ms(at) || !envelope || envelope.keyId !== keyId) return null;
      const { payload, signature } = envelope;
      if (!cached || cached.payload !== payload || cached.signature !== signature) {
        cached = undefined;
        cached = decodeVerifiedRoute(payload, signature);
        if (!cached) return null;
      }
      return at >= cached.notBeforeMs && at < cached.route.expiresAtMs ? cached.route : null;
    } catch { return null; }
  };
}
