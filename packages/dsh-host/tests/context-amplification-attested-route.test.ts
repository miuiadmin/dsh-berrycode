import { describe, expect, it } from 'vitest';
import { createAttestedAmplificationRoute, type AttestedAmplificationRoute } from '../src/context-amplification-attested-route.js';
import { checkAmplificationRoute } from '../src/context-amplification-route-probe.js';
import { runLocalAmplification, type AmplificationRunOptions } from '../src/context-amplification-runner.js';

const options: AmplificationRunOptions = { responseFormat: 'claim-union/v1', maxShardChars: 32, maxGroupSize: 2,
  maxSummaryChars: 120, maxCitations: 8, maxEvidenceChars: 128, maxChecks: 5, maxCalls: 5, maxTotalTokens: 1500,
  extractOutput: 40, reduceOutput: 40 };
type Ports = Parameters<typeof createAttestedAmplificationRoute>[0];
const proof: AttestedAmplificationRoute = { attestationId: 'approved-fixture-1', provider: 'test-provider', model: 'fixture',
  transportRevision: 'gateway/1', serializerRevision: 'envelope/1', counterRevision: 'tokenizer/1', countContract: 'final-input-upper-bound/v1',
  expiresAtMs: 5_000, limits: { input: 900, total: 1000, output: 60, inputGuard: 3, extraReasoning: 2 } };
function fixture() {
  let active: AttestedAmplificationRoute | null = proof, time = 1_000;
  let failCount: 'estimate' | 'wrong-request' | 'expired' | 'oversized' | null = null, wrongReceipt = false;
  const measured: Parameters<Ports['count']>[0][] = [], sent: { image: Parameters<Ports['send']>[0]; reservationId: string }[] = [];
  const ports: Ports = {
    readAttestation: () => active, nowMs: () => time,
    serialize: draft => ({ maxOutput: draft.maxOutput, body: JSON.stringify({ envelope: 'fixture-system-framing', draft: draft.body }) }),
    async count(image) {
      measured.push(image);
      if (failCount === 'expired') time = proof.expiresAtMs;
      return { kind: failCount === 'estimate' ? 'estimate' : 'proved-upper-bound', routeRevision: image.routeRevision,
        requestDigest: failCount === 'wrong-request' ? 'wrong' : image.requestDigest,
        tokens: failCount === 'oversized' ? 980 : Buffer.byteLength(image.body, 'utf8') };
    },
    async send(image, reservationId) {
      sent.push({ image, reservationId });
      const draft = JSON.parse(JSON.parse(image.body).draft);
      return { routeRevision: image.routeRevision, requestDigest: image.requestDigest, reservationId: wrongReceipt ? 'other-reservation' : reservationId,
        stop: 'complete', usage: { input: 8, output: 2, extraReasoning: 0 },
        value: { claims: [{ statement: 'fixed', citations: [draft.span] }] } };
    },
  };
  return { ports, measured, sent, setActive: (a: typeof active) => { active = a; }, setTime: (ms: number) => { time = ms; },
    setCountFault: (v: typeof failCount) => { failCount = v; }, spoilReceipt: () => { wrongReceipt = true; } };
}
const sources = [{ id: 'sample', text: '固定 🧪' }];

function runner(route: NonNullable<ReturnType<typeof createAttestedAmplificationRoute>>, reserved: number[], allowed = true) {
  const { adapter, limits, options } = route.compute;
  return runLocalAmplification(sources, limits, options, { ...adapter, runLedger: { reserve(budget) {
    reserved.push(budget.reservedTokens);
    return allowed ? { reservationId: 'ledger-1', settle: used => used === 10 } : null;
  } } });
}

describe('attestation-bound amplification adapter', () => {
  it('does not create a route from missing, expired, or unsupported proof', () => {
    const f = fixture();
    f.setActive(null);
    expect(createAttestedAmplificationRoute(f.ports, options)).toBeNull();
    f.setActive(proof);
    f.setTime(proof.expiresAtMs);
    expect(createAttestedAmplificationRoute(f.ports, options)).toBeNull();
    f.setTime(1);
    f.setActive({ ...proof, limits: { ...proof.limits, input: null, total: null } });
    expect(createAttestedAmplificationRoute(f.ports, options)).toBeNull();
    expect(f.measured).toEqual([]);
    expect(f.sent).toEqual([]);
  });

  it('uses the same finalized body for dry preflight, counting, and ledger-backed dispatch', async () => {
    const f = fixture(), route = createAttestedAmplificationRoute(f.ports, options)!;
    expect(route.probe.meter).not.toHaveProperty('send');
    expect(await checkAmplificationRoute(route.probe, 1500)).toMatchObject({ routeRevision: route.compute.limits.routeRevision });
    expect(f.measured).toHaveLength(1);
    expect(f.sent).toHaveLength(0);
    const reserved: number[] = [];
    expect(await runner(route, reserved)).toMatchObject({ status: 'complete', calls: 1, settledTokens: 10, heldTokens: 0 });
    expect(f.sent[0]).toMatchObject({ reservationId: 'ledger-1' });
    expect(f.sent[0]?.image).toBe(f.measured[1]);
    expect(Object.isFrozen(f.sent[0]?.image)).toBe(true);
    expect(reserved).toEqual([Buffer.byteLength(f.measured[1]!.body) + 45]);
    expect(f.measured[0]?.requestDigest).not.toBe(f.sent[0]?.image.requestDigest);
    expect(await route.compute.adapter.send(f.sent[0]!.image, undefined, 'ledger-1')).toBeNull();
    expect(f.sent).toHaveLength(1);
  });

  it('rejects a count estimate, foreign digest, proof expiry, window overflow, and ledger refusal before transport', async () => {
    for (const fault of ['estimate', 'wrong-request', 'expired', 'oversized'] as const) {
      const f = fixture(), route = createAttestedAmplificationRoute(f.ports, options)!;
      f.setCountFault(fault);
      const reserved: number[] = [];
      const result = await runner(route, reserved);
      expect(result.status).toBe('blocked');
      expect(result.calls).toBe(0);
      expect(reserved).toEqual([]);
      expect(f.sent).toEqual([]);
    }
    const f = fixture(), route = createAttestedAmplificationRoute(f.ports, options)!;
    expect(await runner(route, [], false)).toMatchObject({ status: 'blocked', reason: 'shared-run-token-budget' });
    f.setActive({ ...proof, serializerRevision: 'envelope/2' });
    expect(await checkAmplificationRoute(route.probe, 1500)).toBeNull();
    expect(await runner(route, [])).toMatchObject({ status: 'blocked', calls: 0 });
    expect(f.sent).toEqual([]);
  });

  it('treats a reply for another reservation as unproved and retains the hold', async () => {
    const f = fixture(), route = createAttestedAmplificationRoute(f.ports, options)!;
    f.spoilReceipt();
    const reserved: number[] = [];
    expect(await runner(route, reserved)).toMatchObject({ status: 'blocked', reason: 'unproved-dispatch-receipt', calls: 1, settledTokens: 0 });
    expect(f.sent).toHaveLength(1);
    expect(reserved).toHaveLength(1);
  });
});
