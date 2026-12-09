import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runAmplificationPreflightCli } from '../src/context-amplification-preflight-cli.js';
import { initializeLocalAmplificationPublicationJournal, openLocalAmplificationPublicationJournal } from '../src/context-amplification-publication.js';
import { amplificationHttpRouteSigningInput } from '../src/context-amplification-signed-route.js';
import { amplificationMeterSigningInput, amplificationUsageSigningInput, type AmplificationMeterPayload, type AmplificationUsagePayload } from '../src/context-amplification-signed-usage.js';

it('settles only a matching issuer-signed final receipt and never sends traffic or releases twice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-settle-cli-'));
  const fetch = vi.fn(() => { throw new Error('must not call network'); });
  vi.stubGlobal('fetch', fetch);
  try {
    const workspaceRoot = realpathSync(root), journal = join(root, 'ledger.sqlite');
    const config = join(root, 'operator.json'), receiptFile = join(root, 'receipt.json');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const wrongKey = generateKeyPairSync('ed25519').privateKey;
    const usageKeyId = 'accounting-key', profileId = 'staging-accounting';
    writeFileSync(config, JSON.stringify({ workspaceRoot, journal, profileId, usageKeyId,
      usagePublicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }));
    initializeLocalAmplificationPublicationJournal(journal);
    const db = openLocalAmplificationPublicationJournal(journal), identity = { runId: 'ultra', workspaceRoot };
    try {
      const routeRevision = 'b'.repeat(64), binding = { publicationId: 'p1', imageDigest: 'a'.repeat(64) };
      expect(db.pinNewRunMode(identity, 'ultracode', 100, { routeRevision, budgetDigest: 'c'.repeat(64) })).toBe('pinned');
      const reservationId = db.reserveRunTokens(identity, 40, binding, { routeRevision, input: 20, output: 15, extraReasoning: 5 })!;
      const payload: AmplificationUsagePayload = { ...binding, profileId, reservationId, runId: identity.runId, routeRevision,
        final: true, input: 7, output: 3, extraReasoning: 0 };
      const save = (data: object, key = privateKey, encoder = amplificationUsageSigningInput) => {
        const bytes = Buffer.from(JSON.stringify(data));
        writeFileSync(receiptFile, JSON.stringify({ keyId: usageKeyId, payload: bytes.toString('base64url'),
          signature: sign(null, encoder(usageKeyId, bytes), key).toString('base64url') }));
      };
      const args = ['--settle', config, identity.runId, receiptFile];
      const run = () => runAmplificationPreflightCli(args, {});
      const before = db.readRunBudget(identity);
      expect(await run()).toMatchObject({ exitCode: 1 });
      save(payload, wrongKey);
      expect(await run()).toMatchObject({ exitCode: 1 });
      save(payload, privateKey, amplificationHttpRouteSigningInput);
      expect(await run()).toMatchObject({ exitCode: 1 });
      for (const changes of [{ profileId: 'other' }, { final: false }, { runId: 'other' }, { routeRevision: 'd'.repeat(64) },
        { reservationId: 'wrong' }, { publicationId: 'other' }, { imageDigest: 'e'.repeat(64) }, { input: 21 }]) {
        save({ ...payload, ...changes });
        expect(await run()).toMatchObject({ exitCode: 1 });
      }
      expect(db.readRunBudget(identity)).toEqual(before);
      save(payload);
      const cli = new URL('../scripts/amplification-preflight.mjs', import.meta.url);
      const processResult = spawnSync(process.execPath, [decodeURIComponent(cli.pathname), ...args], { encoding: 'utf8' });
      expect(processResult.status).toBe(0);
      expect(JSON.parse(processResult.stdout)).toEqual({ status: 'settled' });
      expect(db.readRunBudget(identity)).toEqual({ cap: 100, charged: 10, settled: 10, held: 0, remaining: 90 });
      expect(await run()).toEqual({ exitCode: 0, text: '{"status":"settled"}' });
      save({ ...payload, output: 4 });
      expect(await run()).toEqual({ exitCode: 1, text: '{"status":"unproved"}' });
      expect(db.readRunBudget(identity)).toMatchObject({ charged: 10, held: 0 });
      expect(fetch).not.toHaveBeenCalled();
    } finally { db.close(); }
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});

it('exports dispatch evidence only for a metered signature matching an already settled local reservation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-meter-cli-'));
  const fetch = vi.fn(() => { throw new Error('must not call network'); });
  vi.stubGlobal('fetch', fetch);
  try {
    const workspaceRoot = realpathSync(root), journal = join(root, 'ledger.sqlite');
    const config = join(root, 'operator.json'), receiptFile = join(root, 'receipt.json');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const usageKeyId = 'fixture-meter', profileId = 'isolated';
    writeFileSync(config, JSON.stringify({ workspaceRoot, journal, profileId, usageKeyId,
      usagePublicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }));
    initializeLocalAmplificationPublicationJournal(journal);
    const db = openLocalAmplificationPublicationJournal(journal), identity = { runId: 'ultra-meter', workspaceRoot };
    try {
      const routeRevision = 'b'.repeat(64), requestDigest = 'd'.repeat(64), binding = { publicationId: 'proof', imageDigest: 'a'.repeat(64) };
      expect(db.pinNewRunMode(identity, 'ultracode', 100, { routeRevision, budgetDigest: 'c'.repeat(64) })).toBe('pinned');
      const caps = { routeRevision, input: 30, output: 15, extraReasoning: 5, requestBudget: { requestDigest, inputUpper: 28, inputGuard: 2 } };
      const reservationId = db.reserveRunTokens(identity, 50, binding, caps)!;
      const meter: AmplificationMeterPayload = { ...binding, profileId, reservationId, runId: identity.runId, routeRevision, requestDigest,
        final: true, dispatched: true, model: 'fixture/model', costCurrency: 'USD', costMicros: 0, input: 8, output: 2, extraReasoning: 0 };
      const envelope = (data: object, encoder = amplificationMeterSigningInput) => {
        const bytes = Buffer.from(JSON.stringify(data));
        return { keyId: usageKeyId, payload: bytes.toString('base64url'),
          signature: sign(null, encoder(usageKeyId, bytes), privateKey).toString('base64url') };
      };
      const save = (data: object, encoder = amplificationMeterSigningInput) => writeFileSync(receiptFile, JSON.stringify(envelope(data, encoder)));
      const args = ['--verify-meter', config, identity.runId, receiptFile];
      const run = () => runAmplificationPreflightCli(args, {});
      save(meter);
      expect(await run()).toEqual({ exitCode: 1, text: '{"status":"meter-evidence-unproved"}' });
      expect(db.readRunBudget(identity)).toMatchObject({ held: 50, settled: 0 });
      expect(db.settleRunTokens(identity, reservationId, binding, 10)).toBe(true);
      for (const patch of [{ costCurrency: 'EUR' }, { dispatched: false }, { publicationId: 'wrong' },
        { requestDigest: 'e'.repeat(64) }, { imageDigest: 'f'.repeat(64) }, { output: 3 }, { output: 0, extraReasoning: 6, input: 4 }]) {
        save({ ...meter, ...patch });
        expect(await run()).toMatchObject({ exitCode: 1 });
      }
      save(meter, amplificationUsageSigningInput);
      expect(await run()).toEqual({ exitCode: 1, text: '{"status":"receipt-unproved"}' });
      save(meter);
      const cli = new URL('../scripts/amplification-preflight.mjs', import.meta.url);
      const result = spawnSync(process.execPath, [decodeURIComponent(cli.pathname), ...args], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ status: 'meter-evidence', runId: identity.runId, publicationId: binding.publicationId, costCurrency: 'USD',
        dispatch: { audit: 'verified', requestDigest, routeRevision, reservationId, model: meter.model, inputUpper: 28, inputGuard: 2,
          outputCap: 15, extraReasoningCap: 5, settlement: 'settled', costMicros: 0, usage: { input: 8, output: 2, extraReasoning: 0 } },
      });
      expect(db.readRunBudget(identity)).toMatchObject({ held: 0, settled: 10 });
      const other = db.reserveRunTokens(identity, 50, binding, caps)!;
      expect(other).toEqual(expect.any(String));
      const second = { ...meter, reservationId: other, costMicros: 19 };
      const batch = [envelope(second), envelope(meter)];
      const batchArgs = ['--verify-publication-meter', config, identity.runId, binding.publicationId, receiptFile];
      const verifyBatch = (entries: unknown) => {
        writeFileSync(receiptFile, JSON.stringify(entries));
        return runAmplificationPreflightCli(batchArgs, {});
      };
      const denied = { exitCode: 1, text: '{"status":"publication-meter-unproved"}' };
      expect(await verifyBatch(batch)).toEqual(denied);
      expect(db.readRunBudget(identity)).toMatchObject({ held: 50, settled: 10 });
      expect(db.settleRunTokens(identity, other, binding, 10)).toBe(true);
      const before = db.readRunBudget(identity);
      for (const invalid of [[], [batch[0]], [...batch, batch[0]], [batch[0], batch[0]], [batch[0], envelope({ ...meter, runId: 'other' })],
        [batch[0], envelope({ ...meter, publicationId: 'other' })], [batch[0], envelope({ ...meter, reservationId: 'other' })],
        [batch[0], envelope({ ...meter, costMicros: Number.MAX_SAFE_INTEGER })], [batch[0], { ...batch[1], signature: 'bad-signature' }]]) {
        expect(await verifyBatch(invalid)).toEqual(denied);
      }
      writeFileSync(receiptFile, ' '.repeat(1048577));
      expect(await runAmplificationPreflightCli(batchArgs, {})).toEqual(denied);
      const correct = await verifyBatch(batch);
      expect(correct.exitCode).toBe(0);
      expect(JSON.parse(correct.text)).toMatchObject({ status: 'publication-meter-evidence', runId: identity.runId,
        publicationId: binding.publicationId, costCurrency: 'USD', dispatchCount: 2, totalCostMicros: 19 });
      expect(JSON.parse(correct.text).dispatches.map((row: { reservationId: string }) => row.reservationId)).toEqual([other, reservationId].sort());
      expect(await verifyBatch([...batch].reverse())).toEqual(correct);
      const batchProcess = spawnSync(process.execPath, [decodeURIComponent(cli.pathname), ...batchArgs], { encoding: 'utf8' });
      expect(batchProcess.status).toBe(0);
      expect(JSON.parse(batchProcess.stdout)).toEqual(JSON.parse(correct.text));
      const overflowScope = { ...identity, runId: 'too-many-reservations' };
      expect(db.pinNewRunMode(overflowScope, 'ultracode', 10000, { routeRevision, budgetDigest: 'c'.repeat(64) })).toBe('pinned');
      const oversized = Array.from({ length: 101 }, () => {
        const id = db.reserveRunTokens(overflowScope, 50, binding, caps)!;
        expect(db.settleRunTokens(overflowScope, id, binding, 10)).toBe(true);
        return envelope({ ...meter, runId: overflowScope.runId, reservationId: id });
      });
      // Even 100 individually matching receipts cannot prove the truncated ledger read.
      writeFileSync(receiptFile, JSON.stringify(oversized.slice(0, 100)));
      expect(await runAmplificationPreflightCli(['--verify-publication-meter', config, overflowScope.runId, binding.publicationId, receiptFile], {})).toEqual(denied);
      expect(db.readRunBudget(identity)).toEqual(before);
      expect(fetch).not.toHaveBeenCalled();
    } finally { db.close(); }
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});
