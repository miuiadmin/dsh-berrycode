import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { probeStagedBerryHttpIngress } from '../src/context-amplification-http-ingress.js';
import { initializeLocalAmplificationPublicationJournal } from '../src/context-amplification-publication.js';
import { createSignedStagedBerryHttpProfile } from '../src/context-amplification-signed-profile.js';
import { amplificationHttpRouteSigningInput } from '../src/context-amplification-signed-route.js';
import { boundsReceipt, configure, json, withGateway } from './context-amplification-loopback.fixture.js';

it('loads only operator-managed signed files and stops preflight when the file is replaced or withdrawn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-signed-profile-'));
  try {
    const workspaceRoot = join(root, 'repo'), profileDir = join(root, 'profile');
    mkdirSync(workspaceRoot); mkdirSync(profileDir);
    const routeProofFile = join(profileDir, 'route.json'), candidate = join(profileDir, 'candidate.json');
    const journal = join(profileDir, 'journal.sqlite');
    const caller = { workspaceRoot, sessionId: 'operator' };
    const profileId = 'isolated-fixture', keyId = 'test-issuer';
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const put = (text: string) => { writeFileSync(candidate, text); renameSync(candidate, routeProofFile); };
    await withGateway(async (origin, requests) => {
      const { countUrl, dispatchUrl, ...transport } = configure(origin);
      const now = Date.now();
      const issue = (id = profileId) => {
        const bytes = Buffer.from(JSON.stringify({ profileId: id, notBeforeMs: now - 1000, route: {
          attestationId: 'fixture-proof', provider: 'loopback', model: 'fixture', transportRevision: 'wire/1', serializerRevision: 'frame/1',
          counterRevision: 'counter/1', countContract: 'final-input-upper-bound/v1', expiresAtMs: now + 60_000,
          limits: { input: 900, total: 1000, output: 60, inputGuard: 0, extraReasoning: 0 }, httpEndpoints: { countUrl, dispatchUrl },
        } }));
        return JSON.stringify({ keyId, payload: bytes.toString('base64url'),
          signature: sign(null, amplificationHttpRouteSigningInput(keyId, bytes), privateKey).toString('base64url') });
      };
      const config: Parameters<typeof createSignedStagedBerryHttpProfile>[0] = { workspaceRoot, journal, maxRunTokens: 1500, profileId, keyId,
        publicKeyPem, routeProofFile, transport, serialize: draft => draft,
        policy: { responseFormat: 'claim-union/v1', maxShardChars: 32, maxGroupSize: 2, maxSummaryChars: 128, maxCitations: 8,
          maxEvidenceChars: 128, maxChecks: 5, maxCalls: 5, maxTotalTokens: 1500, extractOutput: 40, reduceOutput: 40 },
        async authorize() { throw new Error('probe must not authorize material'); },
      };
      expect(createSignedStagedBerryHttpProfile({ ...config, routeProofFile: join(workspaceRoot, 'inadmissible.json') })).toBeNull();
      const profile = createSignedStagedBerryHttpProfile(config)!;
      expect(existsSync(journal)).toBe(false);
      expect(existsSync(routeProofFile)).toBe(false);
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'journal-unavailable' });
      initializeLocalAmplificationPublicationJournal(journal);
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'route-unavailable' });
      expect(await probeStagedBerryHttpIngress(profile, { ...caller, workspaceRoot: profileDir })).toEqual({ status: 'workspace-unavailable' });
      put(issue('another-profile'));
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'route-unavailable' });
      put(issue());
      expect(await probeStagedBerryHttpIngress(profile, caller)).toMatchObject({ status: 'ready' });
      put('x'.repeat(16 * 1024 + 1));
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'route-unavailable' });
      put('{"truncated":');
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'route-unavailable' });
      const displaced = join(profileDir, 'withdrawn.json');
      renameSync(routeProofFile, displaced);
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'route-unavailable' });
      writeFileSync(displaced, issue());
      symlinkSync(displaced, routeProofFile);
      expect(await probeStagedBerryHttpIngress(profile, caller)).toEqual({ status: 'route-unavailable' });
      expect(requests.map(req => req.path)).toEqual(['/count']);
    }, (image, response) => json(response, boundsReceipt(image)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
