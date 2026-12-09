import { amplificationLedgerImageDigest } from './context-amplification-http-digests.js';
import { createHash } from 'node:crypto';
import { createAttestedAmplificationRoute, type AttestedAmplificationRoute } from './context-amplification-attested-route.js';
import type { AmplificationRunOptions } from './context-amplification-runner.js';

type AttestedPorts = Parameters<typeof createAttestedAmplificationRoute>[0];
type Image = Parameters<AttestedPorts['count']>[0];
type DispatchBinding = NonNullable<Parameters<AttestedPorts['send']>[3]>;
const accountingId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface AttestedAmplificationHttpRoute extends AttestedAmplificationRoute {
  /** Approved by the trusted route registry, independently of deployment config. */
  readonly httpEndpoints: Readonly<{ countUrl: string; dispatchUrl: string }>;
}
type HttpProofPorts = Omit<AttestedPorts, 'count' | 'send' | 'readAttestation'> & {
  readAttestation(): AttestedAmplificationHttpRoute | null;
};

interface AmplificationHttpTransport {
  readonly countUrl: string;
  readonly dispatchUrl: string;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  /** Only for an isolated local fixture, never name-based or external HTTP. */
  readonly allowInsecureLoopback?: true;
  /** Operator-owned metadata. Never read credentials from a tool request. */
  readonly authorization?: () => string | null;
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const maxBodyBytes = 32 * 1024 * 1024;

function endpoint(raw: unknown, loopback: boolean): URL | null {
  if (typeof raw !== 'string' || !raw.trim() || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hash || url.search) return null;
    if (url.protocol === 'https:') return url;
    return loopback && url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]') ? url : null;
  } catch { return null; }
}

/** Bridge to an operator-owned gateway that implements the count/receipt
 * contract. No default URL, provider, bearer token, redirect or retry. */
export function createHttpAmplificationRoute(transport: AmplificationHttpTransport,
  ports: HttpProofPorts, policy: AmplificationRunOptions) {
  const { maxRequestBytes, maxResponseBytes, timeoutMs } = transport;
  const loopback = transport.allowInsecureLoopback === true;
  const countEndpoint = endpoint(transport.countUrl, loopback);
  const dispatchEndpoint = endpoint(transport.dispatchUrl, loopback);
  if (!countEndpoint || !dispatchEndpoint || countEndpoint.origin !== dispatchEndpoint.origin || countEndpoint.href === dispatchEndpoint.href ||
      !positive(maxRequestBytes) || !positive(maxResponseBytes) || maxRequestBytes > maxBodyBytes || maxResponseBytes > maxBodyBytes ||
      !positive(timeoutMs) || timeoutMs > 15 * 60 * 1000) return null;
  // Bind the otherwise opaque route proof to this concrete transport. A new
  // endpoint or transport constraint is a new pin, never a silent fallback.
  const read = ports.readAttestation.bind(ports), authorization = transport.authorization?.bind(transport);
  const countUrl = countEndpoint.href, dispatchUrl = dispatchEndpoint.href;
  const transportRevision = (declared: string) => createHash('sha256').update(JSON.stringify([
    'amplification-http/v1', declared, countUrl, dispatchUrl, maxRequestBytes, maxResponseBytes, timeoutMs,
  ])).digest('hex');

  /** The counted body is exact UTF-8 and within the request cap. */
  function proveRequestBody(image: Image): void {
    if (Buffer.byteLength(image.body, 'utf8') > maxRequestBytes || Buffer.from(image.body, 'utf8').toString('utf8') !== image.body) {
      throw new Error('amplification-http-request-unproved');
    }
  }

  /** Out-of-band accounting metadata must match the exact counted image. */
  function proveAccounting(image: Image, reservationId: string | undefined, binding: DispatchBinding | undefined): void {
    if (binding && (!reservationId || typeof binding.runId !== 'string' || typeof binding.publicationId !== 'string' ||
        !accountingId.test(binding.runId) || !accountingId.test(binding.publicationId) ||
        binding.imageDigest !== amplificationLedgerImageDigest(image))) {
      throw new Error('amplification-http-accounting-unproved');
    }
  }

  /** Authorization, when configured, must be a clean single-line header value. */
  function proveAuthorization(): string | null | undefined {
    const auth = authorization?.();
    if (authorization && (typeof auth !== 'string' || !auth.trim() || /[\r\n\0]/.test(auth))) throw new Error('amplification-http-auth-unavailable');
    return auth;
  }

  /** Read a bounded, strict-UTF-8 JSON object reply. */
  async function readJsonReply(reply: Response, aborted: () => boolean): Promise<unknown> {
    if (reply.status !== 200 || !reply.body || !/^application\/json(?:\s*;|$)/i.test(reply.headers.get('content-type') ?? '')) {
      throw new Error('amplification-http-receipt-unproved');
    }
    const reader = reply.body.getReader(), chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (!next.value.length || next.value.length > maxResponseBytes - total) throw new Error('amplification-http-receipt-budget');
        chunks.push(Buffer.from(next.value));
        total += next.value.length;
      }
    } finally { reader.releaseLock(); }
    if (aborted()) throw new Error('amplification-http-aborted');
    const bytes = Buffer.concat(chunks, total), text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('amplification-http-receipt-unproved');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('amplification-http-receipt-unproved');
    return parsed;
  }

  async function post(url: string, image: Image, signal?: AbortSignal, reservationId?: string, binding?: DispatchBinding): Promise<unknown> {
    const controller = new AbortController(), abort = () => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (signal?.aborted) throw new Error('amplification-http-request-unproved');
      proveRequestBody(image);
      proveAccounting(image, reservationId, binding);
      const auth = proveAuthorization();
      const headers: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8', accept: 'application/json',
        'x-berry-route-revision': image.routeRevision, 'x-berry-request-digest': image.requestDigest, 'x-berry-max-output': String(image.maxOutput),
        ...(reservationId === undefined ? {} : { 'x-berry-reservation-id': reservationId }),
        ...(binding ? { 'x-berry-run-id': binding.runId, 'x-berry-publication-id': binding.publicationId,
          'x-berry-ledger-image-digest': binding.imageDigest } : {}),
        ...(auth ? { authorization: auth } : {}),
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, timeoutMs);
      const reply = await fetch(url, { method: 'POST', headers, body: image.body, signal: controller.signal,
        redirect: 'error', credentials: 'omit' });
      return await readJsonReply(reply, () => controller.signal.aborted);
    } catch {
      // Not a definitive provider rejection. Never expose server errors,
      // URL, or authorization headers; the caller conservatively holds usage.
      throw new Error('amplification-http-outcome-unproved');
    } finally {
      abort();
      signal?.removeEventListener('abort', abort);
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return createAttestedAmplificationRoute({
    readAttestation() {
      const attestation = read();
      if (typeof attestation?.transportRevision !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(attestation.transportRevision)) return null;
      const approved = attestation.httpEndpoints;
      if (!approved || endpoint(approved.countUrl, loopback)?.href !== countUrl ||
          endpoint(approved.dispatchUrl, loopback)?.href !== dispatchUrl) return null;
      return { ...attestation, transportRevision: transportRevision(attestation.transportRevision) };
    },
    serialize: ports.serialize.bind(ports),
    ...(ports.nowMs ? { nowMs: ports.nowMs.bind(ports) } : {}),
    count: (image, signal) => post(countUrl, image, signal),
    send: (image, reservationId, signal, binding) => post(dispatchUrl, image, signal, reservationId, binding),
  }, policy);
}
