import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { amplificationHttpRouteSigningInput, createSignedAmplificationHttpRouteReader,
  type AmplificationHttpRoutePayload, type SignedAmplificationHttpRoute } from '../src/context-amplification-signed-route.js';

const payload: AmplificationHttpRoutePayload = {
  profileId: 'isolated-fixture', notBeforeMs: 100,
  route: { attestationId: 'proof-1', provider: 'fixture', model: 'model-a', transportRevision: 'wire/1',
    serializerRevision: 'frame/1', counterRevision: 'counter/1', expiresAtMs: 200, countContract: 'final-input-upper-bound/v1',
    limits: { input: 900, total: 1000, output: 50, inputGuard: 0, extraReasoning: 0 },
    httpEndpoints: { countUrl: 'https://fixture.invalid/count', dispatchUrl: 'https://fixture.invalid/send' } },
};

it('pins the issuer, exact payload bytes, key ID, profile and validity window', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const signingInput = Buffer.concat([Buffer.from('berry-amplification-http-route/v1\0issuer-1\0', 'ascii'), bytes]);
  expect(amplificationHttpRouteSigningInput('issuer-1', bytes)).toEqual(signingInput);
  const issued = { keyId: 'issuer-1', payload: bytes.toString('base64url'), signature: sign(null, signingInput, privateKey).toString('base64url') };
  let active: SignedAmplificationHttpRoute | null = issued, now = 99;
  const config = { profileId: payload.profileId, keyId: issued.keyId, publicKeyPem, readSignedRoute: () => active, nowMs: () => now };
  const read = createSignedAmplificationHttpRouteReader(config);
  expect(read()).toBeNull();
  now = 100;
  expect(read()).toEqual(payload.route);
  expect(Object.isFrozen(read()?.limits)).toBe(true);
  expect(Object.isFrozen(read()?.httpEndpoints)).toBe(true);
  expect(createSignedAmplificationHttpRouteReader({ ...config, profileId: 'other' })()).toBeNull();
  const { publicKey: otherKey } = generateKeyPairSync('ed25519');
  expect(createSignedAmplificationHttpRouteReader({ ...config, publicKeyPem: otherKey.export({ format: 'pem', type: 'spki' }).toString() })()).toBeNull();
  active = { ...issued, keyId: 'other' };
  expect(read()).toBeNull();
  expect(createSignedAmplificationHttpRouteReader({ ...config, keyId: 'other' })()).toBeNull();
  active = { ...issued, payload: Buffer.from(JSON.stringify({ ...payload, route: { ...payload.route, model: 'replacement' } })).toString('base64url') };
  expect(read()).toBeNull();
  active = { ...issued, signature: `${issued.signature}=` };
  expect(read()).toBeNull();
  active = issued;
  now = 199;
  expect(read()).toEqual(payload.route);
  now = 200;
  expect(read()).toBeNull();
  now = 101;
  active = null;
  expect(read()).toBeNull();
});

it('rejects signed data without a valid hard-window contract', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  for (const patch of [{ limits: { ...payload.route.limits, input: null, total: null } }, { httpEndpoints: {} }, { countContract: 'estimate' }]) {
    const bytes = Buffer.from(JSON.stringify({ ...payload, route: { ...payload.route, ...patch } }));
    const keyId = 'issuer-1';
    const read = createSignedAmplificationHttpRouteReader({ profileId: payload.profileId, keyId, nowMs: () => 110,
      publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      readSignedRoute: () => ({ keyId, payload: bytes.toString('base64url'),
        signature: sign(null, amplificationHttpRouteSigningInput(keyId, bytes), privateKey).toString('base64url') }),
    });
    expect(read()).toBeNull();
  }
});
