import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runAmplificationPreflightCli } from '../src/context-amplification-preflight-cli.js';
import { loadAmplificationStagingCanary } from '../src/context-amplification-operator-config.js';
import { probeStagedBerryHttpIngress } from '../src/context-amplification-http-ingress.js';
import { initializeLocalAmplificationPublicationJournal, openLocalAmplificationPublicationJournal } from '../src/context-amplification-publication.js';
import { amplificationHttpRouteSigningInput } from '../src/context-amplification-signed-route.js';
import { createCanaryApprovalFileReader } from '../src/context-amplification-canary-approval.js';

it('reports machine-readable exit codes and only counts using a matching signed serializer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-preflight-cli-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const journal = join(root, 'journal.sqlite'), routeProofFile = join(root, 'route.json');
  const workspaceRoot = join(root, 'workspace'), configPath = join(root, 'operator.json');
  mkdirSync(workspaceRoot);
  const config = { workspaceRoot, journal, routeProofFile, profileId: 'isolated-fixture', keyId: 'fixture-key',
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(), maxRunTokens: 1000, requireAuthorization: true };
  writeFileSync(configPath, JSON.stringify(config));
  const issue = (serializerRevision: string) => {
    const bytes = Buffer.from(JSON.stringify({ profileId: config.profileId, notBeforeMs: 0, route: {
      attestationId: 'proof', provider: 'fixture', model: 'neutral', transportRevision: 'wire/1', serializerRevision,
      counterRevision: 'counter/1', countContract: 'final-input-upper-bound/v1', expiresAtMs: Date.now() + 60_000,
      httpEndpoints: { countUrl: 'https://fixture.invalid/count', dispatchUrl: 'https://fixture.invalid/dispatch' },
      limits: { input: 800, total: 1000, output: 60, inputGuard: 0, extraReasoning: 0 },
    } }));
    writeFileSync(routeProofFile, JSON.stringify({ keyId: config.keyId, payload: bytes.toString('base64url'),
      signature: sign(null, amplificationHttpRouteSigningInput(config.keyId, bytes), privateKey).toString('base64url') }));
  };
  const fetch = vi.fn(async (_url: string, opts: { headers: Record<string, string>; body: string }) => new Response(JSON.stringify({
    kind: 'proved-upper-bound', routeRevision: opts.headers['x-berry-route-revision'], requestDigest: opts.headers['x-berry-request-digest'],
    tokens: Buffer.byteLength(opts.body),
  }), { headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetch);
  try {
    const cli = new URL('../scripts/amplification-preflight.mjs', import.meta.url);
    const command = spawnSync(process.execPath, [decodeURIComponent(cli.pathname), '--count', configPath], { encoding: 'utf8' });
    expect(command.status).toBe(1);
    expect(JSON.parse(command.stdout)).toEqual({ status: 'journal-unavailable' });
    initializeLocalAmplificationPublicationJournal(journal);
    const run = (env = {}) => runAmplificationPreflightCli(['--count', configPath], env);
    expect(await run()).toMatchObject({ exitCode: 1, text: '{"status":"route-unavailable"}' });
    const check = () => runAmplificationPreflightCli(['--check', configPath], {
      get BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION(): string { throw new Error('offline check must not read credentials'); },
    });
    expect(await check()).toMatchObject({ exitCode: 1, text: '{"status":"route-unavailable"}' });
    issue('foreign-serializer/1');
    expect(await run()).toMatchObject({ exitCode: 1, text: '{"status":"route-unavailable"}' });
    expect(await check()).toMatchObject({ exitCode: 1, text: '{"status":"route-unavailable"}' });
    issue('berry-work-json/v1');
    const offline = await check();
    expect(offline.exitCode).toBe(0);
    expect(JSON.parse(offline.text)).toMatchObject({ status: 'configured' });
    const offlineCommand = spawnSync(process.execPath, [decodeURIComponent(cli.pathname), '--check', configPath], { encoding: 'utf8' });
    expect(offlineCommand.status).toBe(0);
    expect(JSON.parse(offlineCommand.stdout)).toEqual(JSON.parse(offline.text));
    expect(await run()).toMatchObject({ exitCode: 1, text: '{"status":"counting-preflight-unproved"}' });
    expect(fetch).not.toHaveBeenCalled();
    const ready = await run({ BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION: 'Bearer test-only' });
    expect(ready.exitCode).toBe(0);
    expect(JSON.parse(ready.text)).toEqual({ ...JSON.parse(offline.text), status: 'ready' });
    expect(ready.text).not.toContain('test-only');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://fixture.invalid/count']);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ objective: 'Synthetic route readiness check', text: 'a' });
    expect(await runAmplificationPreflightCli(['--dispatch', configPath], {})).toMatchObject({ exitCode: 2 });
    const inbox = { path: join(root, 'receiver.sqlite'), receiverId: 'isolated', revision: 'window-1', remaining: 1234 };
    const artifacts = { path: join(root, 'artifacts.sqlite'), maxArtifactBytes: 4096, maxStoredBytes: 8192 };
    const auth = { BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION: 'Bearer test-only' };
    const accounting = { usageKeyId: 'fixture-accounting',
      usagePublicKeyPem: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString() };
    const configure = (changes = {}) => writeFileSync(configPath, JSON.stringify({ ...config, inbox, artifacts, ...accounting, ...changes }));
    const provision = (kind: string) => runAmplificationPreflightCli([`--init-${kind}`, configPath], {});
    configure({ artifacts: undefined });
    expect(await check()).toEqual({ exitCode: 2, text: '{"status":"invalid-config"}' });
    configure();
    expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"inbox-unavailable"}' });
    expect((await provision('inbox')).exitCode).toBe(0);
    expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"artifacts-unavailable"}' });
    expect((await provision('artifacts')).exitCode).toBe(0);
    expect(await check()).toEqual(offline);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot, encoding: 'utf8' }).trim();
    const source = 'synthetic private fixture text';
    git('init', '-b', 'main');
    writeFileSync(join(workspaceRoot, 'synthetic.txt'), source);
    git('add', '--', 'synthetic.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
    const canary = { sessionId: 'root', baselineCommit: git('rev-parse', 'HEAD'), publicationId: 'synthetic-canary',
      approvalFile: { path: join(root, 'approval.json'), keyId: 'operator-approval', publicKeyPem: config.publicKeyPem },
      bounds: { maxSources: 1, maxSourceBytes: 100, maxInputBytes: 100, maxReplyBytes: 4096, maxArtifactBytes: 4096 },
      sources: [{ id: 'fixture', path: 'synthetic.txt' }] };
    const hostPorts = { countReply: async () => { throw new Error('offline must not count replies'); },
      authorization: () => { throw new Error('offline check must not read credentials'); } };
    configure({ canary });
    const loaded = loadAmplificationStagingCanary(configPath, hostPorts);
    expect(loaded).not.toBeNull();
    expect(loadAmplificationStagingCanary(configPath, { countReply: hostPorts.countReply })).toBeNull();
    const caller = { workspaceRoot, sessionId: 'root' };
    expect(await probeStagedBerryHttpIngress(loaded!, caller, undefined, 'check')).toEqual(JSON.parse(offline.text));
    expect(await check()).toEqual(offline);
    expect(loaded?.resolveWorkspace({ ...caller, sessionId: 'foreign' })).toBeNull();
    const challenge = (runId: string) => runAmplificationPreflightCli(['--canary-challenge', configPath, runId], {
      get BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION(): string { throw new Error('challenge must not read credentials'); },
    });
    expect(await challenge('unknown')).toEqual({ exitCode: 1, text: '{"status":"run-route-unproved"}' });
    const local = openLocalAmplificationPublicationJournal(journal), pinned = JSON.parse(offline.text).contract;
    const identity = { runId: 'staged', workspaceRoot: realpathSync(workspaceRoot) };
    try {
      expect(local.pinNewRunMode(identity, 'superctx', 1000, pinned)).toBe('pinned');
      expect(local.pinNewRunMode({ ...identity, runId: 'drifted' }, 'superctx', 1000,
        { ...pinned, budgetDigest: '0'.repeat(64) })).toBe('pinned');
      expect(local.pinNewRunMode({ ...identity, runId: 'standard' }, 'ultracode')).toBe('pinned');
      for (const id of ['drifted', 'standard']) expect(await challenge(id)).toEqual({ exitCode: 1, text: '{"status":"run-route-unproved"}' });
      const badTrust = { exitCode: 2, text: '{"status":"accounting-trust-unproved"}' };
      for (const invalid of [{ usageKeyId: undefined }, { usageKeyId: 'not a key id' }, { usagePublicKeyPem: undefined },
        { usagePublicKeyPem: '-----BEGIN PUBLIC KEY-----\ninvalid\n-----END PUBLIC KEY-----' },
        { usagePublicKeyPem: generateKeyPairSync('x25519').publicKey.export({ format: 'pem', type: 'spki' }).toString() }]) {
        configure({ canary, ...invalid });
        expect(loadAmplificationStagingCanary(configPath, hostPorts)).toBeNull();
        expect(await check()).toEqual(badTrust);
        expect(await run(auth)).toEqual(badTrust);
        expect(await challenge(identity.runId)).toEqual(badTrust);
        expect(existsSync(canary.approvalFile.path)).toBe(false);
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      writeFileSync(join(workspaceRoot, 'worktree-only.txt'), source);
      for (const patch of [
        { baselineCommit: '1'.repeat(canary.baselineCommit.length) },
        { sources: [{ id: 'fixture', path: 'worktree-only.txt' }] },
        { bounds: { ...canary.bounds, maxSourceBytes: 1 } },
        { bounds: { ...canary.bounds, maxInputBytes: 1 } },
      ]) {
        configure({ canary: { ...canary, ...patch } });
        const unproved = { exitCode: 1, text: '{"status":"source-metadata-unproved"}' };
        expect(await challenge(identity.runId)).toEqual(unproved);
        const noAuth = vi.fn((): string => { throw new Error('must not read credentials'); });
        expect(await run({ get BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION() { return noAuth(); } })).toEqual(unproved);
        expect(noAuth).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(existsSync(canary.approvalFile.path)).toBe(false);
      }
      // Use frozen bytes even after the worktree version becomes too large.
      writeFileSync(join(workspaceRoot, 'synthetic.txt'), 'x'.repeat(101));
      configure({ canary });
      const result = await challenge(identity.runId);
      expect(result.exitCode).toBe(0);
      const unsigned = JSON.parse(result.text);
      expect(unsigned).toMatchObject({ status: 'unsigned-canary-challenge', baselineCommit: canary.baselineCommit,
        routeRevision: pinned.routeRevision, keyId: canary.approvalFile.keyId, claims: { runId: identity.runId,
          sessionId: canary.sessionId, publicationId: canary.publicationId, receiverId: inbox.receiverId } });
      expect(unsigned.sourceMetadata).toEqual({ sources: 1, totalBytes: Buffer.byteLength(source) });
      expect(result.text).not.toContain(source);
      expect(unsigned).not.toHaveProperty('signature');
      expect(existsSync(canary.approvalFile.path)).toBe(false);
      const signature = sign(null, Buffer.from(unsigned.signingInput, 'base64url'), privateKey).toString('base64url');
      writeFileSync(canary.approvalFile.path, JSON.stringify({ keyId: unsigned.keyId, payload: unsigned.payload, signature }));
      expect(createCanaryApprovalFileReader(workspaceRoot, unsigned.claims, canary.approvalFile)?.()).toBe(identity.runId);
      expect(local.readRunBudget(identity)).toMatchObject({ settled: 0, held: 0 });
    } finally { local.close(); }
    configure({ canary, authorization: 'not-an-allowed-field' });
    expect(loadAmplificationStagingCanary(configPath, hostPorts)).toBeNull();
    configure({ canary: { ...canary, sources: [{ id: 'sample', path: '../wrong-root' }] } });
    expect(loadAmplificationStagingCanary(configPath, hostPorts)).toBeNull();
    expect(await check()).toEqual({ exitCode: 2, text: '{"status":"invalid-config"}' });
    const inRepo = join(workspaceRoot, 'operator.json');
    writeFileSync(inRepo, JSON.stringify({ ...config, inbox, artifacts, canary, ...accounting }));
    expect(loadAmplificationStagingCanary(inRepo, hostPorts)).toBeNull();
    expect(await runAmplificationPreflightCli(['--check', inRepo], {})).toEqual({ exitCode: 2, text: '{"status":"invalid-config"}' });
    configure({ inbox: { ...inbox, revision: 'wrong-window' } });
    expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"inbox-unavailable"}' });
    configure({ artifacts: { ...artifacts, maxStoredBytes: 9999 } });
    expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"artifacts-unavailable"}' });
    configure({ artifacts: { ...artifacts, path: inbox.path } });
    expect(await check()).toEqual({ exitCode: 2, text: '{"status":"invalid-config"}' });
    configure();
    const window = new DatabaseSync(inbox.path);
    try {
      window.prepare('UPDATE amplification_inbox_window SET remaining = ?').run(500);
      expect(await check()).toEqual(offline);
      window.prepare('UPDATE amplification_inbox_window SET remaining = ?').run(0);
      expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"inbox-window-empty"}' });
      expect(window.prepare('SELECT remaining FROM amplification_inbox_window').get()?.remaining).toBe(0);
      window.prepare('UPDATE amplification_inbox_window SET remaining = ?').run(500);
      const legacy = new DatabaseSync(journal);
      try {
        legacy.exec('DROP TRIGGER amplification_canary_hold_reservation_fence');
        configure({ canary });
        expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"workspace-unavailable"}' });
        configure();
        expect(await check()).toEqual(offline);
        legacy.exec(`DROP TRIGGER amplification_canary_publication_fence;
          DROP TRIGGER amplification_canary_reservation_fence;
          DROP TRIGGER amplification_canary_work_reservation_fence;
          DROP TABLE amplification_canary_scopes;`);
      } finally { legacy.close(); }
      expect(await check()).toEqual(offline);
      configure({ canary });
      expect(await run(auth)).toEqual({ exitCode: 1, text: '{"status":"workspace-unavailable"}' });
    } finally { window.close(); }
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});

it('lists only unsettled holds for the chosen workspace and Run without touching route or balance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-holds-cli-'));
  const noNetwork = vi.fn(() => { throw new Error('must not access the network'); });
  vi.stubGlobal('fetch', noNetwork);
  try {
    const workspaceRoot = realpathSync(root), other = join(root, 'other'), journal = join(root, 'ledger.sqlite');
    mkdirSync(other);
    const config = join(root, 'operator.json'), foreignConfig = join(root, 'foreign.json');
    writeFileSync(config, JSON.stringify({ workspaceRoot, journal }));
    writeFileSync(foreignConfig, JSON.stringify({ workspaceRoot: other, journal }));
    const identity = { workspaceRoot, runId: 'ultra' }, foreign = { workspaceRoot, runId: 'foreign' };
    const run = (path = config, runId = identity.runId, after?: string) => runAmplificationPreflightCli(
      ['--holds', path, runId, ...(after ? [after] : [])], {});
    expect(await run()).toMatchObject({ exitCode: 1, text: '{"status":"journal-unavailable"}' });
    initializeLocalAmplificationPublicationJournal(journal);
    const db = openLocalAmplificationPublicationJournal(journal);
    try {
      for (const scope of [identity, foreign]) expect(db.pinNewRunMode(scope, 'superctx', 1000)).toBe('pinned');
      expect(db.pinNewRunMode({ workspaceRoot, runId: 'standard' }, 'ultracode')).toBe('pinned');
      const caps = { routeRevision: 'fixture', input: 5, output: 5, extraReasoning: 0 };
      const expected: string[] = [], binding = { publicationId: 'pending-publication', imageDigest: 'a'.repeat(64) };
      for (let i = 0; i < 52; i++) expected.push(db.reserveRunTokens(identity, 10, binding, caps)!);
      const paid = expected.pop()!;
      expect(db.settleRunTokens(identity, paid, binding, 2)).toBe(true);
      db.reserveRunTokens(foreign, 10, { ...binding, publicationId: 'not-this-run' }, caps);
      const before = db.readRunBudget(identity);
      const cmd = new URL('../scripts/amplification-preflight.mjs', import.meta.url);
      const first = spawnSync(process.execPath, [decodeURIComponent(cmd.pathname), '--holds', config, identity.runId], { encoding: 'utf8' });
      expect(first.status).toBe(0);
      const page = JSON.parse(first.stdout);
      expect(page.status).toBe('holds');
      expect(page.holds).toHaveLength(50);
      expect(page.holds[0]).toEqual({ reservationId: expect.any(String), ...binding, reserved: 10, routeRevision: 'fixture' });
      const last = JSON.parse((await run(config, identity.runId, page.next)).text);
      expect(last.next).toBeNull();
      expect([...page.holds, ...last.holds].map((row: { reservationId: string }) => row.reservationId)).toEqual(expected.sort());
      for (const [file, id] of [[foreignConfig, identity.runId], [config, 'standard'], [config, 'missing']]) {
        expect(await run(file, id)).toEqual({ exitCode: 1, text: '{"status":"holds-unavailable"}' });
      }
      const audit = (file = config, runId = identity.runId, publicationId = binding.publicationId, cursor?: string) =>
        runAmplificationPreflightCli(['--audit-budget', file, runId, publicationId, ...(cursor ? [cursor] : [])], {});
      const firstAudit = JSON.parse((await audit()).text);
      expect(firstAudit.status).toBe('budget-audit');
      expect(firstAudit.reservations).toHaveLength(50);
      const endAudit = JSON.parse((await audit(config, identity.runId, binding.publicationId, firstAudit.next)).text);
      const audited = [...firstAudit.reservations, ...endAudit.reservations];
      expect(endAudit.next).toBeNull();
      expect(audited).toHaveLength(52);
      expect(audited.find(row => row.reservationId === paid)).toMatchObject({
        settlement: 'settled', used: 2, guardedInput: 5, inputUpper: null, inputGuard: null, requestDigest: null,
      });
      expect(audited.filter(row => row.settlement === 'held')).toHaveLength(51);
      expect(await audit(foreignConfig)).toEqual({ exitCode: 1, text: '{"status":"budget-audit-unavailable"}' });
      expect(JSON.parse((await audit(config, identity.runId, 'not-this-run')).text).reservations).toEqual([]);
      expect(db.readRunBudget(identity)).toEqual(before);
      expect(noNetwork).not.toHaveBeenCalled();
    } finally { db.close(); }
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});

it('provisions a private journal outside the workspace without replacing files or stale sidecars', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-provision-cli-'));
  const workspaceRoot = join(root, 'workspace'), journal = join(root, 'new.sqlite'), config = join(root, 'operator.json');
  const noNetwork = vi.fn(() => { throw new Error('must not use network'); });
  vi.stubGlobal('fetch', noNetwork);
  try {
    mkdirSync(workspaceRoot);
    const setTarget = (target: string) => writeFileSync(config, JSON.stringify({ workspaceRoot, journal: target }));
    setTarget(journal);
    const args = ['--init-journal', config];
    const ctl = new AbortController(); ctl.abort();
    expect(await runAmplificationPreflightCli(args, {}, ctl.signal)).toMatchObject({ exitCode: 1, text: '{"status":"cancelled"}' });
    expect(existsSync(journal)).toBe(false);
    const cli = new URL('../scripts/amplification-preflight.mjs', import.meta.url);
    const command = spawnSync(process.execPath, [decodeURIComponent(cli.pathname), ...args], { encoding: 'utf8' });
    expect(command.status).toBe(0);
    expect(JSON.parse(command.stdout)).toEqual({ status: 'journal-created' });
    if (process.platform !== 'win32') expect(statSync(journal).mode & 0o077).toBe(0);
    const db = openLocalAmplificationPublicationJournal(journal, true);
    try { expect(db.canPinNewRunMode()).toBe(true); } finally { db.close(); }
    const unchanged = readFileSync(journal);
    expect(await runAmplificationPreflightCli(args, {})).toMatchObject({ exitCode: 1, text: '{"status":"journal-exists"}' });
    expect(readFileSync(journal)).toEqual(unchanged);
    const inside = join(workspaceRoot, 'bad.sqlite');
    setTarget(inside);
    expect(await runAmplificationPreflightCli(args, {})).toMatchObject({ exitCode: 2, text: '{"status":"invalid-config"}' });
    expect(existsSync(inside)).toBe(false);
    const alias = join(root, 'alias.sqlite');
    symlinkSync(journal, alias);
    setTarget(alias);
    expect(await runAmplificationPreflightCli(args, {})).toMatchObject({ exitCode: 1, text: '{"status":"journal-exists"}' });
    const stale = join(root, 'stale.sqlite');
    writeFileSync(`${stale}-wal`, 'unrelated');
    setTarget(stale);
    expect(await runAmplificationPreflightCli(args, {})).toMatchObject({ exitCode: 1, text: '{"status":"journal-exists"}' });
    expect(existsSync(stale)).toBe(false);
    expect(noNetwork).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});

it('provisions the receiver window and evidence limits explicitly without changing an existing store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'berry-receiver-init-'));
  const config = join(root, 'operator.json'), workspaceRoot = join(root, 'repo');
  const inbox = { path: join(root, 'inbox.sqlite'), receiverId: 'isolated-receiver', revision: 'window-1', remaining: 1800 };
  const artifacts = { path: join(root, 'artifacts.sqlite'), maxArtifactBytes: 4096, maxStoredBytes: 16384 };
  const noNetwork = vi.fn(() => { throw new Error('must not use network'); });
  vi.stubGlobal('fetch', noNetwork);
  try {
    mkdirSync(workspaceRoot);
    const put = (overrides = {}) => writeFileSync(config, JSON.stringify({ workspaceRoot, inbox, artifacts, ...overrides }));
    const run = (kind: string) => runAmplificationPreflightCli([`--init-${kind}`, config], {});
    put({ inbox: { ...inbox, remaining: -1 }, artifacts: { ...artifacts, maxStoredBytes: 1 } });
    for (const kind of ['inbox', 'artifacts']) expect(await run(kind)).toEqual({ exitCode: 2, text: '{"status":"invalid-config"}' });
    expect(existsSync(inbox.path)).toBe(false);
    expect(existsSync(artifacts.path)).toBe(false);
    put();
    for (const kind of ['inbox', 'artifacts']) expect(await run(kind)).toEqual({ exitCode: 0, text: `{"status":"${kind}-created"}` });
    put({ inbox: { ...inbox, remaining: 1 }, artifacts: { ...artifacts, maxStoredBytes: 99999 } });
    for (const kind of ['inbox', 'artifacts']) expect(await run(kind)).toEqual({ exitCode: 1, text: `{"status":"${kind}-exists"}` });
    const mailbox = new DatabaseSync(inbox.path, { readOnly: true }), store = new DatabaseSync(artifacts.path, { readOnly: true });
    try {
      expect(mailbox.prepare('SELECT receiver_id, revision, remaining FROM amplification_inbox_window').get()).toEqual({
        receiver_id: inbox.receiverId, revision: inbox.revision, remaining: inbox.remaining,
      });
      expect(store.prepare('SELECT max_artifact, max_stored FROM amplification_artifact_limits').get()).toEqual({
        max_artifact: artifacts.maxArtifactBytes, max_stored: artifacts.maxStoredBytes,
      });
    } finally { mailbox.close(); store.close(); }
    expect(noNetwork).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});
