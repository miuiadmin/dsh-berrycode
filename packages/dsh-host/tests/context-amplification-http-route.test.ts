import { boundsReceipt, configure, json, withGateway } from './context-amplification-loopback.fixture.js';
import { expect, it } from 'vitest';
import { createHttpAmplificationRoute } from '../src/context-amplification-http-route.js';
import { checkAmplificationRoute } from '../src/context-amplification-route-probe.js';
import { runLocalAmplification, type AmplificationRunOptions } from '../src/context-amplification-runner.js';

const options: AmplificationRunOptions = { responseFormat: 'claim-union/v1', maxShardChars: 32, maxGroupSize: 2,
  maxSummaryChars: 128, maxCitations: 8, maxEvidenceChars: 128, maxChecks: 5, maxCalls: 5, maxTotalTokens: 1500,
  extractOutput: 40, reduceOutput: 40 };
const attestation = {
  attestationId: 'loopback-fixture', provider: 'fixture', model: 'neutral', transportRevision: 'wire/1', serializerRevision: 'envelope/1',
  counterRevision: 'tokenizer/1', countContract: 'final-input-upper-bound/v1' as const, expiresAtMs: 1000,
  limits: { input: 900, total: 1000, output: 60, inputGuard: 0, extraReasoning: 0 },
};
const proofFor = (origin: string, dispatchPath = '/dispatch'): Parameters<typeof createHttpAmplificationRoute>[1] => ({
  nowMs: () => 1, readAttestation: () => ({ ...attestation, httpEndpoints: { countUrl: `${origin}/count`, dispatchUrl: `${origin}${dispatchPath}` } }),
  serialize(draft) { return { body: JSON.stringify({ system: 'fixture framing', request: JSON.parse(draft.body) }), maxOutput: draft.maxOutput }; },
});

function run(route: NonNullable<ReturnType<typeof createHttpAmplificationRoute>>, signal?: AbortSignal) {
  const { limits, options, adapter } = route.compute;
  return runLocalAmplification([{ id: 'example', text: '来自固定 Git 快照 🧪' }], limits, options,
    { ...adapter, runLedger: { reserve: () => ({ reservationId: 'ledger-fixture', settle: used => used === 10 }) } }, signal);
}

it('sends the exact final UTF-8 body to the counted route and never dispatches during preflight', async () => {
  await withGateway(async (origin, received) => {
    const route = createHttpAmplificationRoute(configure(origin), proofFor(origin), options)!;
    expect(await checkAmplificationRoute(route.probe, 1500)).not.toBeNull();
    expect(received.map(req => req.path)).toEqual(['/count']);
    expect(await run(route)).toMatchObject({ status: 'complete', calls: 1, settledTokens: 10 });
    expect(received.map(req => req.path)).toEqual(['/count', '/count', '/dispatch']);
    const [, counter, sender] = received;
    expect(counter?.body.equals(sender!.body)).toBe(true);
    expect(JSON.parse(sender!.body.toString())).toMatchObject({ system: 'fixture framing', request: { text: '来自固定 Git 快照 🧪' } });
    for (const field of ['x-berry-route-revision', 'x-berry-request-digest', 'x-berry-max-output']) {
      expect(counter?.headers[field]).toEqual(sender?.headers[field]);
    }
    expect(counter?.headers['x-berry-reservation-id']).toBeUndefined();
    expect(sender?.headers['x-berry-reservation-id']).toBe('ledger-fixture');
  }, (image, res) => {
    if (image.path === '/count') return json(res, boundsReceipt(image));
    const { span } = JSON.parse(image.body.toString()).request;
    json(res, { ...boundsReceipt(image), reservationId: image.headers['x-berry-reservation-id'], stop: 'complete',
      usage: { input: 8, output: 2, extraReasoning: 0 }, value: { claims: [{ statement: 'fixture', citations: [span] }] } });
  });
});

it('refuses redirection and over-budget bodies without reaching the dispatch endpoint', async () => {
  let mode: 'redirect' | 'oversized' = 'redirect';
  await withGateway(async (origin, received) => {
    const config = { ...configure(origin), maxResponseBytes: 300 };
    const route = createHttpAmplificationRoute(config, proofFor(origin), options)!;
    expect(await checkAmplificationRoute(route.probe, 1500)).toBeNull();
    expect(received.map(req => req.path)).toEqual(['/count']);
    mode = 'oversized';
    expect(await checkAmplificationRoute(route.probe, 1500)).toBeNull();
    const noBody = createHttpAmplificationRoute({ ...config, maxRequestBytes: 1 }, proofFor(origin), options)!;
    expect(await checkAmplificationRoute(noBody.probe, 1500)).toBeNull();
    expect(received.map(req => req.path)).toEqual(['/count', '/count']);
    expect(createHttpAmplificationRoute({ ...config, countUrl: `${origin}/count?rewrite=1` }, proofFor(origin), options)).toBeNull();
    const { allowInsecureLoopback: _fixtureOnly, ...tlsOnly } = config;
    expect(createHttpAmplificationRoute(tlsOnly, proofFor(origin), options)).toBeNull();
    expect(createHttpAmplificationRoute({ ...config, dispatchUrl: 'http://example.invalid/dispatch' }, proofFor(origin), options)).toBeNull();
    const replacement = { ...config, dispatchUrl: `${origin}/replacement` };
    expect(createHttpAmplificationRoute(replacement, proofFor(origin), options)).toBeNull();
    const changed = createHttpAmplificationRoute(replacement, proofFor(origin, '/replacement'), options)!;
    expect(changed.compute.limits.routeRevision).not.toBe(route.compute.limits.routeRevision);
  }, (_image, res) => {
    if (mode === 'redirect') { res.writeHead(307, { location: '/dispatch' }); res.end(); }
    else { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"pad":"'); res.end(`${'x'.repeat(600)}"}`); }
  });
});

it('stops on abort and never retries a dispatch with an unproved HTTP outcome', async () => {
  let wait = true, announce: () => void = () => {};
  const counting = new Promise<void>(resolve => { announce = resolve; });
  await withGateway(async (origin, received) => {
    const route = createHttpAmplificationRoute(configure(origin), proofFor(origin), options)!;
    const ctl = new AbortController();
    const pending = run(route, ctl.signal);
    await counting;
    ctl.abort();
    expect(await pending).toMatchObject({ status: 'cancelled', calls: 0 });
    expect(received.map(req => req.path)).toEqual(['/count']);
    wait = false;
    expect(await run(route)).toMatchObject({ status: 'blocked', reason: 'dispatch-outcome-unknown', calls: 1, settledTokens: 0 });
    expect(received.map(req => req.path)).toEqual(['/count', '/count', '/dispatch']);
  }, (image, res) => {
    if (wait) { announce(); return; }
    if (image.path === '/count') { json(res, boundsReceipt(image)); return; }
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"details":"not an authenticated terminal receipt"}');
  });
});

it('applies the deadline even after response headers or partial bytes arrive', async () => {
  await withGateway(async (origin, received) => {
    const route = createHttpAmplificationRoute({ ...configure(origin), timeoutMs: 100 }, proofFor(origin), options)!;
    expect(await checkAmplificationRoute(route.probe, 1500)).toBeNull();
    expect(received.map(req => req.path)).toEqual(['/count']);
  }, (_image, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"unclosed":');
  });
});

it('does not reuse a proof across gateways or allow a revoked endpoint binding to dispatch', async () => {
  let activeOrigin: string | undefined;
  await withGateway(async (approved, approvedRequests) => {
    await withGateway(async (other, otherRequests) => {
      const original = proofFor(approved);
      expect(createHttpAmplificationRoute(configure(other), original, options)).toBeNull();
      expect(otherRequests).toEqual([]);
      expect(createHttpAmplificationRoute({ ...configure(approved), countUrl: `${approved}/different-counter` }, original, options)).toBeNull();
      activeOrigin = approved;
      const current = { ...original, readAttestation: () => proofFor(activeOrigin ?? other).readAttestation() };
      const route = createHttpAmplificationRoute(configure(approved), current, options)!;
      expect(await run(route)).toMatchObject({ status: 'blocked', calls: 0 });
      expect(approvedRequests.map(req => req.path)).toEqual(['/count']);
      expect(otherRequests).toEqual([]);
      expect(await checkAmplificationRoute(route.probe, 1500)).toBeNull();
      expect(approvedRequests).toHaveLength(1);
    }, (_image, response) => json(response, { unexpected: true }));
  }, (image, response) => {
    activeOrigin = undefined;
    json(response, boundsReceipt(image));
  });
});
