import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { initializeLocalAmplificationPublicationJournal, LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION, openLocalAmplificationPublicationJournal } from '../src/context-amplification-publication.js';
import { readLocalAmplificationPublicationSchemaVersion } from '../src/context-amplification-migrations.js';
import { describe, expect, it } from 'vitest';
import { admitVerifiedAmplificationReadback, amplificationPublicationDigest, appendAmplificationReply, isAmplificationReplyCurrent, readAmplificationArtifact, runAmplificationHost, type AmplificationHostPorts, type AmplificationReplyAppender } from '../src/context-amplification-host.js';
import { initializeLocalAmplificationInbox, openLocalAmplificationInbox } from '../src/context-amplification-inbox.js';
import { initializeLocalAmplificationArtifacts, openLocalAmplificationArtifacts } from '../src/context-amplification-artifacts.js';
import { createLocalAmplification } from '../src/context-amplification-local.js';
import { amplificationMaterialsIdentity } from '../src/context-amplification-ranges.js';
import { createLocalAmplificationTool, type LocalAmplificationGrant } from '../src/context-amplification-tool.js';
import { createSessionAmplificationTool } from '../src/context-amplification-session.js';
import { createLocalT3Command, selectLocalT3Start } from '../src/context-amplification-command.js';
import { amplificationLedgerImageDigest, amplificationRequestDigest } from '../src/context-amplification-http-digests.js';
import type { AmplificationAdapter } from '../src/context-amplification-budget.js';
import { fingerprintAmplificationRoute } from '../src/context-amplification-route-probe.js';

const scope = { runId: 'r1', snapshotId: 's1' };
const input = { ...scope, sources: ['a'] };
const limits = { routeRevision: 'local/1', input: 1500, total: 1600, output: 80, inputGuard: 0, extraReasoning: 0 };
const options = { maxShardChars: 1000, maxGroupSize: 4, maxSummaryChars: 1000, maxChecks: 20, maxCalls: 10,
  extractOutput: 80, reduceOutput: 80, maxCitations: 8, maxEvidenceChars: 1000, maxTotalTokens: 4000 };
const bounds = { maxSources: 4, maxSourceBytes: 4096, maxInputBytes: 8192, maxReplyBytes: 4096, maxArtifactBytes: 8192 };
const sha = (x: Uint8Array) => createHash('sha256').update(x).digest('hex');
const parse = (reply: Awaited<ReturnType<typeof runAmplificationHost>>) => {
  if (reply.kind !== 'reply') throw new Error(reply.reason);
  return JSON.parse(reply.wire);
};
function fixture(original = Buffer.from('甲🧪乙'), includeUsage = false) {
  const manifest = { ...scope, sources: [{ id: 'a', bytes: original.length, sha256: sha(original) }] };
  let authored = 0, reads = 0, sends = 0, writes = 0, artifactReads = 0, closed = 0;
  let chunks: Uint8Array[] = [original.subarray(0, 4), original.subarray(4)].filter(c => c.length);
  const artifacts = new Map<string, string>();
  let lastArtifact: string | undefined;
  let window = { revision: 'conversation/local-1', remaining: 8192 };
  const measured: string[] = [];
  const appended: string[] = [];
  const ports: AmplificationHostPorts & AmplificationReplyAppender = {
    publicationReceiverId: 'local-inbox-1',
    appendReplyIfCurrent(reply, signal) {
      if (signal?.aborted) return 'cancelled';
      if (window.revision !== reply.revision) return 'window-changed';
      if (window.remaining < reply.tokens) return 'reply-budget';
      window = { ...window, remaining: window.remaining - reply.tokens };
      appended.push(reply.wire);
      return 'appended';
    },
    readReplyWindow: () => window,
    async countReply(wire, revision) {
      expect(revision).toBe(window.revision);
      measured.push(wire);
      return Buffer.byteLength(wire, 'utf8') + 10;
    },
    authorize: async () => { authored++; return manifest; },
    async *readSource() { reads++; try { yield* chunks; } finally { closed++; } },
    async putArtifact(ref, body) { writes++; lastArtifact = ref.key; artifacts.set(ref.key, body); return true; },
    async *readArtifact(ref) { artifactReads++; const body = artifacts.get(ref.key); if (body) yield Buffer.from(body); },
  };
  const adapter: AmplificationAdapter<unknown> = {
    currentRouteRevision: () => limits.routeRevision,
    countInput: async image => Buffer.byteLength(image.body, 'utf8'),
    send: async image => {
      sends++;
      const work = JSON.parse(image.body);
      return { image, stop: 'complete', value: { summary: work.text, citations: [work.span] },
        ...(includeUsage ? { usage: { input: 8, output: 2, extraReasoning: 0 } } : {}) };
    },
  };
  return { ports, adapter, manifest, measured, appended, setWindow: (remaining: number, revision = window.revision) => { window = { remaining, revision }; }, setChunks: (v: Uint8Array[]) => { chunks = v; },
    corrupt: () => { if (lastArtifact) artifacts.set(lastArtifact, artifacts.get(lastArtifact) + 'x'); }, counters: () => ({ authored, reads, sends, writes, artifactReads, closed }) };
}

describe('local context amplification host bridge', () => {
  it('reassembles bounded snapshot bytes and returns inline evidence for that snapshot', async () => {
    const f = fixture();
    const out = parse(await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter));
    expect(out).toMatchObject({ ...scope, status: 'complete', summary: '甲🧪乙', evidence: [{ text: '甲🧪乙' }] });
    expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1, writes: 0 });
  });

  it('rejects scope substitution and oversized manifests before opening any stream', async () => {
    const f = fixture();
    f.manifest.snapshotId = 'different';
    expect(parse(await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter))).toEqual({
      status: 'blocked', reason: 'snapshot-unproved',
    });
    f.manifest.snapshotId = scope.snapshotId;
    for (const patch of [{ maxSourceBytes: 9 }, { maxInputBytes: 9 }]) {
      expect(parse(await runAmplificationHost(input, limits, options, { ...bounds, ...patch }, f.ports, f.adapter)))
        .toMatchObject({ reason: 'source-read-budget' });
    }
    expect(f.counters()).toMatchObject({ reads: 0, sends: 0 });
    f.manifest.sources.push({ ...f.manifest.sources[0]!, id: 'b' });
    expect(parse(await runAmplificationHost({ ...input, sources: ['a', 'b'] }, limits, options,
      { ...bounds, maxInputBytes: 19 }, f.ports, f.adapter))).toMatchObject({ reason: 'source-read-budget' });
    expect(f.counters()).toMatchObject({ reads: 0, sends: 0 });
  });

  it('rejects oversized, short, wrong-content and malformed UTF-8 streams without dispatch', async () => {
    const f = fixture();
    for (const body of [Buffer.alloc(11), Buffer.alloc(9), Buffer.alloc(10)]) {
      f.setChunks([body]);
      expect(parse(await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter)))
        .toMatchObject({ reason: 'source-unverified' });
    }
    expect(f.counters()).toMatchObject({ sends: 0, closed: 3 });
    const bad = fixture(Buffer.from([0xc0, 0xaf]));
    expect(parse(await runAmplificationHost(input, limits, options, bounds, bad.ports, bad.adapter)))
      .toMatchObject({ reason: 'source-unverified' });
    expect(bad.counters().sends).toBe(0);
  });

  it('returns a UTF-8-bounded reference and verifies scope and integrity on readback', async () => {
    const text = '🧪'.repeat(100), f = fixture(Buffer.from(text));
    const out = await runAmplificationHost(input, limits, options, { ...bounds, maxReplyBytes: 320 }, f.ports, f.adapter);
    const { status, artifact, evidence } = parse(out);
    expect(status).toBe('complete');
    expect(evidence).toBeUndefined();
    expect(out.kind === 'reply' && Buffer.byteLength(out.wire, 'utf8')).toBeLessThanOrEqual(320);
    expect(out.kind === 'reply' && out.wire.includes('🧪')).toBe(false);
    expect(f.counters().writes).toBe(1);
    expect(await readAmplificationArtifact({ ...scope, runId: 'different' }, artifact, bounds.maxArtifactBytes, f.ports)).toBeNull();
    expect(f.counters().artifactReads).toBe(0);
    const body = await readAmplificationArtifact(scope, artifact, bounds.maxArtifactBytes, f.ports);
    expect(JSON.parse(body!)).toMatchObject({ ...scope, status: 'complete', evidence: [{ text }] });
    const offsetLies = { ...artifact, bytes: artifact.bytes + 1 };
    expect(await readAmplificationArtifact(scope, offsetLies, bounds.maxArtifactBytes, f.ports)).toBeNull();
    const wrongScope = { ...scope, snapshotId: 's2' };
    expect(await readAmplificationArtifact(wrongScope, { ...artifact, ...wrongScope }, bounds.maxArtifactBytes, f.ports)).toBeNull();
    f.corrupt();
    expect(await readAmplificationArtifact(scope, artifact, bounds.maxArtifactBytes, f.ports)).toBeNull();
  });

  it('closes the source stream and never dispatches if loading is cancelled', async () => {
    const f = fixture();
    const cancel = new AbortController();
    let ended = false;
    const ports = { ...f.ports, async *readSource() {
      try { cancel.abort(); yield Buffer.from('甲'); } finally { ended = true; }
    } };
    await expect(runAmplificationHost(input, limits, options, bounds, ports, f.adapter, cancel.signal))
      .resolves.toEqual({ kind: 'paused', reason: 'cancelled' });
    expect(ended).toBe(true);
    expect(f.counters()).toMatchObject({ sends: 0, writes: 0 });
  });

  it('does not emit an unacknowledged reference and pauses when even a reference cannot fit', async () => {
    const f = fixture(Buffer.from('甲'.repeat(180)));
    expect(parse(await runAmplificationHost(input, limits, options, { ...bounds, maxReplyBytes: 320 },
      { ...f.ports, putArtifact: async () => { throw new Error('unknown write'); } }, f.adapter)))
      .toEqual({ status: 'blocked', reason: 'artifact-unavailable' });
    const g = fixture(Buffer.from('甲'.repeat(180)));
    await expect(runAmplificationHost(input, limits, options, { ...bounds, maxReplyBytes: 80 }, g.ports, g.adapter))
      .resolves.toEqual({ kind: 'paused', reason: 'reply-budget' });
    expect(g.counters().writes).toBe(0);
    const h = fixture();
    await expect(runAmplificationHost(input, limits, options, { ...bounds, maxReplyBytes: 1 }, h.ports, h.adapter))
      .resolves.toMatchObject({ kind: 'paused' });
    expect(h.counters()).toMatchObject({ authored: 0, sends: 0 });
  });

  it('counts the exact wire with framing and rechecks it before the host append boundary', async () => {
    const f = fixture();
    const result = await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter);
    if (result.kind !== 'reply') throw new Error(result.reason);
    expect(f.measured.at(-1)).toBe(result.wire);
    expect(result.tokens).toBe(Buffer.byteLength(result.wire, 'utf8') + 10);
    f.setWindow(result.tokens);
    expect(isAmplificationReplyCurrent(result, f.ports)).toBe(true);
    expect(isAmplificationReplyCurrent({ ...result }, f.ports)).toBe(false);
    f.setWindow(result.tokens - 1);
    expect(isAmplificationReplyCurrent(result, f.ports)).toBe(false);
    f.setWindow(8192, 'conversation/local-2');
    expect(isAmplificationReplyCurrent(result, f.ports)).toBe(false);
  });

  it('fails closed on missing headroom or uncertain token counts before spending tool budget', async () => {
    const f = fixture();
    for (const [patch, reason] of [
      [{ readReplyWindow: () => null }, 'reply-window-unproved'],
      [{ countReply: async () => NaN }, 'reply-count-unproved'],
      [{ countReply: async () => { throw new Error('counter unavailable'); } }, 'reply-count-unproved'],
    ] as const) {
      await expect(runAmplificationHost(input, limits, options, bounds, { ...f.ports, ...patch }, f.adapter))
        .resolves.toEqual({ kind: 'paused', reason });
    }
    f.setWindow(1);
    await expect(runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter))
      .resolves.toEqual({ kind: 'paused', reason: 'reply-budget' });
    expect(f.counters()).toMatchObject({ authored: 0, sends: 0, writes: 0 });
  });

  it('stores an artifact if only the token bound is tight; rechecks the reference after the write', async () => {
    const f = fixture(Buffer.from('🧪'.repeat(100)));
    f.setWindow(330); // full reply fits the byte bound, not the token bound
    const result = await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter);
    expect(parse(result)).toMatchObject({ status: 'complete', artifact: expect.anything() });
    expect(f.measured.some(w => w.includes('🧪'))).toBe(true);
    expect(f.measured.at(-1)).not.toContain('🧪');
    expect(f.counters().writes).toBe(1);

    const g = fixture(Buffer.from('🧪'.repeat(100)));
    g.setWindow(330);
    const ports = { ...g.ports, putArtifact: async (...args: Parameters<AmplificationHostPorts['putArtifact']>) => {
      const ok = await g.ports.putArtifact(...args);
      g.setWindow(100);
      return ok;
    } };
    await expect(runAmplificationHost(input, limits, options, bounds, ports, g.adapter))
      .resolves.toEqual({ kind: 'paused', reason: 'reply-budget' });
    expect(g.counters().writes).toBe(1);
  });

  it('does not transfer a measured reply to a new session during counting', async () => {
    const f = fixture();
    const ports = { ...f.ports, countReply: async (wire: string, revision: string) => {
      const tokens = await f.ports.countReply(wire, revision);
      if (wire.includes('🧪')) f.setWindow(8192, 'conversation/local-2');
      return tokens;
    } };
    await expect(runAmplificationHost(input, limits, options, bounds, ports, f.adapter))
      .resolves.toEqual({ kind: 'paused', reason: 'reply-window-changed' });
    expect(f.counters()).toMatchObject({ sends: 1, writes: 0 });
  });

  it('appends the exact measured reply once and charges the window at append', async () => {
    const f = fixture();
    const first = await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter);
    const second = await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter);
    if (first.kind !== 'reply' || second.kind !== 'reply') throw new Error('expected counted replies');
    f.setWindow(first.tokens);
    expect(isAmplificationReplyCurrent(second, f.ports)).toBe(true);
    expect(appendAmplificationReply({ ...first }, f.ports)).toBe('unproved-reply');
    expect(appendAmplificationReply(first, { ...f.ports })).toBe('unproved-reply');
    expect(appendAmplificationReply(first, f.ports)).toBe('appended');
    expect(appendAmplificationReply(first, f.ports)).toBe('historical');
    expect(appendAmplificationReply(second, f.ports)).toBe('reply-budget');
    expect(f.ports.readReplyWindow()?.remaining).toBe(0);
    expect(f.appended).toEqual([first.wire]);
  });

  it('lets the sink reject a window change at its actual append boundary', async () => {
    const f = fixture();
    const ports: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
      appendReplyIfCurrent(reply, signal) {
        f.setWindow(8192, 'conversation/local-2');
        return f.ports.appendReplyIfCurrent(reply, signal);
      },
    };
    const reply = await runAmplificationHost(input, limits, options, bounds, ports, f.adapter);
    expect(isAmplificationReplyCurrent(reply, ports)).toBe(true);
    expect(appendAmplificationReply(reply, ports)).toBe('window-changed');
    expect(f.appended).toEqual([]);
  });

  it('permits a known no-write retry, but only after a new window check', async () => {
    const f = fixture();
    let tries = 0;
    const ports: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
      appendReplyIfCurrent(reply, signal) {
        return ++tries === 1 ? 'not-written' : f.ports.appendReplyIfCurrent(reply, signal);
      },
    };
    const reply = await runAmplificationHost(input, limits, options, bounds, ports, f.adapter);
    if (reply.kind !== 'reply') throw new Error(reply.reason);
    expect(appendAmplificationReply(reply, ports)).toBe('not-written');
    expect(f.appended).toEqual([]);
    f.setWindow(reply.tokens - 1);
    expect(appendAmplificationReply(reply, ports)).toBe('reply-budget');
    expect(tries).toBe(1);
    f.setWindow(reply.tokens);
    expect(appendAmplificationReply(reply, ports)).toBe('appended');
    expect(f.appended).toEqual([reply.wire]);
  });

  it('does not reenter or retry an append whose acknowledgement was lost', async () => {
    const f = fixture();
    const ports: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
      appendReplyIfCurrent(reply, signal) {
        expect(appendAmplificationReply(reply, ports)).toBe('append-in-progress');
        expect(f.ports.appendReplyIfCurrent(reply, signal)).toBe('appended');
        throw new Error('receipt lost after append');
      },
    };
    const reply = await runAmplificationHost(input, limits, options, bounds, ports, f.adapter);
    if (reply.kind !== 'reply') throw new Error(reply.reason);
    const cancel = new AbortController();
    cancel.abort();
    expect(appendAmplificationReply(reply, ports, cancel.signal)).toBe('cancelled');
    expect(f.appended).toEqual([]);
    expect(appendAmplificationReply(reply, ports)).toBe('append-outcome-unknown');
    expect(isAmplificationReplyCurrent(reply, ports)).toBe(false);
    expect(appendAmplificationReply(reply, ports)).toBe('append-outcome-unknown');
    expect(f.appended).toEqual([reply.wire]);
  });
});

async function withPublicationFile(run: (file: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'berry-amplification-publication-'));
  const file = join(dir, 'journal.sqlite');
  try {
    initializeLocalAmplificationPublicationJournal(file);
    await run(file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function withJournal<T>(file: string, run: (j: ReturnType<typeof openLocalAmplificationPublicationJournal>) => T): T {
  const j = openLocalAmplificationPublicationJournal(file);
  try { return run(j); } finally { j.close(); }
}

describe('local amplification publication journal', () => {
  it('cannot silently initialize an empty replacement when reopening', async () => {
    await withPublicationFile(async file => {
      expect(() => initializeLocalAmplificationPublicationJournal(file)).toThrow('publication-journal-already-initialized');
      expect(() => openLocalAmplificationPublicationJournal(join(file, '..', 'blank.sqlite'))).toThrow();
    });
  });

  it('deduplicates a fresh reply object after closing and reopening the database; changed bytes conflict', async () => {
    await withPublicationFile(async file => {
      const old = fixture();
      const first = await runAmplificationHost(input, limits, options, bounds, old.ports, old.adapter);
      expect(withJournal(file, j => j.publish('p1', first, old.ports))).toBe('appended');
      expect(old.appended).toHaveLength(1);
      const fresh = fixture();
      const replay = await runAmplificationHost(input, limits, options, bounds, fresh.ports, fresh.adapter);
      expect(replay).toEqual(first);
      expect(replay).not.toBe(first);
      expect(withJournal(file, j => j.publish('p1', replay, fresh.ports))).toBe('historical');
      expect(fresh.appended).toEqual([]);
      const changed = fixture(Buffer.from('另一个结果'));
      const different = await runAmplificationHost(input, limits, options, bounds, changed.ports, changed.adapter);
      expect(withJournal(file, j => j.publish('p1', different, changed.ports))).toBe('publication-conflict');
      expect(changed.appended).toEqual([]);
      expect(withJournal(file, j => j.publish('p2', different, changed.ports))).toBe('appended');
      expect(changed.appended).toHaveLength(1);
    });
  });

  it('a second connection sees a pending claim before append; lost acknowledgement stays unknown after reopen', async () => {
    await withPublicationFile(async file => {
      const old = fixture(), fresh = fixture();
      const replay = await runAmplificationHost(input, limits, options, bounds, fresh.ports, fresh.adapter);
      const ports: AmplificationHostPorts & AmplificationReplyAppender = { ...old.ports,
        appendReplyIfCurrent(reply, signal) {
          expect(withJournal(file, j => j.publish('p1', replay, fresh.ports))).toBe('append-outcome-unknown');
          expect(fresh.appended).toEqual([]);
          expect(old.ports.appendReplyIfCurrent(reply, signal)).toBe('appended');
          throw new Error('local append acknowledgement lost');
        },
      };
      const first = await runAmplificationHost(input, limits, options, bounds, ports, old.adapter);
      expect(withJournal(file, j => j.publish('p1', first, ports))).toBe('append-outcome-unknown');
      expect(withJournal(file, j => j.publish('p1', replay, fresh.ports))).toBe('append-outcome-unknown');
      expect(old.appended).toHaveLength(1);
      expect(fresh.appended).toEqual([]);
    });
  });

  it('keeps the prior pending row if append succeeded but updating the journal failed', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), journal = openLocalAmplificationPublicationJournal(file);
      let closed = false;
      try {
        const ports: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
          appendReplyIfCurrent(reply, signal) {
            const result = f.ports.appendReplyIfCurrent(reply, signal);
            journal.close(); closed = true;
            return result;
          },
        };
        const result = await runAmplificationHost(input, limits, options, bounds, ports, f.adapter);
        expect(journal.publish('p1', result, ports)).toBe('append-outcome-unknown');
        expect(f.appended).toHaveLength(1);
        const restarted = fixture();
        const replay = await runAmplificationHost(input, limits, options, bounds, restarted.ports, restarted.adapter);
        expect(withJournal(file, j => j.publish('p1', replay, restarted.ports))).toBe('append-outcome-unknown');
        expect(restarted.appended).toEqual([]);
      } finally { if (!closed) journal.close(); }
    });
  });

  it('releases only a known no-write claim and does not claim unproved candidates', async () => {
    await withPublicationFile(async file => {
      const f = fixture();
      const candidate = await runAmplificationHost(input, limits, options, bounds, f.ports, f.adapter);
      if (candidate.kind !== 'reply') throw new Error(candidate.reason);
      expect(withJournal(file, j => j.publish('p1', { ...candidate }, f.ports))).toBe('unproved-reply');
      f.setWindow(candidate.tokens - 1);
      expect(withJournal(file, j => j.publish('p1', candidate, f.ports))).toBe('reply-budget');
      expect(f.appended).toEqual([]);
      const fresh = fixture();
      const offer = await runAmplificationHost(input, limits, options, bounds, fresh.ports, fresh.adapter);
      expect(withJournal(file, j => j.publish('p1', offer, fresh.ports))).toBe('appended');
      expect(fresh.appended).toHaveLength(1);
    });
  });
});

async function managed(file: string, id: string, f: ReturnType<typeof fixture>, request = input,
  owner: AmplificationHostPorts & AmplificationReplyAppender = f.ports, sourcePlanDigest?: string) {
  const journal = openLocalAmplificationPublicationJournal(file);
  try { return await journal.runAndPublish(id, request, limits, options, bounds, owner, f.adapter, undefined, sourcePlanDigest); }
  finally { journal.close(); }
}

describe('local run-and-publish orchestration', () => {
  it('enforces a canary publication fence from a separately opened, unscoped caller', async () => {
    await withPublicationFile(async file => {
      const identity = { workspaceRoot: join(file, '..'), runId: input.runId };
      const { routeRevision, budgetDigest } = fingerprintAmplificationRoute(limits, options.extractOutput, options.reduceOutput)!;
      const scopeDigest = 'c'.repeat(64);
      const f = fixture(undefined, true), request = { ...input, snapshotId: '1'.repeat(40) }, sourcePlanDigest = 'e'.repeat(64);
      f.manifest.snapshotId = request.snapshotId;
      const scope = { publicationId: 'approved', receiverId: f.ports.publicationReceiverId!, snapshotId: request.snapshotId, sourcePlanDigest };
      withJournal(file, db => {
        expect(db.canFenceCanary()).toBe(true);
        expect(db.pinNewRunMode(identity, 'superctx', 100, { routeRevision, budgetDigest })).toBe('pinned');
        expect(db.canaryScope(identity, scope, scopeDigest, 'pin')).toBe(true);
      });
      const denied = { status: 'publication-state-unproved' };
      const drifted = { ...denied, reason: 'canary-route-budget-unproved' };
      const journal = openLocalAmplificationPublicationJournal(file);
      try {
        const invoke = (policy: typeof limits, settings = options) => journal.runAndPublish('approved', request, policy, settings,
          bounds, f.ports, f.adapter, undefined, sourcePlanDigest);
        expect(await invoke({ ...limits, total: limits.total + 1 })).toEqual(drifted);
        expect(await invoke(limits, { ...options, extractOutput: options.extractOutput - 1 })).toEqual(drifted);
        expect(await invoke({ ...limits, routeRevision: 'another-route' })).toEqual(drifted);
        expect(journal.readRunBudget(identity)).toMatchObject({ charged: 0 });
      } finally { journal.close(); }
      expect(await managed(file, 'wrong-publication', f, request, f.ports, sourcePlanDigest)).toEqual(denied);
      expect(await managed(file, 'approved', f, request)).toEqual(denied);
      expect(await managed(file, 'approved', f, request, f.ports, 'f'.repeat(64))).toEqual(denied);
      expect(await managed(file, 'approved', f, { ...request, snapshotId: '2'.repeat(40) }, f.ports, sourcePlanDigest)).toEqual(denied);
      expect(await managed(file, 'approved', f, request, { ...f.ports, publicationReceiverId: 'wrong-receiver' }, sourcePlanDigest)).toEqual(denied);
      expect(f.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0 });
      const caps = { routeRevision, input: 9, output: 1, extraReasoning: 0 };
      const binding = { publicationId: 'approved', imageDigest: 'd'.repeat(64) };
      withJournal(file, db => {
        const before = db.readRunBudget(identity);
        expect(db.reserveRunTokens(identity, 10, { ...binding, publicationId: 'wrong-publication' }, caps)).toBeNull();
        expect(db.reserveRunTokens(identity, 10, binding, caps)).toBeNull();
        expect(db.readRunBudget(identity)).toEqual(before);
        expect(db.listPublicationRequestBudgets(identity, 'approved')?.reservations).toEqual([]);
      });
      let reservation: string | null = null;
      const competing = { ...binding, imageDigest: 'f'.repeat(64) };
      const owner = { ...f.ports, async authorize(...args: Parameters<typeof f.ports.authorize>) {
        const first = withJournal(file, db => db.reserveRunTokens(identity, 10, binding, caps));
        expect(first).toBeTruthy();
        withJournal(file, db => {
          const before = db.readRunBudget(identity);
          expect(before).toMatchObject({ held: 10, settled: 0 });
          expect(db.reserveRunTokens(identity, 10, competing, caps)).toBeNull();
          expect(db.readRunBudget(identity)).toEqual(before);
          expect(db.settleRunTokens(identity, first!, binding, 4)).toBe(true);
        });
        reservation = withJournal(file, db => db.reserveRunTokens(identity, 10, competing, caps));
        expect(reservation).toBeTruthy();
        return f.ports.authorize(...args);
      } };
      expect(await managed(file, 'approved', f, request, owner, sourcePlanDigest)).toEqual({ status: 'appended' });
      withJournal(file, db => {
        const before = db.readRunBudget(identity);
        expect(db.reserveRunTokens(identity, 10, binding, caps)).toBeNull();
        expect(db.readRunBudget(identity)).toEqual(before);
        expect(db.settleRunTokens(identity, reservation!, competing, 5)).toBe(true);
        expect(db.readRunBudget(identity)).toMatchObject({ charged: 9, held: 0, settled: 9 });
      });
      expect(await managed(file, 'approved', f, request, f.ports, sourcePlanDigest)).toEqual({ status: 'historical' });
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 0 });
    });
  });
  it.each(['missing-usage', 'synthetic-reservation', 'wrong-request-digest', 'synthetic-settlement'] as const)(
    'keeps canary dispatch and settlement authoritative: %s', async mode => {
    await withPublicationFile(async file => {
      const f = fixture(undefined, mode !== 'missing-usage'), request = { ...input, snapshotId: '1'.repeat(40) }, sourcePlanDigest = 'e'.repeat(64);
      f.manifest.snapshotId = request.snapshotId;
      const identity = { workspaceRoot: join(file, '..'), runId: request.runId };
      const publicationId = 'metered-only';
      let binding: { publicationId: string; imageDigest: string } | undefined;
      const caps = fingerprintAmplificationRoute(limits, options.extractOutput, options.reduceOutput)!;
      withJournal(file, db => {
        expect(db.pinNewRunMode(identity, 'superctx', 2000, caps)).toBe('pinned');
        expect(db.canaryScope(identity, { publicationId, receiverId: f.ports.publicationReceiverId!, snapshotId: request.snapshotId,
          sourcePlanDigest }, 'c'.repeat(64), 'pin')).toBe(true);
      });
      let reservation: string | null = null;
      const adapter: AmplificationAdapter<unknown> = { ...f.adapter, runLedger: {
        reserve(budget, image) {
          if (mode === 'synthetic-reservation') return { reservationId: 'nonexistent-reservation', settle: () => true };
          const actual = { publicationId, imageDigest: amplificationLedgerImageDigest(image) };
          binding = actual;
          const id = withJournal(file, db => db.reserveRunTokens(identity, budget.reservedTokens, actual, {
            routeRevision: image.routeRevision, input: budget.guardedInput, output: image.maxOutput, extraReasoning: 0,
            requestBudget: { requestDigest: mode === 'wrong-request-digest' ? 'e'.repeat(64) : amplificationRequestDigest(image),
              inputUpper: budget.inputUpperBound, inputGuard: budget.guardedInput - budget.inputUpperBound },
          }));
          reservation = id;
          return id ? { reservationId: id, settle: () => true } : null;
        },
      } };
      expect(await managed(file, publicationId, { ...f, adapter }, request, f.ports, sourcePlanDigest)).toEqual({ status: 'appended' });
      const sent = mode === 'missing-usage' || mode === 'synthetic-settlement';
      const reason = mode === 'missing-usage' ? 'dispatch-usage-unproved' : 'shared-run-budget-unproved';
      expect(JSON.parse(f.appended[0]!)).toMatchObject({ status: 'blocked', reason, calls: sent ? 1 : 0, settledTokens: 0 });
      expect(JSON.parse(f.appended[0]!)).not.toHaveProperty('summary');
      withJournal(file, db => {
        if (mode === 'synthetic-reservation') return expect(db.readRunBudget(identity)).toMatchObject({ held: 0, settled: 0 });
        expect(reservation).toBeTruthy();
        expect(db.readRunBudget(identity)?.held).toBeGreaterThan(0);
        expect(db.settleRunTokens(identity, reservation!, binding!, 10)).toBe(true);
        expect(db.readRunBudget(identity)).toMatchObject({ held: 0, settled: 10 });
      });
      expect(await managed(file, publicationId, { ...f, adapter }, request, f.ports, sourcePlanDigest)).toEqual({ status: 'historical' });
      expect(f.counters().sends).toBe(sent ? 1 : 0);
      expect(f.appended).toHaveLength(1);
    });
  });
  it('does not treat the same publication ID with a different objective as a replay', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), fresh = fixture();
      const publish = async (objective: string, owner: ReturnType<typeof fixture>) => {
        const journal = openLocalAmplificationPublicationJournal(file);
        try { return await journal.runAndPublish('task-1', input, limits, { ...options, objective }, bounds, owner.ports, owner.adapter); }
        finally { journal.close(); }
      };
      expect(await publish('找出风险', f)).toEqual({ status: 'appended' });
      expect(await publish('提取例外', fresh)).toEqual({ status: 'publication-conflict' });
      expect(await publish('找出风险', fresh)).toEqual({ status: 'historical' });
      expect(fresh.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0 });
    });
  });
  it('reads a confirmed invocation after reopen without authorizing, reading, or running it again', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), restarted = fixture();
      expect(await managed(file, 'stable-1', f)).toEqual({ status: 'appended' });
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1 });
      expect(f.appended).toHaveLength(1);
      expect(await managed(file, 'stable-1', restarted)).toEqual({ status: 'historical' });
      expect(await managed(file, 'stable-1', restarted, { ...input, snapshotId: 's2' })).toEqual({ status: 'publication-conflict' });
      expect(restarted.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0 });
      expect(restarted.appended).toEqual([]);
      expect(await managed(file, 'stable-2', restarted)).toEqual({ status: 'appended' });
      expect(restarted.counters().sends).toBe(1);
    });
  });

  it('claims the execution before authorization; a competing connection cannot bypass it via direct publish', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), competitor = fixture(), direct = fixture();
      const alreadyAdmitted = await runAmplificationHost(input, limits, options, bounds, direct.ports, direct.adapter);
      const owner = { ...f.ports, async authorize(...args: Parameters<AmplificationHostPorts['authorize']>) {
        expect(await managed(file, 'stable-1', competitor)).toEqual({ status: 'invocation-outcome-unknown' });
        expect(withJournal(file, j => j.publish('stable-1', alreadyAdmitted, direct.ports))).toBe('publication-conflict');
        return f.ports.authorize(...args);
      } };
      expect(await managed(file, 'stable-1', f, input, owner)).toEqual({ status: 'appended' });
      expect(competitor.counters()).toMatchObject({ authored: 0, sends: 0 });
      expect(direct.appended).toEqual([]);
      expect(f.appended).toHaveLength(1);
      expect(withJournal(file, j => j.publish('direct-id', alreadyAdmitted, direct.ports))).toBe('appended');
      expect(await managed(file, 'direct-id', competitor)).toEqual({ status: 'publication-conflict' });
      expect(competitor.counters().sends).toBe(0);
    });
  });

  it('does not rerun a pending invocation after an uncertain append or a paused reply', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), restart = fixture();
      const owner: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports, appendReplyIfCurrent(reply, signal) {
        expect(f.ports.appendReplyIfCurrent(reply, signal)).toBe('appended');
        throw new Error('lost after append');
      } };
      expect(await managed(file, 'unknown', f, input, owner)).toEqual({ status: 'append-outcome-unknown' });
      expect(await managed(file, 'unknown', restart)).toEqual({ status: 'invocation-outcome-unknown' });
      expect(f.appended).toHaveLength(1);
      expect(restart.counters().sends).toBe(0);
      const tight = fixture(); tight.setWindow(1);
      expect(await managed(file, 'paused', tight)).toEqual({ status: 'result-paused', reason: 'reply-budget' });
      expect(await managed(file, 'paused', restart)).toEqual({ status: 'invocation-outcome-unknown' });
      expect(restart.counters().authored).toBe(0);
    });
  });
});

async function reconcile(file: string, id: string,
  authority: Parameters<ReturnType<typeof openLocalAmplificationPublicationJournal>['reconcile']>[1]) {
  const journal = openLocalAmplificationPublicationJournal(file);
  try { return await journal.reconcile(id, authority); } finally { journal.close(); }
}

describe('local publication reconciliation', () => {
  it('confirms a real append after its acknowledgement is lost, without rerunning or appending', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), restarted = fixture();
      type Binding = NonNullable<Parameters<AmplificationReplyAppender['appendReplyIfCurrent']>[2]>;
      const persisted = new Map<string, Binding>();
      const owner: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
        appendReplyIfCurrent(reply, signal, binding) {
          expect(binding).toMatchObject({ publicationId: 'p1', receiverId: f.ports.publicationReceiverId });
          expect(f.ports.appendReplyIfCurrent(reply, signal)).toBe('appended');
          persisted.set(binding!.publicationId, binding!);
          throw new Error('ack lost');
        },
      };
      expect(await managed(file, 'p1', f, input, owner)).toEqual({ status: 'append-outcome-unknown' });
      const authority = { receiverId: f.ports.publicationReceiverId, async readOutcome(binding: Binding) {
        const record = persisted.get(binding.publicationId);
        return record ? { ...record, outcome: 'appended' as const } : null;
      } };
      expect(await reconcile(file, 'p1', authority)).toBe('historical');
      expect(await managed(file, 'p1', restarted)).toEqual({ status: 'historical' });
      expect(await reconcile(file, 'p1', { ...authority, readOutcome: async () => { throw new Error('should not read'); } }))
        .toBe('historical');
      expect(f.appended).toHaveLength(1);
      expect(restarted.counters()).toMatchObject({ authored: 0, sends: 0 });
      expect(restarted.appended).toEqual([]);
    });
  });

  it('distinguishes a sealed negative from a read miss and never rearms the ID', async () => {
    await withPublicationFile(async file => {
      const f = fixture(), restart = fixture();
      const sealed = new Set<string>();
      const owner: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
        appendReplyIfCurrent(_reply, _signal, binding) {
          if (sealed.has(binding!.publicationId)) return 'not-written';
          throw new Error('recipient not yet inspectable');
        },
      };
      expect(await managed(file, 'p1', f, input, owner)).toEqual({ status: 'append-outcome-unknown' });
      const receiverId = f.ports.publicationReceiverId;
      expect(await reconcile(file, 'p1', { receiverId, readOutcome: async () => null })).toBe('append-outcome-unknown');
      expect(await reconcile(file, 'p1', { receiverId: 'another-inbox', readOutcome: async () => {
        throw new Error('wrong receiver should not read');
      } })).toBe('publication-state-unproved');
      expect(await reconcile(file, 'p1', { receiverId, readOutcome: async binding => ({
        ...binding, imageDigest: 'other-image', outcome: 'sealed-not-written',
      }) })).toBe('append-outcome-unknown');
      expect(await managed(file, 'p1', restart)).toEqual({ status: 'invocation-outcome-unknown' });
      sealed.add('p1');
      expect(await reconcile(file, 'p1', { receiverId, readOutcome: async binding => sealed.has(binding.publicationId)
        ? { ...binding, outcome: 'sealed-not-written' } : null })).toBe('publication-not-appended');
      expect(await managed(file, 'p1', restart)).toEqual({ status: 'publication-not-appended' });
      expect(f.appended).toHaveLength(0);
      expect(restart.counters()).toMatchObject({ authored: 0, sends: 0 });
    });
  });

  it('does not ask the receiver to prove absence for a pending invocation with no reply binding', async () => {
    await withPublicationFile(async file => {
      const f = fixture(); f.setWindow(1);
      expect(await managed(file, 'p1', f)).toMatchObject({ status: 'result-paused' });
      let reads = 0;
      expect(await reconcile(file, 'p1', { receiverId: f.ports.publicationReceiverId,
        async readOutcome() { reads++; return null; },
      })).toBe('publication-state-unproved');
      expect(reads).toBe(0);
    });
  });
});

const inboxInit = { receiverId: 'local-inbox-1', revision: 'conversation/local-1', remaining: 8192 };
function makeInboxPath(journalFile: string) {
  const file = join(journalFile, '..', 'inbox.sqlite');
  initializeLocalAmplificationInbox(file, inboxInit);
  return file;
}

describe('SQLite-owned local reply inbox', () => {
  it('recovers a committed append and budget debit after acknowledgement loss and reopening both databases', async () => {
    await withPublicationFile(async journalFile => {
      const file = makeInboxPath(journalFile);
      const f = fixture(), inbox = openLocalAmplificationInbox(file, f.ports);
      type Binding = NonNullable<Parameters<AmplificationReplyAppender['appendReplyIfCurrent']>[2]>;
      let binding: Binding | undefined;
      let finalWire = '', cost = 0;
      try {
        const owner = { ...inbox, appendReplyIfCurrent(reply: Parameters<AmplificationReplyAppender['appendReplyIfCurrent']>[0],
          signal?: AbortSignal, key?: Binding) {
          expect(inbox.appendReplyIfCurrent.call(this, reply, signal, key)).toBe('appended');
          binding = key; finalWire = reply.wire; cost = reply.tokens;
          throw new Error('lost after receiver committed');
        } };
        expect(await managed(journalFile, 'p1', f, input, owner)).toEqual({ status: 'append-outcome-unknown' });
      } finally { inbox.close(); }
      const fresh = fixture(), reopened = openLocalAmplificationInbox(file, fresh.ports);
      try {
        expect(await reconcile(journalFile, 'p1', reopened)).toBe('historical');
        expect(await managed(journalFile, 'p1', fresh, input, reopened)).toEqual({ status: 'historical' });
        expect(reopened.sealPublication(binding!)).toEqual({ ...binding, outcome: 'appended' });
        expect(reopened.readReplyWindow()?.remaining).toBe(inboxInit.remaining - cost);
        expect(fresh.counters()).toMatchObject({ authored: 0, sends: 0 });
        const raw = new DatabaseSync(file, { readOnly: true });
        try { expect(raw.prepare('SELECT wire FROM amplification_inbox_publications').all()).toEqual([{ wire: finalWire }]); }
        finally { raw.close(); }
      } finally { reopened.close(); }
    });
  });

  it('only explicit sealing makes a negative receipt and blocks later writes from a second connection', async () => {
    await withPublicationFile(async journalFile => {
      const file = makeInboxPath(journalFile);
      const f = fixture(), inbox = openLocalAmplificationInbox(file, f.ports), sealer = openLocalAmplificationInbox(file, f.ports);
      try {
        const reply = await runAmplificationHost(input, limits, options, bounds, inbox, f.adapter);
        const binding = { receiverId: inbox.receiverId, publicationId: 'p1', imageDigest: amplificationPublicationDigest(reply, inbox)! };
        expect(await inbox.readOutcome(binding)).toBeNull();
        expect(sealer.sealPublication(binding)).toEqual({ ...binding, outcome: 'sealed-not-written' });
        expect(withJournal(journalFile, j => j.publish('p1', reply, inbox))).toBe('not-written');
        expect(await inbox.readOutcome(binding)).toMatchObject({ outcome: 'sealed-not-written' });
        expect(await inbox.readOutcome({ ...binding, imageDigest: '0'.repeat(64) })).toBeNull();
        expect(inbox.readReplyWindow()?.remaining).toBe(inboxInit.remaining);
      } finally { inbox.close(); sealer.close(); }
    });
  });

  it('does not double-spend a window shared by two independently opened inbox connections', async () => {
    await withPublicationFile(async journalFile => {
      const file = makeInboxPath(journalFile), f = fixture(), g = fixture();
      const a = openLocalAmplificationInbox(file, f.ports), b = openLocalAmplificationInbox(file, g.ports);
      try {
        const first = await runAmplificationHost(input, limits, options, bounds, a, f.adapter);
        const second = await runAmplificationHost(input, limits, options, bounds, b, g.adapter);
        if (first.kind !== 'reply' || second.kind !== 'reply') throw new Error('expected counted replies');
        const raw = new DatabaseSync(file);
        try { raw.prepare('UPDATE amplification_inbox_window SET remaining = ? WHERE singleton = 1').run(first.tokens); }
        finally { raw.close(); }
        expect(isAmplificationReplyCurrent(second, b)).toBe(true);
        expect(withJournal(journalFile, j => j.publish('p1', first, a))).toBe('appended');
        expect(withJournal(journalFile, j => j.publish('p2', second, b))).toBe('reply-budget');
        expect(b.readReplyWindow()?.remaining).toBe(0);
        expect(await b.readOutcome({ publicationId: 'p2', imageDigest: amplificationPublicationDigest(second, b)!,
          receiverId: b.receiverId })).toBeNull();
      } finally { a.close(); b.close(); }
    });
  });

  it('rolls back the window debit when insertion of the reply fails', async () => {
    await withPublicationFile(async journalFile => {
      const file = makeInboxPath(journalFile);
      const f = fixture(), inbox = openLocalAmplificationInbox(file, f.ports);
      try {
        const raw = new DatabaseSync(file);
        try { raw.exec('CREATE UNIQUE INDEX fixture_unique_wire ON amplification_inbox_publications(wire)'); }
        finally { raw.close(); }
        const first = await runAmplificationHost(input, limits, options, bounds, inbox, f.adapter);
        const second = await runAmplificationHost(input, limits, options, bounds, inbox, f.adapter);
        expect(withJournal(journalFile, j => j.publish('p1', first, inbox))).toBe('appended');
        const before = inbox.readReplyWindow();
        expect(withJournal(journalFile, j => j.publish('p2', second, inbox))).toBe('append-outcome-unknown');
        expect(inbox.readReplyWindow()).toEqual(before);
        expect(await inbox.readOutcome({ receiverId: inbox.receiverId, publicationId: 'p2',
          imageDigest: amplificationPublicationDigest(second, inbox)! })).toBeNull();
      } finally { inbox.close(); }
    });
  });
});

async function resume(file: string, id: string, owner: AmplificationHostPorts & AmplificationReplyAppender, currentScope = scope) {
  const journal = openLocalAmplificationPublicationJournal(file);
  try { return await journal.resumePublication(id, currentScope, bounds, owner); } finally { journal.close(); }
}

describe('saved reply resumption', () => {
  it('reoffers the exact saved wire after reopening the journal without reading sources or rerunning work', async () => {
    await withPublicationFile(async file => {
      const f = fixture();
      const owner: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
        async putArtifact(...args: Parameters<AmplificationHostPorts['putArtifact']>) {
          const wrote = await f.ports.putArtifact(...args);
          f.setWindow(1);
          return wrote;
        },
      };
      expect(await managed(file, 'saved-1', f, input, owner)).toEqual({ status: 'reply-budget' });
      expect(await managed(file, 'saved-1', f, input, owner)).toEqual({ status: 'result-ready' });
      const wire = f.measured.at(-1);
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1, writes: 1 });
      expect(await resume(file, 'saved-1', owner)).toEqual({ status: 'result-paused', reason: 'reply-budget' });
      f.setWindow(8192);
      expect(await resume(file, 'saved-1', owner)).toEqual({ status: 'appended' });
      expect(await resume(file, 'saved-1', owner)).toEqual({ status: 'historical' });
      expect(f.appended).toEqual([wire]);
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1, writes: 1, artifactReads: 2 });
    });
  });

  it('rejects a mismatched scope, changed meter revision, or corrupt artifact without appending', async () => {
    await withPublicationFile(async file => {
      const f = fixture();
      const refusing: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports, appendReplyIfCurrent: () => 'not-written' };
      expect(await managed(file, 'saved-1', f, input, refusing)).toEqual({ status: 'not-written' });
      expect(await resume(file, 'saved-1', f.ports, { ...scope, snapshotId: 's2' })).toEqual({ status: 'publication-conflict' });
      const changedWindow = { ...f.ports, readReplyWindow: () => ({ remaining: 8192, revision: 'conversation/local-2' }) };
      expect(await resume(file, 'saved-1', changedWindow)).toEqual({ status: 'result-paused', reason: 'reply-window-changed' });
      expect(f.counters().artifactReads).toBe(0);
      f.corrupt();
      expect(await resume(file, 'saved-1', f.ports)).toEqual({ status: 'result-artifact-unproved' });
      expect(f.appended).toEqual([]);
      expect(f.counters().sends).toBe(1);
    });
  });

  it('cannot resume a saved artifact when the prior append outcome is unknown', async () => {
    await withPublicationFile(async file => {
      const f = fixture();
      const uncertain: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports,
        appendReplyIfCurrent(reply, signal, publication) {
          expect(f.ports.appendReplyIfCurrent(reply, signal, publication)).toBe('appended');
          throw new Error('ack lost');
        },
      };
      expect(await managed(file, 'saved-1', f, input, uncertain)).toEqual({ status: 'append-outcome-unknown' });
      expect(await resume(file, 'saved-1', f.ports)).toEqual({ status: 'append-outcome-unknown' });
      expect(f.counters()).toMatchObject({ sends: 1, artifactReads: 0 });
      expect(f.appended).toHaveLength(1);
    });
  });

  it('rechecks the same image digest if the counter changes under a claimed identical revision', async () => {
    await withPublicationFile(async file => {
      const f = fixture();
      const refusing: AmplificationHostPorts & AmplificationReplyAppender = { ...f.ports, appendReplyIfCurrent: () => 'not-written' };
      expect(await managed(file, 'saved-1', f, input, refusing)).toEqual({ status: 'not-written' });
      const differentMeter = { ...f.ports, countReply: async (wire: string, revision: string) =>
        1 + await f.ports.countReply(wire, revision) };
      expect(await resume(file, 'saved-1', differentMeter)).toEqual({ status: 'publication-conflict' });
      expect(f.appended).toEqual([]);
      expect(await resume(file, 'saved-1', f.ports)).toEqual({ status: 'appended' });
    });
  });
});

describe('computed result resumption before reply admission', () => {
  function shrinkAfterCompute(f: ReturnType<typeof fixture>) {
    const send: AmplificationAdapter<unknown>['send'] = async (image, signal) => {
      const receipt = await f.adapter.send(image, signal);
      f.setWindow(1);
      return receipt;
    };
    return { ...f, adapter: { ...f.adapter, send } };
  }

  it('recovers from a window too small for any reply, with no second inference or source read', async () => {
    await withPublicationFile(async file => {
      const f = shrinkAfterCompute(fixture());
      expect(await managed(file, 'computed-1', f)).toEqual({ status: 'result-paused', reason: 'reply-budget' });
      expect(f.appended).toEqual([]);
      expect(f.counters()).toMatchObject({ reads: 1, sends: 1, writes: 1 });
      expect(await managed(file, 'computed-1', f)).toEqual({ status: 'result-ready' });
      expect(await resume(file, 'computed-1', f.ports)).toEqual({ status: 'result-paused', reason: 'reply-budget' });
      f.setWindow(8192);
      expect(await resume(file, 'computed-1', f.ports)).toEqual({ status: 'appended' });
      expect(await resume(file, 'computed-1', f.ports)).toEqual({ status: 'historical' });
      expect(f.appended.map(wire => JSON.parse(wire))).toEqual([expect.objectContaining({ status: 'complete', summary: '甲🧪乙' })]);
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1, writes: 2 });
    });
  });

  it('uses the existing result as the reference target when only a small reply fits', async () => {
    await withPublicationFile(async file => {
      const text = '🧪'.repeat(100), f = shrinkAfterCompute(fixture(Buffer.from(text)));
      expect(await managed(file, 'computed-1', f)).toMatchObject({ status: 'result-paused' });
      f.setWindow(320);
      expect(await resume(file, 'computed-1', f.ports)).toEqual({ status: 'appended' });
      expect(f.appended).toHaveLength(1);
      const logged = JSON.parse(f.appended[0]!);
      expect(logged).toMatchObject({ status: 'complete', artifact: expect.anything() });
      expect(logged.summary).toBeUndefined();
      expect(JSON.parse((await readAmplificationArtifact(scope, logged.artifact, bounds.maxArtifactBytes, f.ports))!))
        .toMatchObject({ status: 'complete', evidence: [{ text }] });
      expect(f.counters()).toMatchObject({ sends: 1, writes: 2 });
    });
  });

  it('lets only one reopened connection publish the computed result', async () => {
    await withPublicationFile(async file => {
      const f = shrinkAfterCompute(fixture());
      expect(await managed(file, 'computed-1', f)).toMatchObject({ status: 'result-paused' });
      f.setWindow(8192);
      const results = await Promise.all([resume(file, 'computed-1', f.ports), resume(file, 'computed-1', f.ports)]);
      expect(results.map(r => r.status).sort()).toEqual(['appended', 'historical']);
      expect(f.appended).toHaveLength(1);
      expect(f.counters().sends).toBe(1);
    });
  });

  it('fails closed on wrong scope, corruption, or an unacknowledged result checkpoint', async () => {
    await withPublicationFile(async file => {
      const f = shrinkAfterCompute(fixture());
      expect(await managed(file, 'computed-1', f)).toMatchObject({ status: 'result-paused' });
      f.setWindow(8192);
      expect(await resume(file, 'computed-1', f.ports, { ...scope, snapshotId: 's2' })).toEqual({ status: 'publication-conflict' });
      f.corrupt();
      expect(await resume(file, 'computed-1', f.ports)).toEqual({ status: 'result-artifact-unproved' });
      expect(f.appended).toEqual([]);
      const other = shrinkAfterCompute(fixture());
      const failing = { ...other.ports, putArtifact: async () => false };
      expect(await managed(file, 'unsaved', other, input, failing)).toEqual({ status: 'result-paused', reason: 'result-artifact-unproved' });
      expect(await resume(file, 'unsaved', failing)).toEqual({ status: 'invocation-outcome-unknown' });
      expect(other.counters().sends).toBe(1);
    });
  });
});

function setInboxRemaining(file: string, remaining: number) {
  const db = new DatabaseSync(file);
  try { db.prepare('UPDATE amplification_inbox_window SET remaining = ? WHERE singleton = 1').run(remaining); }
  finally { db.close(); }
}

describe('durable scoped amplification artifacts', () => {
  it('resumes from three reopened databases and fresh host ports without repeating compute', async () => {
    await withPublicationFile(async journal => {
      const inboxPath = makeInboxPath(journal), artifactsPath = join(journal, '..', 'artifacts.sqlite');
      initializeLocalAmplificationArtifacts(artifactsPath, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      const files = { journal, inbox: inboxPath, artifacts: artifactsPath };
      const authorized = { ...scope, receiverId: inboxInit.receiverId };
      const f = fixture(), first = createLocalAmplification(files, authorized, bounds, f.ports);
      const adapter = { ...f.adapter, async send(...args: Parameters<AmplificationAdapter<unknown>['send']>) {
        const result = await f.adapter.send(...args);
        setInboxRemaining(inboxPath, 1);
        return result;
      } };
      expect(await first.run('durable-1', input.sources, limits, options, adapter))
        .toEqual({ status: 'result-paused', reason: 'reply-budget' });
      expect(f.counters()).toMatchObject({ reads: 1, sends: 1, writes: 0, artifactReads: 0 });

      setInboxRemaining(inboxPath, inboxInit.remaining);
      const fresh = fixture(), second = createLocalAmplification(files, authorized, bounds, fresh.ports);
      expect(await second.resume('durable-1')).toEqual({ status: 'appended' });
      expect(await second.resume('durable-1')).toEqual({ status: 'historical' });
      expect(await second.run('durable-1', input.sources, limits, options, fresh.adapter)).toEqual({ status: 'historical' });
      expect(await second.reconcile('durable-1')).toEqual({ status: 'historical' });
      const published = await second.readPublished('durable-1');
      expect(published.status).toBe('published');
      if (published.status !== 'published') throw new Error('expected verified published wire');
      expect(JSON.parse(published.wire)).toMatchObject({ ...scope, status: 'complete', evidence: [{ text: '甲🧪乙' }] });
      expect(await second.readPublished('missing')).toEqual({ status: 'published-result-unproved' });
      expect(await second.readPublishedArtifact('durable-1')).toEqual({ status: 'no-published-artifact' });
      const neighboring = createLocalAmplification(files, { ...authorized, snapshotId: 's2' }, bounds, fresh.ports);
      expect(await neighboring.resume('durable-1')).toEqual({ status: 'publication-conflict' });
      expect(await neighboring.reconcile('durable-1')).toEqual({ status: 'publication-state-unproved' });
      expect(await neighboring.readPublished('durable-1')).toEqual({ status: 'published-result-unproved' });
      expect(fresh.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0, writes: 0, artifactReads: 0 });
      const db = new DatabaseSync(inboxPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT wire FROM amplification_inbox_publications').all();
        expect(rows).toHaveLength(1);
        expect(JSON.parse(String(rows[0]?.wire))).toMatchObject({ ...scope, status: 'complete', evidence: [{ text: '甲🧪乙' }] });
      } finally { db.close(); }
    });
  });

  it('reads only the artifact named by a confirmed reference, under the separate artifact limit', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      setInboxRemaining(files.inbox, 320);
      const text = '🧪'.repeat(100), f = fixture(Buffer.from(text));
      const authorized = { ...scope, receiverId: inboxInit.receiverId };
      const local = createLocalAmplification(files, authorized, bounds, f.ports);
      expect(await local.run('p1', input.sources, limits, options, f.adapter)).toEqual({ status: 'appended' });
      const published = await local.readPublished('p1');
      if (published.status !== 'published') throw new Error('expected published reference');
      const { artifact, summary } = JSON.parse(published.wire);
      expect(summary).toBeUndefined();
      const fresh = fixture();
      const read = (maxArtifactBytes: number) => createLocalAmplification(files, authorized,
        { ...bounds, maxArtifactBytes }, fresh.ports).readPublishedArtifact('p1');
      const actual = await read(artifact.bytes);
      if (actual.status !== 'published-artifact') throw new Error(`expected verified artifact, got ${actual.status}`);
      expect(JSON.parse(actual.wire)).toMatchObject({ ...scope, status: 'complete', evidence: [{ text }] });
      expect(await read(artifact.bytes - 1)).toEqual({ status: 'published-artifact-unproved' });
      expect(await createLocalAmplification(files, { ...authorized, snapshotId: 's2' }, bounds, fresh.ports)
        .readPublishedArtifact('p1')).toEqual({ status: 'published-result-unproved' });
      const sender = new DatabaseSync(files.journal);
      try { sender.prepare("UPDATE amplification_publications SET state = 'pending' WHERE publication_id = ?").run('p1'); }
      finally { sender.close(); }
      expect(await read(8192)).toEqual({ status: 'published-result-unproved' });
      expect(await local.reconcile('p1')).toEqual({ status: 'historical' });
      const db = new DatabaseSync(files.artifacts);
      try { db.prepare('UPDATE amplification_artifacts SET body = ? WHERE digest = ?').run(Buffer.alloc(artifact.bytes), artifact.sha256); }
      finally { db.close(); }
      expect(await read(8192)).toEqual({ status: 'published-artifact-unproved' });
      expect(await local.readPublished('p1')).toEqual(published);
      expect(fresh.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0, writes: 0 });
      expect(fresh.measured).toEqual([]);
    });
  });

  it('will not disclose an unreconciled, oversized, or altered inbox record', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      const f = fixture();
      const authorized = { ...scope, receiverId: inboxInit.receiverId };
      const local = createLocalAmplification(files, authorized, bounds, f.ports);
      expect(await local.run('p1', input.sources, limits, options, f.adapter)).toEqual({ status: 'appended' });
      const sender = new DatabaseSync(files.journal);
      try { sender.prepare("UPDATE amplification_publications SET state = 'pending' WHERE publication_id = ?").run('p1'); }
      finally { sender.close(); }
      expect(await local.readPublished('p1')).toEqual({ status: 'published-result-unproved' });
      expect(await local.reconcile('p1')).toEqual({ status: 'historical' });
      const actual = await local.readPublished('p1');
      if (actual.status !== 'published') throw new Error('expected verified published wire');
      const bytes = Buffer.byteLength(actual.wire, 'utf8');
      expect(await createLocalAmplification(files, authorized, { ...bounds, maxReplyBytes: bytes }, f.ports).readPublished('p1'))
        .toEqual(actual);
      expect(await createLocalAmplification(files, authorized, { ...bounds, maxReplyBytes: bytes - 1 }, f.ports).readPublished('p1'))
        .toEqual({ status: 'published-result-unproved' });
      const db = new DatabaseSync(files.inbox);
      try {
        const tampered = actual.wire.replace('甲', '假');
        expect(Buffer.byteLength(tampered, 'utf8')).toBe(bytes);
        db.prepare('UPDATE amplification_inbox_publications SET wire = ? WHERE publication_id = ?').run(tampered, 'p1');
        expect(await local.readPublished('p1')).toEqual({ status: 'published-result-unproved' });
        db.prepare('UPDATE amplification_inbox_publications SET wire = ?, reply_tokens = reply_tokens + 1 WHERE publication_id = ?')
          .run(actual.wire, 'p1');
        expect(await local.readPublished('p1')).toEqual({ status: 'published-result-unproved' });
      } finally { db.close(); }
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1 });
    });
  });

  it('fails before source access if a dedicated store or the authorized receiver is unavailable', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      const f = fixture();
      const authorized = { ...scope, receiverId: inboxInit.receiverId };
      expect(await createLocalAmplification(files, authorized, bounds, f.ports).run('p1', input.sources, limits, options, f.adapter))
        .toEqual({ status: 'local-storage-unavailable' });
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      expect(await createLocalAmplification(files, { ...authorized, receiverId: 'other-inbox' }, bounds, f.ports)
        .run('p1', input.sources, limits, options, f.adapter)).toEqual({ status: 'receiver-mismatch' });
      expect(f.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0 });
      expect(await createLocalAmplification(files, authorized, bounds, f.ports).run('p1', input.sources, limits, options, f.adapter))
        .toEqual({ status: 'appended' });
    });
  });

  it('enforces shared capacity across connections, permits verified replay and isolates snapshots', async () => {
    await withPublicationFile(async journal => {
      const path = join(journal, '..', 'artifacts.sqlite');
      const body = JSON.stringify({ ...scope, text: '🧪' });
      const makeRef = (wire: string, target = scope) => {
        const bytes = Buffer.from(wire), sha256 = sha(bytes);
        return { ...target, key: sha256, sha256, bytes: bytes.length };
      };
      const ref = makeRef(body), cap = ref.bytes;
      expect(() => openLocalAmplificationArtifacts(path, scope)).toThrow('artifact-store-unavailable');
      initializeLocalAmplificationArtifacts(path, { maxArtifactBytes: cap, maxStoredBytes: cap });
      const a = openLocalAmplificationArtifacts(path, scope), b = openLocalAmplificationArtifacts(path, scope);
      const other = { ...scope, snapshotId: 's2' }, isolated = openLocalAmplificationArtifacts(path, other);
      try {
        expect(await a.putArtifact(ref, body)).toBe(true);
        expect(await b.putArtifact(ref, body)).toBe(true);
        const competing = JSON.stringify({ ...scope, text: '🚀' });
        expect(await b.putArtifact(makeRef(competing), competing)).toBe(false);
        expect(await readAmplificationArtifact(scope, ref, cap, b)).toBe(body);
        expect(await readAmplificationArtifact(scope, ref, cap, isolated)).toBeNull();
        expect(await isolated.putArtifact({ ...ref, ...other }, body)).toBe(false);
        expect(await readAmplificationArtifact(other, { ...ref, ...other }, cap, isolated)).toBeNull();
        const db = new DatabaseSync(path);
        try { db.prepare('UPDATE amplification_artifacts SET body = ?').run(Buffer.alloc(cap)); }
        finally { db.close(); }
        expect(await readAmplificationArtifact(scope, ref, cap, a)).toBeNull();
        expect(await a.putArtifact(ref, body)).toBe(false);
      } finally { a.close(); b.close(); isolated.close(); }
    });
  });
});

describe('local amplification tool boundary', () => {
  it('rejects out-of-schema fields and paths before calling the grant resolver', async () => {
    let resolutions = 0;
    const tool = createLocalAmplificationTool(async () => { resolutions++; return null; });
    for (const raw of [null, { op: 'run', publicationId: 'p1', sources: ['../secret'] },
      { op: 'run', publicationId: 'p1', sources: ['a', 'a'] }, { op: 'run', publicationId: 'p1', sources: Array(1) },
      { op: 'run', publicationId: 'p1', sources: Array(257).fill('a') },
      { op: 'run', publicationId: 'p1', sources: ['a'], maxTotalTokens: 9999 },
      { op: 'resume', publicationId: 'p1', snapshotId: 's2' }, { op: 'reconcile', publicationId: 'p1', inbox: 'other.db' },
      { op: 'readPublishedArtifact', publicationId: 'p1' }]) {
      expect(await tool(raw)).toEqual({ status: 'invalid-tool-request' });
    }
    expect(resolutions).toBe(0);
  });

  it('uses fresh per-operation authorization, immutable IDs and a status-only reply', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      const f = fixture();
      const grant: LocalAmplificationGrant = { files, scope: { ...scope, receiverId: inboxInit.receiverId },
        bounds, content: f.ports, compute: { limits, options, adapter: f.adapter } };
      const raw = { op: 'run', publicationId: 'p1', sources: ['a'] };
      const visited: string[] = [];
      let allowed = false;
      const tool = createLocalAmplificationTool(async request => {
        visited.push(request.op);
        if (!allowed) return null;
        if (request.op === 'run') {
          expect(Object.isFrozen(request.sources)).toBe(true);
          raw.sources[0] = 'other';
          return grant;
        }
        return { ...grant, compute: undefined };
      });
      expect(await tool(raw)).toEqual({ status: 'tool-not-authorized' });
      expect(f.counters()).toMatchObject({ authored: 0, sends: 0 });
      allowed = true;
      expect(await tool(raw)).toEqual({ status: 'appended' });
      expect(await tool({ op: 'resume', publicationId: 'p1' })).toEqual({ status: 'historical' });
      expect(await tool({ op: 'reconcile', publicationId: 'p1' })).toEqual({ status: 'historical' });
      allowed = false;
      expect(await tool({ op: 'resume', publicationId: 'p1' })).toEqual({ status: 'tool-not-authorized' });
      expect(visited).toEqual(['run', 'run', 'resume', 'reconcile', 'resume']);
      expect(f.counters()).toMatchObject({ authored: 1, reads: 1, sends: 1 });
    });
  });

  it('does not dispatch after cancellation during grant resolution', async () => {
    const ctl = new AbortController();
    const tool = createLocalAmplificationTool(async () => { ctl.abort(); return null; });
    expect(await tool({ op: 'run', publicationId: 'p1', sources: ['a'] }, ctl.signal)).toEqual({ status: 'cancelled' });
  });
});

describe('T3 session-gated amplification tool', () => {
  const active = { runId: scope.runId, tier: 3 as const, workspaceRoot: '/fixture', latchedTools: [] };
  const run = (publicationId: string) => ({ op: 'run', publicationId, sources: ['a'] });
  const ultraMode = () => 'superctx' as const;
  const state = () => ({ ablated: false, sessionToRun: new Map([['root', active]]), resolveRootSession: () => 'root' });

  it('requires explicit authorization for old T3 and does not inherit permission into child sessions', async () => {
    const host = state();
    let asked = 0;
    const noGrant = async () => { asked++; return null; };
    expect(await createSessionAmplificationTool(host, 'child', ultraMode, noGrant)(run('p1'))).toEqual({ status: 'tool-not-authorized' });
    expect(asked).toBe(0);
    expect(await createSessionAmplificationTool(host, 'root', ultraMode, noGrant)(run('p1'))).toEqual({ status: 'tool-not-authorized' });
    host.ablated = true;
    expect(await createSessionAmplificationTool(host, 'root', ultraMode, noGrant)(run('p1'))).toEqual({ status: 'tool-not-authorized' });
    expect(asked).toBe(1);
  });

  it('does not use a grant issued before a binding replacement, even with the same run ID', async () => {
    const f = fixture(), host = state();
    const tool = createSessionAmplificationTool(host, 'root', ultraMode, async () => {
      host.sessionToRun.set('root', { ...active });
      return { scope: { ...scope, receiverId: inboxInit.receiverId }, files: { journal: '', inbox: '', artifacts: '' },
        bounds, content: f.ports, compute: { adapter: f.adapter, limits, options } };
    });
    expect(await tool(run('p1'))).toEqual({ status: 'tool-not-authorized' });
    expect(f.counters()).toMatchObject({ reads: 0, authored: 0, sends: 0 });
  });

  it('blocks sends after detachment during counting and blocks append after detachment during send', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      for (const detachAt of ['count', 'send'] as const) {
        const f = fixture(), host = state();
        const adapter: AmplificationAdapter<unknown> = { ...f.adapter,
          async countInput(...args) {
            if (detachAt === 'count') host.sessionToRun.delete('root');
            return await f.adapter.countInput(...args);
          },
          async send(...args) {
            const result = await f.adapter.send(...args);
            host.sessionToRun.delete('root');
            return result;
          },
        };
        const tool = createSessionAmplificationTool(host, 'root', ultraMode, async () => ({
          files, scope: { ...scope, receiverId: inboxInit.receiverId }, bounds,
          content: f.ports, compute: { adapter, limits, options },
        }));
        expect(await tool(run(detachAt))).toEqual({ status: 'not-written' });
        expect(f.counters().sends).toBe(detachAt === 'count' ? 0 : 1);
      }
      const db = new DatabaseSync(files.inbox, { readOnly: true });
      try { expect(db.prepare('SELECT wire FROM amplification_inbox_publications').all()).toEqual([]); }
      finally { db.close(); }
    });
  });
});

describe('persisted local T3 mode', () => {
  it('uses an immutable Run/workspace mode after reopening; only an explicit UltraCode pin enables the tool', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      const f = fixture();
      const binding = { runId: scope.runId, workspaceRoot: '/fixtures/r1', tier: 3 as const, latchedTools: [] };
      const plainBinding = { ...binding, runId: 'r-max' };
      const host = { ablated: false, sessionToRun: new Map([['root', binding]]), resolveRootSession: () => 'root' };
      let authorizations = 0;
      const request = { op: 'run', publicationId: 'p1', sources: ['a'] };
      const tool = createSessionAmplificationTool(host, 'root', identity => withJournal(journal, j => j.readRunMode(identity)),
        async () => {
          authorizations++;
          return { files, scope: { ...scope, receiverId: inboxInit.receiverId }, bounds, content: f.ports,
            compute: { adapter: f.adapter, limits, options } };
        });
      expect(await tool(request)).toEqual({ status: 'tool-not-authorized' }); // historic T3 without a pin
      expect(withJournal(journal, j => j.pinNewRunMode(plainBinding, 'ultracode'))).toBe('pinned');
      // A plain Run cannot silently upgrade itself to an amplified route.
      expect(withJournal(journal, j => j.pinNewRunMode(plainBinding, 'superctx', 50, { routeRevision: 'route-r1', budgetDigest: 'c'.repeat(64) })))
        .toBe('conflict');
      host.sessionToRun.set('root', plainBinding);
      expect(await tool(request)).toEqual({ status: 'tool-not-authorized' });
      expect(authorizations).toBe(0);
      expect(f.counters()).toMatchObject({ reads: 0, sends: 0 });

      expect(withJournal(journal, j => j.pinNewRunMode(binding, 'superctx', 5000,
        { routeRevision: 'route-r1', budgetDigest: 'c'.repeat(64) }))).toBe('pinned');
      expect(withJournal(journal, j => j.pinNewRunMode(binding, 'superctx', 5000,
        { routeRevision: 'route-r1', budgetDigest: 'c'.repeat(64) }))).toBe('pinned');
      const otherWorkspace = { ...binding, workspaceRoot: '/fixtures/other' };
      expect(withJournal(journal, j => j.pinNewRunMode(otherWorkspace, 'superctx'))).toBe('conflict');
      host.sessionToRun.set('root', otherWorkspace);
      expect(await tool(request)).toEqual({ status: 'tool-not-authorized' });
      host.sessionToRun.set('root', { ...binding });
      expect(await tool(request)).toEqual({ status: 'appended' });
      expect(authorizations).toBe(1);
      expect(f.counters()).toMatchObject({ reads: 1, sends: 1 });
    });
  });

  it('can read pre-mode journal history without implicitly granting or provisioning a mode', async () => {
    await withPublicationFile(async journal => {
      const f = fixture();
      expect(await managed(journal, 'old', f)).toEqual({ status: 'appended' });
      const db = new DatabaseSync(journal);
      try { db.exec('DROP TABLE amplification_run_modes'); } finally { db.close(); }
      const identity = { runId: scope.runId, workspaceRoot: '/fixture' };
      expect(withJournal(journal, j => j.readRunMode(identity))).toBeNull();
      expect(withJournal(journal, j => j.pinNewRunMode(identity, 'superctx'))).toBe('unproved');
      expect(await managed(journal, 'old', f)).toEqual({ status: 'historical' });
      expect(f.counters().sends).toBe(1);
    });
  });

  it('migrates a pre-rename journal by swapping both mode identifiers and never migrating twice', async () => {
    await withPublicationFile(async journal => {
      const identity = { runId: scope.runId, workspaceRoot: '/fixture' };
      expect(withJournal(journal, j => j.pinNewRunMode({ ...identity, runId: 'amplified' }, 'superctx', 100, {
        routeRevision: 'route-r1', budgetDigest: 'c'.repeat(64) }))).toBe('pinned');
      expect(withJournal(journal, j => j.pinNewRunMode({ ...identity, runId: 'plain' }, 'ultracode'))).toBe('pinned');
      const legacy = new DatabaseSync(journal);
      try {
        // A v1 journal: no version marker, legacy vocabulary, amplified row on 'ultracode'.
        legacy.exec('DROP TABLE amplification_run_modes;');
        legacy.exec(`CREATE TABLE amplification_run_modes (run_id TEXT NOT NULL PRIMARY KEY, workspace_root TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('maxcode', 'ultracode')), token_cap INTEGER CHECK (token_cap > 0),
          route_revision TEXT, route_budget_digest TEXT, charged INTEGER NOT NULL DEFAULT 0
          CHECK (charged >= 0 AND (token_cap IS NULL OR charged <= token_cap)));
          CREATE INDEX amplification_run_modes_workspace ON amplification_run_modes(workspace_root);
          CREATE TRIGGER amplification_run_modes_charge_guard BEFORE UPDATE OF charged ON amplification_run_modes
            WHEN NEW.charged < OLD.charged BEGIN SELECT RAISE(ABORT, 'charge-regression'); END;
          INSERT INTO amplification_run_modes VALUES ('amplified', '/fixture', 'ultracode', 100, 'route-r1', '${'c'.repeat(64)}', 0);
          INSERT INTO amplification_run_modes VALUES ('plain', '/fixture', 'maxcode', NULL, NULL, NULL, 0);
          PRAGMA user_version = 1;`);
      } finally { legacy.close(); }
      // Read-only opens refuse to rewrite a lagging journal.
      expect(() => openLocalAmplificationPublicationJournal(journal, true)).toThrow('publication-journal-migration-required');
      const rows = () => withJournal(journal, j => ({
        modes: [j.readRunMode({ runId: 'amplified', workspaceRoot: '/fixture' }), j.readRunMode({ runId: 'plain', workspaceRoot: '/fixture' })],
        route: j.readPinnedRoute({ runId: 'amplified', workspaceRoot: '/fixture' }),
      }));
      // The amplified route contract now rides on the new superctx identifier.
      expect(rows()).toEqual({ modes: ['superctx', 'ultracode'], route: { routeRevision: 'route-r1', budgetDigest: 'c'.repeat(64) } });
      const after = new DatabaseSync(journal, { readOnly: true });
      try {
        expect(after.prepare('PRAGMA user_version').get()?.user_version).toBe(LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION);
        const sql = String(after.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'amplification_run_modes'").get()?.sql);
        expect(sql).toContain("CHECK (mode IN ('ultracode', 'superctx'))");
        expect(after.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'amplification_run_modes' ORDER BY name").all())
          .toEqual([{ name: 'amplification_run_modes_workspace' }, { name: 'sqlite_autoindex_amplification_run_modes_1' }]);
        expect(after.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'amplification_run_modes'").get())
          .toEqual({ n: 1 });
        expect(after.prepare('SELECT run_id, mode FROM amplification_run_modes ORDER BY run_id').all())
          .toEqual([{ run_id: 'amplified', mode: 'superctx' }, { run_id: 'plain', mode: 'ultracode' }]);
      } finally { after.close(); }
      // Idempotent: reopening and re-initializing a migrated journal changes nothing.
      const migrated = rows();
      // Re-initializing a provisioned journal is refused, and re-opening is a no-op.
      expect(() => initializeLocalAmplificationPublicationJournal(journal)).toThrow();
      expect(rows()).toEqual(migrated);
      expect(withJournal(journal, j => j.pinNewRunMode({ ...identity, runId: 'fresher' }, 'superctx'))).toBe('pinned');
      expect(rows()).toEqual(migrated);
    });
  });

  it('migrates a provisioned but unversioned journal exactly once', async () => {
    await withPublicationFile(async journal => {
      const identity = { runId: 'plain', workspaceRoot: '/fixture' };
      const legacy = new DatabaseSync(journal);
      try {
        // A journal provisioned before the version marker, still on legacy vocabulary.
        legacy.exec(`DROP TABLE amplification_run_modes;
          CREATE TABLE amplification_run_modes (run_id TEXT NOT NULL PRIMARY KEY, workspace_root TEXT NOT NULL,
            mode TEXT NOT NULL CHECK (mode IN ('maxcode', 'ultracode')), token_cap INTEGER CHECK (token_cap > 0),
            route_revision TEXT, route_budget_digest TEXT, charged INTEGER NOT NULL DEFAULT 0);
          INSERT INTO amplification_run_modes(run_id, workspace_root, mode) VALUES ('plain', '/fixture', 'maxcode'),
            ('amplified', '/fixture', 'ultracode');`);
      } finally { legacy.close(); }
      expect(withJournal(journal, j => j.readRunMode(identity))).toBe('ultracode');
      expect(withJournal(journal, j => j.readRunMode({ ...identity, runId: 'amplified' }))).toBe('superctx');
      const check = new DatabaseSync(journal, { readOnly: true });
      try {
        expect(readLocalAmplificationPublicationSchemaVersion(check)).toBe(LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION);
        expect(check.prepare('SELECT run_id, mode FROM amplification_run_modes ORDER BY run_id').all())
          .toEqual([{ run_id: 'amplified', mode: 'superctx' }, { run_id: 'plain', mode: 'ultracode' }]);
      } finally { check.close(); }
    });
  });

  it('fails closed if reading the Run mode throws', async () => {
    const host = { ablated: false, sessionToRun: new Map([['root', {
      runId: scope.runId, workspaceRoot: '/fixture', tier: 3 as const, latchedTools: [],
    }]]), resolveRootSession: () => 'root' };
    let called = false;
    const tool = createSessionAmplificationTool(host, 'root', () => { throw new Error('mode store unavailable'); },
      async () => { called = true; return null; });
    expect(await tool({ op: 'resume', publicationId: 'p1' })).toEqual({ status: 'tool-not-authorized' });
    expect(called).toBe(false);
  });
});

it('feeds a staged command selection through a pinned mode into the local tool without touching live command registration', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture();
    const ultra = { runId: scope.runId, workspaceRoot: '/fixture', tier: 3 as const, latchedTools: [] };
    const standard = { ...ultra, runId: 'standard-run' };
    const state = { ablated: false, sessionToRun: new Map<string, typeof ultra>(), resolveRootSession: () => 'root' };
    let proved = 0;
    const command = createLocalT3Command({
      proveAmplificationReady: async () => { proved++; return true; },
      async startT3({ mode }) {
        const run = mode === 'ultracode' ? standard : ultra;
        if (withJournal(journal, j => j.pinNewRunMode(run, mode)) !== 'pinned') throw new Error('mode not pinned');
        state.sessionToRun.set('root', run);
        return run.runId;
      },
    });
    const tool = createSessionAmplificationTool(state, 'root', run => withJournal(journal, j => j.readRunMode(run)),
      async (_request, run) => ({ files, scope: { ...scope, runId: run.runId, receiverId: inboxInit.receiverId },
        bounds, content: f.ports, compute: { adapter: f.adapter, limits, options } }));
    const request = { op: 'run', publicationId: 'command-test', sources: input.sources };
    // Both compatibility spellings select the non-amplified T3.
    expect(await command('/berry marathon keep existing behavior')).toMatchObject({ kind: 'start-result', mode: 'ultracode' });
    // The non-amplified spellings never reach the route-readiness path.
    expect(proved).toBe(0);
    expect(await tool(request)).toEqual({ status: 'tool-not-authorized' });
    expect(f.counters().sends).toBe(0);
    expect(await command('/ultracode plain T3 sources')).toMatchObject({ kind: 'start-result', mode: 'ultracode' });
    expect(await command('/berry superctx process sources')).toMatchObject({ kind: 'start-result', mode: 'superctx' });
    expect(await command('/superctx amplify sources')).toMatchObject({ kind: 'start-result', mode: 'superctx' });
    expect(await tool(request)).toEqual({ status: 'appended' });
    expect(f.counters().sends).toBe(1);
  });
});

describe('published claim pages', () => {
  const paging = { ...options, responseFormat: 'claim-union/v1' as const, maxClaimPages: 3,
    maxShardChars: 2, maxSummaryChars: 2, maxCitations: 1 };
  const pageFixture = () => {
    const f = fixture(Buffer.from('甲乙丙丁戊己'));
    let sends = 0;
    const adapter: AmplificationAdapter<unknown> = { ...f.adapter, async send(image) {
      sends++;
      const work = JSON.parse(image.body);
      expect(work.stage).toBe('extract');
      return { image, stop: 'complete', value: { claims: [{ statement: work.text, citations: [work.span] }] } };
    } };
    return { ...f, adapter, sends: () => sends };
  };

  it('publishes a bounded reference and reads exactly one verified page after reopening', async () => {
    await withPublicationFile(async journal => {
      const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
      initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
      setInboxRemaining(files.inbox, 320);
      const f = pageFixture(), authorized = { ...scope, receiverId: inboxInit.receiverId };
      const local = createLocalAmplification(files, authorized, bounds, f.ports);
      expect(await local.run('p1', input.sources, limits, paging, f.adapter)).toEqual({ status: 'appended' });
      expect(await local.run('p1', input.sources, limits, { ...paging, maxClaimPages: 2 }, f.adapter))
        .toEqual({ status: 'publication-conflict' });
      const fresh = createLocalAmplification(files, authorized, bounds, f.ports);
      const publication = await fresh.readPublished('p1');
      if (publication.status !== 'published') throw new Error('expected published manifest reference');
      expect(publication.wire).not.toContain('甲乙');
      expect(JSON.parse(publication.wire)).toMatchObject({ status: 'complete', artifact: expect.anything() });
      const manifest = await fresh.readPublishedArtifact('p1');
      if (manifest.status !== 'published-artifact') throw new Error('expected manifest');
      const { claimPageRefs } = JSON.parse(manifest.wire);
      expect(claimPageRefs).toHaveLength(3);
      const measuredBeforeAudit = f.measured.length;
      expect(await fresh.verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-storage-verified', pages: 3 });
      const manifestBytes = Buffer.byteLength(manifest.wire, 'utf8'), receiptBytes = Buffer.byteLength(publication.wire, 'utf8');
      const auditBytes = receiptBytes + manifestBytes + claimPageRefs.reduce((sum: number, ref: { bytes: number }) => sum + ref.bytes, 0);
      const withBudget = (maxEvidenceAuditBytes: number) => createLocalAmplification(files, authorized, { ...bounds, maxEvidenceAuditBytes }, f.ports);
      for (const cap of [receiptBytes - 1, receiptBytes + manifestBytes - 1, auditBytes - 1]) {
        expect(await withBudget(cap).verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-audit-budget' });
      }
      expect(await withBudget(auditBytes).verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-storage-verified', pages: 3 });
      expect(await withBudget(1).readPublishedClaimPage('p1', 1)).toMatchObject({ status: 'published-claim-page' });
      const evidenceTool = createLocalAmplificationTool(async () => ({ files, scope: authorized, bounds,
        content: f.ports, allowEvidenceVerification: true }));
      expect(await evidenceTool({ op: 'verify-evidence', publicationId: 'p1' })).toEqual({ status: 'evidence-storage-verified' });
      const budgetedTool = createLocalAmplificationTool(async () => ({ files, scope: authorized,
        bounds: { ...bounds, maxEvidenceAuditBytes: auditBytes - 1 }, content: f.ports, allowEvidenceVerification: true }));
      expect(await budgetedTool({ op: 'verify-evidence', publicationId: 'p1' })).toEqual({ status: 'evidence-audit-budget' });
      expect(await evidenceTool({ op: 'publish-page', publicationId: 'implied-write', sourcePublicationId: 'p1', page: 1 }))
        .toEqual({ status: 'tool-not-authorized' });
      const cancelled = new AbortController();
      cancelled.abort();
      expect(await fresh.verifyPublishedEvidence('p1', cancelled.signal)).toEqual({ status: 'cancelled' });
      expect(f.measured).toHaveLength(measuredBeforeAudit);
      expect(manifest.wire).not.toContain('戊己');
      for (const [i, text] of ['甲乙', '丙丁', '戊己'].entries()) {
        const page = await fresh.readPublishedClaimPage('p1', i + 1);
        if (page.status !== 'published-claim-page') throw new Error(`expected page ${i + 1}`);
        expect(JSON.parse(page.wire)).toMatchObject({ ...scope, kind: 'claim-page/v1', page: i + 1, totalPages: 3,
          claims: [{ statement: text, citations: [{ id: 'a', start: i * 2, end: i * 2 + 2 }] }], evidence: [{ text }],
        });
      }
      expect(await fresh.readPublishedClaimPage('p1', 0)).toEqual({ status: 'published-claim-page-unproved' });
      expect(await fresh.readPublishedClaimPage('p1', 4)).toEqual({ status: 'published-claim-page-unproved' });
      const foreign = createLocalAmplification(files, { ...authorized, snapshotId: 'other' }, bounds, f.ports);
      expect(await foreign.readPublishedClaimPage('p1', 1)).toEqual({ status: 'published-result-unproved' });
      expect(await foreign.verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-storage-unproved' });
      expect(await foreign.publishClaimPage('p1', 1, 'foreign-page')).toEqual({ status: 'published-claim-page-unproved' });
      const original = await fresh.readPublishedClaimPage('p1', 1);
      if (original.status !== 'published-claim-page') throw new Error('expected first page');
      const delivery = JSON.stringify({ kind: 'claim-page-delivery/v1', sourcePublicationId: 'p1', page: JSON.parse(original.wire) });
      const tokens = Buffer.byteLength(delivery, 'utf8') + 10;
      expect(await fresh.publishClaimPage('p1', 1, 'p1')).toEqual({ status: 'invalid-publication-id' });
      setInboxRemaining(files.inbox, tokens - 1);
      expect(await fresh.publishClaimPage('p1', 1, 'delivered-page')).toEqual({ status: 'result-paused', reason: 'reply-budget' });
      setInboxRemaining(files.inbox, tokens);
      expect(await fresh.publishClaimPage('p1', 1, 'delivered-page')).toEqual({ status: 'appended' });
      const received = new DatabaseSync(files.inbox, { readOnly: true });
      try {
        expect(received.prepare('SELECT wire FROM amplification_inbox_publications WHERE publication_id = ?').all('delivered-page'))
          .toEqual([{ wire: delivery }]);
        expect(received.prepare('SELECT remaining FROM amplification_inbox_window').get()?.remaining).toBe(0);
        const measured = f.measured.length;
        expect(await fresh.publishClaimPage('p1', 1, 'delivered-page')).toEqual({ status: 'historical' });
        expect(f.measured).toHaveLength(measured);
        expect(await fresh.publishClaimPage('p1', 3, 'delivered-page')).toEqual({ status: 'publication-conflict' });
        expect(received.prepare('SELECT remaining FROM amplification_inbox_window').get()?.remaining).toBe(0);
      } finally { received.close(); }
      const sender = new DatabaseSync(files.journal);
      try { sender.prepare("UPDATE amplification_publications SET state = 'pending' WHERE publication_id = ?").run('delivered-page'); }
      finally { sender.close(); }
      expect(await fresh.publishClaimPage('p1', 1, 'delivered-page')).toEqual({ status: 'append-outcome-unknown' });
      expect(await fresh.reconcile('delivered-page')).toEqual({ status: 'historical' });
      expect(await fresh.publishClaimPage('p1', 1, 'delivered-page')).toEqual({ status: 'historical' });
      const session = { runId: scope.runId, workspaceRoot: '/fixture', tier: 3 as const, latchedTools: [] };
      let permit = false, grants = 0, mode: 'ultracode' | 'superctx' = 'ultracode';
      const publishThroughTool = createSessionAmplificationTool({
        ablated: false, sessionToRun: new Map([['root', session]]), resolveRootSession: () => 'root',
      }, 'root', () => mode, async request => {
        grants++;
        expect(Object.isFrozen(request)).toBe(true);
        expect(request).toEqual({ op: 'publish-page', sourcePublicationId: 'p1', publicationId: 'tool-page', page: 1 });
        return { files, scope: authorized, bounds, content: f.ports,
          ...(permit ? { allowPagePublication: true as const } : {}),
        };
      });
      const request = { op: 'publish-page', sourcePublicationId: 'p1', publicationId: 'tool-page', page: 1 };
      for (const malformed of [{ ...request, page: '1' }, { ...request, page: 0 }, { ...request, page: 33 },
        { ...request, sourcePublicationId: '../p1' }, { ...request, publicationId: 'p1' }, { ...request, artifact: claimPageRefs[0] },
        { ...request, wire: original.wire }, { ...request, receiverId: inboxInit.receiverId }]) {
        expect(await publishThroughTool(malformed)).toEqual({ status: 'invalid-tool-request' });
      }
      expect(await publishThroughTool(request)).toEqual({ status: 'tool-not-authorized' });
      expect(grants).toBe(0);
      mode = 'superctx';
      expect(await publishThroughTool(request)).toEqual({ status: 'tool-not-authorized' });
      permit = true;
      setInboxRemaining(files.inbox, tokens);
      expect(await publishThroughTool(request)).toEqual({ status: 'appended' });
      permit = false;
      expect(await publishThroughTool(request)).toEqual({ status: 'tool-not-authorized' });
      expect(grants).toBe(3);
      const db = new DatabaseSync(files.artifacts);
      try { db.prepare('UPDATE amplification_artifacts SET body = ? WHERE digest = ?')
        .run(Buffer.alloc(claimPageRefs[1].bytes), claimPageRefs[1].sha256); }
      finally { db.close(); }
      expect(await fresh.readPublishedClaimPage('p1', 2)).toEqual({ status: 'published-claim-page-unproved' });
      expect(await fresh.verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-storage-unproved' });
      expect(await withBudget(auditBytes - 1).verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-audit-budget' });
      expect(await withBudget(auditBytes).verifyPublishedEvidence('p1')).toEqual({ status: 'evidence-storage-unproved' });
      expect(await evidenceTool({ op: 'verify-evidence', publicationId: 'p1' })).toEqual({ status: 'evidence-storage-unproved' });
      expect(await fresh.publishClaimPage('p1', 2, 'corrupt-delivery')).toEqual({ status: 'published-claim-page-unproved' });
      const corrupt = new DatabaseSync(files.artifacts);
      try { corrupt.prepare('UPDATE amplification_artifacts SET body = ? WHERE digest = ?')
        .run(Buffer.alloc(claimPageRefs[0].bytes), claimPageRefs[0].sha256); }
      finally { corrupt.close(); }
      expect(await fresh.readPublishedClaimPage('p1', 1)).toEqual({ status: 'published-claim-page-unproved' });
      expect(await fresh.publishClaimPage('p1', 1, 'delivered-page')).toEqual({ status: 'historical' });
      expect((await fresh.readPublishedClaimPage('p1', 3)).status).toBe('published-claim-page');
      expect(f.sends()).toBe(3);
      expect(f.counters().reads).toBe(1);
    });
  });

  it('splits an oversized serialized union at exact UTF-8 page bytes without writing oversize pages', async () => {
    const optionsForBytes = { ...paging, maxSummaryChars: 16, maxCitations: 3 };
    const span = { id: 'a', start: 0, end: 2 }, text = '甲乙';
    const exact = Buffer.byteLength(JSON.stringify({ ...scope, kind: 'claim-page/v1', page: 1, totalPages: 3,
      claims: [{ statement: text, citations: [span] }], evidence: [{ ...span, text }],
    }), 'utf8');
    const f = pageFixture();
    const result = parse(await runAmplificationHost(input, limits, optionsForBytes,
      { ...bounds, maxArtifactBytes: exact }, f.ports, f.adapter));
    expect(result).toMatchObject({ status: 'complete', claimPageRefs: [{ bytes: exact }, { bytes: exact }, { bytes: exact }] });
    expect(result.claims).toBeUndefined();
    expect(f.counters().writes).toBe(3);
    const smaller = pageFixture();
    const rejected = parse(await runAmplificationHost(input, limits, optionsForBytes,
      { ...bounds, maxArtifactBytes: exact - 1 }, smaller.ports, smaller.adapter));
    expect(rejected).toMatchObject({ status: 'partial', reason: 'claim-page-byte-budget', covered: expect.any(Array) });
    expect(rejected.claimPageRefs).toBeUndefined();
    expect(smaller.counters().writes).toBe(0);
    expect(smaller.sends()).toBe(3);
    const two = pageFixture();
    const capped = parse(await runAmplificationHost(input, limits, { ...optionsForBytes, maxClaimPages: 2 },
      { ...bounds, maxArtifactBytes: exact }, two.ports, two.adapter));
    expect(capped).toMatchObject({ status: 'partial', reason: 'claim-page-byte-budget' });
    expect(two.counters().writes).toBe(0);
  });

  it('does not publish a partial page list when the quota or a page write fails', async () => {
    for (const failWrite of [false, true]) {
      const f = pageFixture();
      let writes = 0;
      const ports = { ...f.ports, async putArtifact() { return ++writes !== 2; } };
      const result = parse(await runAmplificationHost(input, limits,
        failWrite ? paging : { ...paging, maxClaimPages: 2 }, bounds, ports, f.adapter));
      expect(result).toMatchObject({ status: 'partial', extractionCoverage: 'complete',
        reason: failWrite ? 'claim-page-artifact-unproved' : 'claim-union-budget' });
      expect(result.claimPageRefs).toBeUndefined();
      expect(result.claimPages).toBeUndefined();
      expect(result.covered).toHaveLength(3);
      expect(writes).toBe(failWrite ? 2 : 0);
    }
  });
});

it('publishes verified prefix pages on exhaustion and carries the partial marker into later delivery', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture(Buffer.from('甲乙丙丁戊己'));
    let calls = 0;
    const adapter: AmplificationAdapter<unknown> = { ...f.adapter, async send(image) {
      calls++;
      const work = JSON.parse(image.body);
      return { image, stop: 'complete', value: { claims: [{ statement: work.text, citations: [work.span] }] } };
    } };
    const local = createLocalAmplification(files, { ...scope, receiverId: inboxInit.receiverId }, bounds, f.ports);
    const policy = { ...options, responseFormat: 'claim-union/v1' as const, maxClaimPages: 2,
      maxShardChars: 2, maxSummaryChars: 2, maxCitations: 1, maxCalls: 2 };
    expect(await local.run('partial', input.sources, limits, policy, adapter)).toEqual({ status: 'appended' });
    const published = await local.readPublished('partial');
    if (published.status !== 'published') throw new Error('missing partial manifest');
    expect(JSON.parse(published.wire)).toMatchObject({ status: 'partial', reason: 'call-budget',
      covered: [{ id: 'a', start: 0, end: 2 }, { id: 'a', start: 2, end: 4 }],
      uncovered: [{ id: 'a', start: 4, end: 6 }], claimPageRefs: [expect.anything(), expect.anything()],
    });
    expect(published.wire).not.toContain('戊己');
    const page = await local.readPublishedClaimPage('partial', 2);
    if (page.status !== 'published-claim-page') throw new Error('missing partial page');
    expect(JSON.parse(page.wire)).toMatchObject({ partialReason: 'call-budget', evidence: [{ text: '丙丁' }] });
    expect(await local.publishClaimPage('partial', 2, 'partial-page')).toEqual({ status: 'appended' });
    const db = new DatabaseSync(files.inbox, { readOnly: true });
    try {
      const row = db.prepare('SELECT wire FROM amplification_inbox_publications WHERE publication_id = ?').get('partial-page');
      expect(JSON.parse(String(row?.wire))).toMatchObject({ page: { partialReason: 'call-budget', evidence: [{ text: '丙丁' }] } });
    } finally { db.close(); }
    expect(calls).toBe(2);
  });
});

it('binds the extraction range to the publication and snapshots it before reading', async () => {
  await withPublicationFile(async file => {
    const f = fixture(Buffer.from('abcd'));
    const ranges = [{ id: 'a', start: 1, end: 3 }];
    let sends = 0;
    const adapter: AmplificationAdapter<unknown> = { ...f.adapter, async send(image) {
      sends++;
      const work = JSON.parse(image.body);
      expect(work.text).toBe('bc');
      expect(work.span).toEqual({ id: 'a', start: 1, end: 3 });
      return { image, stop: 'complete', value: { claims: [{ statement: work.text, citations: [work.span] }] } };
    } };
    const owner = { ...f.ports, async authorize(...args: Parameters<AmplificationHostPorts['authorize']>) {
      ranges[0]!.start = 0;
      return f.ports.authorize(...args);
    } };
    const run = async (extractRanges: typeof ranges) => {
      const db = openLocalAmplificationPublicationJournal(file);
      try { return await db.runAndPublish('range-p1', input, limits,
        { ...options, responseFormat: 'claim-union/v1', extractRanges }, bounds, owner, adapter); }
      finally { db.close(); }
    };
    expect(await run(ranges)).toEqual({ status: 'appended' });
    expect(await run(ranges)).toEqual({ status: 'publication-conflict' });
    expect(await run([{ id: 'a', start: 1, end: 3 }])).toEqual({ status: 'historical' });
    expect(sends).toBe(1);
    expect(f.counters().reads).toBe(1);
  });
});

it('supplements only gaps from a confirmed partial publication with identical authorized materials', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture(Buffer.from('甲乙丙丁戊己')), sent: string[] = [];
    const adapter: AmplificationAdapter<unknown> = { ...f.adapter, async send(image) {
      const work = JSON.parse(image.body);
      sent.push(work.text);
      return { image, stop: 'complete', value: { claims: [{ statement: work.text, citations: [work.span] }] } };
    } };
    const authorized = { ...scope, receiverId: inboxInit.receiverId };
    const local = createLocalAmplification(files, authorized, bounds, f.ports);
    const plan = 'a'.repeat(64), objective = 'extract only evidence';
    const policy = { ...options, responseFormat: 'claim-union/v1' as const, objective, maxShardChars: 2 };
    setInboxRemaining(files.inbox, 320);
    expect(await local.run('parent', input.sources, limits, { ...policy, maxCalls: 1 }, adapter, undefined, plan))
      .toEqual({ status: 'appended' });
    const parent = await local.readPublished('parent');
    if (parent.status !== 'published') throw new Error('missing parent publication');
    expect(JSON.parse(parent.wire)).toMatchObject({ status: 'partial', artifact: expect.anything() });
    setInboxRemaining(files.inbox, inboxInit.remaining);
    const reopened = createLocalAmplification(files, authorized, bounds, f.ports);
    const supplement = (source = 'parent', planDigest = plan, settings = policy) =>
      reopened.supplement(source, 'child', input.sources, limits, settings, adapter, planDigest);
    expect(await supplement('parent', 'b'.repeat(64))).toEqual({ status: 'supplement-source-unproved' });
    expect(await supplement('parent', plan, { ...policy, objective: 'different task' })).toEqual({ status: 'supplement-source-unproved' });
    const raw = new DatabaseSync(files.journal);
    try { raw.prepare("UPDATE amplification_publications SET state = 'pending' WHERE publication_id = ?").run('parent'); }
    finally { raw.close(); }
    expect(await supplement()).toEqual({ status: 'supplement-source-unproved' });
    expect(await reopened.reconcile('parent')).toEqual({ status: 'historical' });
    expect(sent).toEqual(['甲乙']);
    const altered = fixture(Buffer.from('甲乙丙丁戊庚'));
    const changed = createLocalAmplification(files, authorized, bounds, altered.ports);
    expect(await changed.supplement('parent', 'changed-child', input.sources, limits, policy, adapter, plan))
      .toEqual({ status: 'appended' });
    const rejection = await changed.readPublished('changed-child');
    if (rejection.status !== 'published') throw new Error('missing mismatch result');
    expect(JSON.parse(rejection.wire)).toEqual({ status: 'blocked', reason: 'supplement-material-changed' });
    expect(altered.counters()).toMatchObject({ authored: 1, reads: 0 });
    expect(sent).toEqual(['甲乙']);
    expect(await supplement()).toEqual({ status: 'appended' });
    expect(await supplement()).toEqual({ status: 'historical' });
    expect(sent).toEqual(['甲乙', '丙丁', '戊己']);
    const child = await reopened.readPublished('child');
    if (child.status !== 'published') throw new Error('missing child publication');
    const range = { id: 'a', start: 2, end: 6 };
    expect(await reopened.verifyPublishedEvidence('child')).toEqual({ status: 'evidence-storage-verified', pages: 0 });
    const childWireBytes = Buffer.byteLength(child.wire, 'utf8');
    const audit = (maxEvidenceAuditBytes: number) => createLocalAmplification(files, authorized, { ...bounds, maxEvidenceAuditBytes }, f.ports)
      .verifyPublishedEvidence('child');
    expect(await audit(childWireBytes - 1)).toEqual({ status: 'evidence-audit-budget' });
    expect(await audit(childWireBytes)).toEqual({ status: 'evidence-storage-verified', pages: 0 });
    expect(JSON.parse(child.wire)).toMatchObject({ status: 'complete', supplementOf: 'parent', requestedRanges: [range],
      sourceExtents: [{ id: 'a', lengthUtf16: 6, sha256: sha(Buffer.from('甲乙丙丁戊己')) }],
      evidence: [{ id: 'a', start: 2, end: 4, text: '丙丁' }, { id: 'a', start: 4, end: 6, text: '戊己' }],
    });
    expect(await reopened.supplement('child', 'grandchild', input.sources, limits, policy, adapter, plan))
      .toEqual({ status: 'supplement-source-unproved' });
    expect(await reopened.readPublished('parent')).toEqual(parent);
    expect(await reopened.readCombinedCoverage('parent', [])).toEqual({ status: 'coverage-partial', reason: 'supplement-eligible',
      publicationIds: ['parent'], covered: [{ id: 'a', start: 0, end: 2 }], uncovered: [range],
    });
    expect(await reopened.readCombinedCoverage('parent', ['child'])).toEqual({ status: 'coverage-complete',
      publicationIds: ['parent', 'child'], covered: [{ id: 'a', start: 0, end: 6 }], uncovered: [],
    });
    expect(await reopened.readCombinedCoverage('child', [])).toEqual({ status: 'combined-coverage-unproved' });
    expect(await reopened.readCombinedCoverage('parent', ['child', 'child'])).toEqual({ status: 'combined-coverage-unproved' });
    const foreign = createLocalAmplification(files, { ...authorized, snapshotId: 'other' }, bounds, f.ports);
    expect(await foreign.readCombinedCoverage('parent', ['child'])).toEqual({ status: 'combined-coverage-unproved' });
    expect(sent).toEqual(['甲乙', '丙丁', '戊己']);
    expect(f.counters().reads).toBe(2);

    expect(await reopened.supplement('parent', 'partial-child', input.sources, limits, { ...policy, maxCalls: 1 }, adapter, plan))
      .toEqual({ status: 'appended' });
    const hold = new DatabaseSync(files.journal);
    try { hold.prepare("UPDATE amplification_publications SET state = 'pending' WHERE publication_id = ?").run('parent'); }
    finally { hold.close(); }
    const finish = () => reopened.supplement('partial-child', 'final-child', input.sources, limits, policy, adapter, plan);
    expect(await finish()).toEqual({ status: 'supplement-source-unproved' });
    expect(sent.slice(3)).toEqual(['丙丁']);
    expect(await reopened.reconcile('parent')).toEqual({ status: 'historical' });
    expect(await finish()).toEqual({ status: 'appended' });
    expect(sent.slice(3)).toEqual(['丙丁', '戊己']);
    expect(await reopened.readCombinedCoverage('parent', ['partial-child', 'final-child']))
      .toMatchObject({ status: 'coverage-complete', covered: [{ id: 'a', start: 0, end: 6 }] });
  });
});

it('rejects inconsistent but confirmed coverage before creating any supplement work', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const source = Buffer.from('abcdef'), f = fixture(source), plan = 'a'.repeat(64);
    const materialsIdentity = amplificationMaterialsIdentity(plan, input.sources);
    const span = (start: number, end: number) => ({ id: 'a', start, end });
    const log = openLocalAmplificationPublicationJournal(journal), inbox = openLocalAmplificationInbox(files.inbox, f.ports);
    try {
      // Seed digest-verified publications whose invalidity is semantic, not a
      // checksum failure. The message admission layer doesn't interpret coverage.
      for (const [id, patch] of [
        ['overlap', { uncovered: [span(1, 6)] }],
        ['missing-tail', { uncovered: [span(2, 5)] }],
        ['outside-target', { requestedRanges: [span(0, 4)], supplementOf: 'previous' }],
        ['outside-file', { requestedRanges: [span(0, 7)], uncovered: [span(2, 7)] }],
        ['missing-target', { supplementOf: 'previous' }],
        ['valid-root', {}],
        ['orphan', { supplementOf: 'absent', requestedRanges: [span(0, 6)] }],
        ['cycle-a', { supplementOf: 'cycle-b', requestedRanges: [span(0, 6)] }],
        ['cycle-b', { supplementOf: 'cycle-a', requestedRanges: [span(0, 6)] }],
        ['wrong-gap', { supplementOf: 'valid-root', requestedRanges: [span(0, 6)] }],
        ['changed-ancestor-bytes', { supplementOf: 'valid-root', requestedRanges: [span(2, 6)],
          covered: [span(2, 4)], uncovered: [span(4, 6)], sourceExtents: [{ id: 'a', lengthUtf16: 6, sha256: 'd'.repeat(64) }] }],
      ] as const) {
        const wire = JSON.stringify({ ...scope, status: 'partial', materialsIdentity, supplementEligibility: 'known-outcome/v1',
          sourceExtents: [{ id: 'a', lengthUtf16: 6, sha256: sha(source) }],
          covered: [span(0, 2)], uncovered: [span(2, 6)], ...patch });
        expect(await log.publishPageDelivery(id, 'fixture', 1, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => wire)))
          .toEqual({ status: 'appended' });
      }
    } finally { inbox.close(); log.close(); }
    const local = createLocalAmplification(files, { ...scope, receiverId: inboxInit.receiverId }, bounds, f.ports);
    for (const id of ['overlap', 'missing-tail', 'outside-target', 'outside-file', 'missing-target',
      'orphan', 'cycle-a', 'wrong-gap', 'changed-ancestor-bytes']) {
      expect((await local.readPublished(id)).status).toBe('published');
      expect(await local.supplement(id, `retry-${id}`, input.sources, limits, { ...options, responseFormat: 'claim-union/v1' }, f.adapter, plan))
        .toEqual({ status: 'supplement-source-unproved' });
    }
    const raw = new DatabaseSync(files.journal, { readOnly: true });
    try { expect(raw.prepare("SELECT count(*) AS n FROM amplification_publications WHERE publication_id LIKE 'retry-%'").get()?.n).toBe(0); }
    finally { raw.close(); }
    expect(f.counters()).toMatchObject({ authored: 0, reads: 0, sends: 0 });
  });
});

it('keeps uncertain extraction evidence readable but never supplements an unproved dispatch', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture(Buffer.from('甲乙丙丁')), plan = 'b'.repeat(64);
    const local = createLocalAmplification(files, { ...scope, receiverId: inboxInit.receiverId }, bounds, f.ports);
    const policy = { ...options, maxShardChars: 2, responseFormat: 'claim-union/v1' as const };
    for (const failure of ['dispatch-outcome-unknown', 'unproved-dispatch-receipt', 'invalid-usage', 'shared-run-budget-unproved'] as const) {
      const sent: string[] = [];
      const adapter: AmplificationAdapter<unknown> = { ...f.adapter,
        runLedger: { reserve: () => ({ reservationId: 'test', settle: () => false }) },
        async send(image) {
          const { text, span } = JSON.parse(image.body);
          sent.push(text);
          const success = { image, stop: 'complete', value: { claims: [{ statement: text, citations: [span] }] } };
          if (text === '甲乙') return success;
          if (failure === 'dispatch-outcome-unknown') throw new Error('provider may have accepted request');
          if (failure === 'unproved-dispatch-receipt') return { ...success, image: { ...image } };
          return { ...success, usage: { input: failure === 'invalid-usage' ? -1 : 1, output: 1, extraReasoning: 0 } };
        },
      };
      setInboxRemaining(files.inbox, 320);
      expect(await local.run(failure, input.sources, limits, policy, adapter, undefined, plan)).toEqual({ status: 'appended' });
      const parent = await local.readPublishedArtifact(failure);
      if (parent.status !== 'published-artifact') throw new Error('expected offloaded partial result');
      expect(JSON.parse(parent.wire)).toMatchObject({ status: 'partial', reason: failure, evidence: [{ text: '甲乙' }] });
      expect(JSON.parse(parent.wire)).not.toHaveProperty('supplementEligibility');
      expect(await local.readCombinedCoverage(failure, [])).toMatchObject({ status: 'coverage-partial',
        reason: 'supplement-ineligible', uncovered: [{ id: 'a', start: 2, end: 4 }] });
      const tool = createLocalAmplificationTool(async () => ({ files, scope: { ...scope, receiverId: inboxInit.receiverId },
        bounds, content: f.ports, allowCoverage: true }));
      expect(await tool({ op: 'coverage', publicationId: failure, supplements: [] }))
        .toEqual({ status: 'coverage-partial', reason: 'supplement-ineligible' });
      const counters = f.counters();
      expect(await local.supplement(failure, `retry-${failure}`, input.sources, limits, policy, adapter, plan))
        .toEqual({ status: 'supplement-source-unproved' });
      expect(f.counters()).toEqual(counters);
      expect(sent).toEqual(['甲乙', '丙丁']);
    }
    const raw = new DatabaseSync(files.journal, { readOnly: true });
    try { expect(raw.prepare("SELECT count(*) AS n FROM amplification_publications WHERE publication_id LIKE 'retry-%'").get()?.n).toBe(0); }
    finally { raw.close(); }
  });
});

it('proves extraction coverage even when the root or final supplement exceeds its claim budget', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture(Buffer.from('甲乙丙丁戊己')), plan = 'c'.repeat(64), sent: string[] = [];
    const local = createLocalAmplification(files, { ...scope, receiverId: inboxInit.receiverId }, bounds, f.ports);
    const policy = { ...options, maxShardChars: 2, maxCitations: 1, responseFormat: 'claim-union/v1' as const };
    const adapter: AmplificationAdapter<unknown> = { ...f.adapter, async send(image) {
      const { span, text } = JSON.parse(image.body);
      sent.push(text);
      return { image, stop: 'complete', value: { claims: [{ statement: text, citations: [span] }] } };
    } };
    expect(await local.run('too-many-claims', input.sources, limits, policy, adapter, undefined, plan)).toEqual({ status: 'appended' });
    expect(await local.verifyPublishedEvidence('too-many-claims')).toEqual({ status: 'evidence-not-published' });
    const tool = createLocalAmplificationTool(async () => ({ files, scope: { ...scope, receiverId: inboxInit.receiverId },
      bounds, content: f.ports, allowCoverage: true }));
    expect(await tool({ op: 'coverage', publicationId: 'too-many-claims', supplements: [] }))
      .toEqual({ status: 'coverage-complete', reason: 'evidence-delivery-incomplete' });
    expect(await local.supplement('too-many-claims', 'no-gap', input.sources, limits, policy, adapter, plan))
      .toEqual({ status: 'supplement-source-unproved' });
    expect(sent).toEqual(['甲乙', '丙丁', '戊己']);
    expect(await local.run('prefix', input.sources, limits, { ...policy, maxCalls: 1 }, adapter, undefined, plan)).toEqual({ status: 'appended' });
    expect(await local.supplement('prefix', 'suffix', input.sources, limits, policy, adapter, plan)).toEqual({ status: 'appended' });
    const suffix = await local.readPublished('suffix');
    if (suffix.status !== 'published') throw new Error('missing suffix result');
    expect(JSON.parse(suffix.wire)).toMatchObject({ status: 'partial', reason: 'claim-union-budget', extractionCoverage: 'complete' });
    expect(JSON.parse(suffix.wire)).not.toHaveProperty('claims');
    expect(await local.readCombinedCoverage('prefix', ['suffix'])).toMatchObject({ status: 'coverage-complete', reason: 'evidence-delivery-incomplete',
      covered: [{ id: 'a', start: 0, end: 6 }], uncovered: [] });
    expect(sent).toEqual(['甲乙', '丙丁', '戊己', '甲乙', '丙丁', '戊己']);
    expect(await local.run('prefix-without-evidence', input.sources, limits, { ...policy, maxCalls: 2 }, adapter, undefined, plan))
      .toEqual({ status: 'appended' });
    expect(await local.supplement('prefix-without-evidence', 'last-shard', input.sources, limits, policy, adapter, plan))
      .toEqual({ status: 'appended' });
    expect(await tool({ op: 'coverage', publicationId: 'prefix-without-evidence', supplements: ['last-shard'] }))
      .toEqual({ status: 'coverage-complete', reason: 'evidence-delivery-incomplete' });
  });
});

it('rejects digest-correct evidence outside the reported extraction shards', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture(), log = openLocalAmplificationPublicationJournal(journal);
    const artifacts = openLocalAmplificationArtifacts(files.artifacts, scope);
    const inbox = openLocalAmplificationInbox(files.inbox, f.ports);
    try {
      const claimed = { id: 'a', start: 1, end: 3 };
      const evidence = { claims: [{ statement: 'stitched', citations: [claimed] }], evidence: [{ ...claimed, text: 'bc' }] };
      const page = JSON.stringify({ ...scope, kind: 'claim-page/v1', page: 1, totalPages: 1, ...evidence });
      const digest = sha(Buffer.from(page));
      const ref = { ...scope, key: digest, sha256: digest, bytes: Buffer.byteLength(page, 'utf8') };
      expect(await artifacts.putArtifact(ref, page)).toBe(true);
      const covered = [{ id: 'a', start: 0, end: 2 }, { id: 'a', start: 2, end: 4 }];
      for (const [id, stored] of [['inline-stitch', evidence], ['paged-stitch', { claimPageRefs: [ref] }]] as const) {
        const wire = JSON.stringify({ ...scope, status: 'complete', covered, ...stored });
        expect(await log.publishPageDelivery(id, 'fixture', 1, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => wire)))
          .toEqual({ status: 'appended' });
      }
    } finally { inbox.close(); artifacts.close(); log.close(); }
    const local = createLocalAmplification(files, { ...scope, receiverId: inboxInit.receiverId }, bounds, f.ports);
    expect(await local.verifyPublishedEvidence('inline-stitch')).toEqual({ status: 'evidence-storage-unproved' });
    expect(await local.verifyPublishedEvidence('paged-stitch')).toEqual({ status: 'evidence-storage-unproved' });
    expect(await local.readPublishedClaimPage('paged-stitch', 1)).toEqual({ status: 'published-claim-page-unproved' });
    expect(await local.publishClaimPage('paged-stitch', 1, 'no-delivery')).toEqual({ status: 'published-claim-page-unproved' });
    expect(await local.readPublished('no-delivery')).toEqual({ status: 'published-result-unproved' });
    expect(f.counters()).toMatchObject({ reads: 0, sends: 0 });
  });
});

it('requires repeated and overlapping source coordinates to agree across independently verified pages', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const f = fixture(), log = openLocalAmplificationPublicationJournal(journal);
    const artifacts = openLocalAmplificationArtifacts(files.artifacts, scope), inbox = openLocalAmplificationInbox(files.inbox, f.ports);
    try {
      const span = { id: 'a', start: 0, end: 2 };
      const savePage = async (page: number, text: string, interval = span) => {
        const wire = JSON.stringify({ ...scope, kind: 'claim-page/v1', page, totalPages: 2,
          claims: [{ statement: `claim ${page}`, citations: [interval] }], evidence: [{ ...interval, text }] });
        const digest = sha(Buffer.from(wire)), ref = { ...scope, key: digest, sha256: digest, bytes: Buffer.byteLength(wire, 'utf8') };
        expect(await artifacts.putArtifact(ref, wire)).toBe(true);
        return ref;
      };
      const first = await savePage(1, '🧪');
      for (const [id, secondText] of [['matching', '🧪'], ['inconsistent', '中文']] as const) {
        const second = await savePage(2, secondText);
        const wire = JSON.stringify({ ...scope, status: 'complete', covered: [span], claimPageRefs: [first, second] });
        expect(await log.publishPageDelivery(id, 'fixture', 1, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => wire)))
          .toEqual({ status: 'appended' });
      }
      const left = { id: 'a', start: 0, end: 4 }, right = { id: 'a', start: 2, end: 6 };
      const firstOverlap = await savePage(1, '甲乙🧪', left);
      for (const [id, text] of [['overlap-ok', '🧪丙丁'], ['overlap-conflict', '中文丙丁']] as const) {
        const second = await savePage(2, text, right);
        const wire = JSON.stringify({ ...scope, status: 'complete', covered: [{ id: 'a', start: 0, end: 6 }], claimPageRefs: [firstOverlap, second] });
        expect(await log.publishPageDelivery(id, 'fixture', 1, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => wire)))
          .toEqual({ status: 'appended' });
      }
      const inconsistent = { claims: [{ statement: 'claim', citations: [left, right] }],
        evidence: [{ ...left, text: '甲乙🧪' }, { ...right, text: '中文丙丁' }] };
      const inlineWire = JSON.stringify({ ...scope, status: 'complete', covered: [{ id: 'a', start: 0, end: 6 }], ...inconsistent });
      expect(await log.publishPageDelivery('overlap-inline', 'fixture', 1, scope, inbox,
        () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => inlineWire)))
        .toEqual({ status: 'appended' });
    } finally { inbox.close(); artifacts.close(); log.close(); }
    const local = createLocalAmplification(files, { ...scope, receiverId: inboxInit.receiverId }, bounds, f.ports);
    const measured = f.measured.length;
    for (const page of [1, 2]) expect(await local.readPublishedClaimPage('inconsistent', page))
      .toMatchObject({ status: 'published-claim-page' });
    expect(await local.verifyPublishedEvidence('matching')).toEqual({ status: 'evidence-storage-verified', pages: 2 });
    expect(await local.verifyPublishedEvidence('inconsistent')).toEqual({ status: 'evidence-storage-unproved' });
    for (const page of [1, 2]) expect(await local.readPublishedClaimPage('overlap-conflict', page))
      .toMatchObject({ status: 'published-claim-page' });
    expect(await local.verifyPublishedEvidence('overlap-ok')).toEqual({ status: 'evidence-storage-verified', pages: 2 });
    expect(await local.verifyPublishedEvidence('overlap-conflict')).toEqual({ status: 'evidence-storage-unproved' });
    expect(await local.verifyPublishedEvidence('overlap-inline')).toEqual({ status: 'evidence-storage-unproved' });
    expect(await local.verifyPublishedEvidence('matching')).toEqual({ status: 'evidence-storage-verified', pages: 2 });
    expect(f.measured).toHaveLength(measured);
    expect(f.counters()).toMatchObject({ reads: 0, sends: 0 });
  });
});

it('checks exact excerpts against independently authorized original source bytes', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const source = Buffer.from('甲🧪乙'), f = fixture(source), sourcePlanDigest = 'e'.repeat(64);
    const log = openLocalAmplificationPublicationJournal(journal), inbox = openLocalAmplificationInbox(files.inbox, f.ports);
    try {
      for (const [id, start, end, text] of [['original', 1, 3, '🧪'], ['substituted', 1, 3, '中文'], ['split-scalar', 1, 2, '\ud83e'], ['partial', 1, 3, '🧪']] as const) {
        const span = { id: 'a', start, end };
        const partial = id === 'partial';
        const wire = JSON.stringify({ ...scope, status: partial ? 'partial' : 'complete', covered: [{ id: 'a', start: 0, end: partial ? 3 : 4 }],
          ...(partial ? { reason: 'fixture-partial', uncovered: [{ id: 'a', start: 3, end: 4 }] } : {}),
          materialsIdentity: amplificationMaterialsIdentity(sourcePlanDigest, input.sources),
          sourceExtents: [{ id: 'a', lengthUtf16: 4, sha256: sha(source) }],
          claims: [{ statement: 'observed excerpt', citations: [span] }], evidence: [{ ...span, text }] });
        expect(await log.publishPageDelivery(id, 'fixture', 1, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => wire)))
          .toEqual({ status: 'appended' });
      }
    } finally { inbox.close(); log.close(); }
    const authorized = { ...scope, receiverId: inboxInit.receiverId }, authority = { sourcePlanDigest };
    const local = createLocalAmplification(files, authorized, bounds, f.ports);
    expect(await local.verifyPublishedEvidence('substituted')).toMatchObject({ status: 'evidence-storage-verified' });
    expect(f.counters()).toMatchObject({ reads: 0, authored: 0 });
    expect(await local.verifyPublishedEvidenceAgainstSource('substituted', { sourcePlanDigest: 'a'.repeat(64) }))
      .toEqual({ status: 'evidence-source-unproved' });
    expect(f.counters()).toMatchObject({ reads: 0, authored: 0 });
    const tool = createLocalAmplificationTool(async () => ({ files, scope: authorized, bounds, content: f.ports, sourceVerification: authority }));
    expect(await tool({ op: 'verify-source', publicationId: 'original', sources: ['other'] })).toEqual({ status: 'evidence-source-unproved' });
    expect(f.counters()).toMatchObject({ reads: 0, authored: 0 });
    expect(await tool({ op: 'verify-evidence', publicationId: 'original' })).toEqual({ status: 'tool-not-authorized' });
    expect(await local.verifyPublishedEvidenceAgainstSource('partial', authority, undefined, true)).toEqual({ status: 'publication-incomplete' });
    expect(f.counters()).toMatchObject({ reads: 0, authored: 0 });
    expect(await local.verifyPublishedEvidenceAgainstSource('original', authority)).toEqual({ status: 'evidence-source-verified', pages: 0 });
    expect(await local.verifyPublishedEvidenceAgainstSource('substituted', authority)).toEqual({ status: 'evidence-source-mismatch' });
    expect(await local.verifyPublishedEvidenceAgainstSource('split-scalar', authority)).toEqual({ status: 'evidence-source-mismatch' });
    const capped = createLocalAmplification(files, authorized, { ...bounds, maxInputBytes: source.length - 1 }, f.ports);
    expect(await capped.verifyPublishedEvidenceAgainstSource('original', authority))
      .toEqual({ status: 'evidence-source-unproved', reason: 'source-read-budget' });
    const changed = fixture(Buffer.from('甲🧪庚'));
    const mismatch = createLocalAmplification(files, authorized, bounds, changed.ports);
    expect(await mismatch.verifyPublishedEvidenceAgainstSource('original', authority))
      .toEqual({ status: 'evidence-source-unproved', reason: 'source-snapshot-changed' });
    expect(changed.counters()).toMatchObject({ authored: 1, reads: 0, sends: 0 });
    expect(f.counters()).toMatchObject({ reads: 3, sends: 0 });
  });
});

it('only counts and delivers a selected page after verifying it against the immutable source', async () => {
  await withPublicationFile(async journal => {
    const files = { journal, inbox: makeInboxPath(journal), artifacts: join(journal, '..', 'artifacts.sqlite') };
    initializeLocalAmplificationArtifacts(files.artifacts, { maxArtifactBytes: 8192, maxStoredBytes: 16384 });
    const original = Buffer.from('甲🧪乙'), f = fixture(original), sourcePlanDigest = 'f'.repeat(64);
    const scopeGrant = { ...scope, receiverId: inboxInit.receiverId }, authority = { sourcePlanDigest, sources: ['a'] };
    const log = openLocalAmplificationPublicationJournal(journal);
    const inbox = openLocalAmplificationInbox(files.inbox, f.ports), artifacts = openLocalAmplificationArtifacts(files.artifacts, scope);
    try {
      const span = { id: 'a', start: 1, end: 3 };
      const covered = [{ id: 'a', start: 0, end: 4 }], missingDigest = '1'.repeat(64);
      for (const [id, text] of [['source-exact', '🧪'], ['source-wrong', '中文']] as const) {
        const page = JSON.stringify({ ...scope, kind: 'claim-page/v1', page: 1, totalPages: 2,
          claims: [{ statement: 'observed excerpt', citations: [span] }], evidence: [{ ...span, text }] });
        const hash = sha(Buffer.from(page)), ref = { ...scope, key: hash, sha256: hash, bytes: Buffer.byteLength(page) };
        expect(await artifacts.putArtifact(ref, page)).toBe(true);
        const wire = JSON.stringify({ ...scope, status: 'complete', covered,
          materialsIdentity: amplificationMaterialsIdentity(sourcePlanDigest, ['a']),
          sourceExtents: [{ id: 'a', lengthUtf16: 4, sha256: sha(original) }],
          claimPageRefs: [ref, { ...ref, key: missingDigest, sha256: missingDigest }],
        });
        expect(await log.publishPageDelivery(id, 'fixture', 1, scope, inbox,
          () => admitVerifiedAmplificationReadback(scope, bounds.maxReplyBytes, inbox, async () => wire)))
          .toEqual({ status: 'appended' });
      }
    } finally { artifacts.close(); inbox.close(); log.close(); }
    const local = createLocalAmplification(files, scopeGrant, bounds, f.ports);
    expect(await local.verifyPublishedEvidence('source-exact')).toEqual({ status: 'evidence-storage-unproved' });
    const measured = f.measured.length;
    expect(await local.publishSourceVerifiedClaimPage('source-wrong', 1, 'blocked', authority)).toEqual({ status: 'evidence-source-mismatch' });
    expect(await local.readPublished('blocked')).toEqual({ status: 'published-result-unproved' });
    expect(f.measured).toHaveLength(measured);
    const stored = await local.readPublishedClaimPage('source-exact', 1);
    if (stored.status !== 'published-claim-page') throw new Error('missing selected page');
    const exactWire = JSON.stringify({ kind: 'claim-page-source-verified-delivery/v1', sourcePublicationId: 'source-exact', page: JSON.parse(stored.wire) });
    const cost = Buffer.byteLength(exactWire) + 10;
    setInboxRemaining(files.inbox, cost - 1);
    expect(await local.publishSourceVerifiedClaimPage('source-exact', 1, 'verified-delivery', authority))
      .toEqual({ status: 'result-paused', reason: 'reply-budget' });
    setInboxRemaining(files.inbox, cost);
    expect(await local.publishSourceVerifiedClaimPage('source-exact', 1, 'verified-delivery', authority)).toEqual({ status: 'appended' });
    expect(await local.readPublished('verified-delivery')).toEqual({ status: 'published', wire: exactWire });
    const beforeRetry = f.counters(), counted = f.measured.length;
    expect(await local.publishSourceVerifiedClaimPage('source-exact', 1, 'verified-delivery', authority)).toEqual({ status: 'historical' });
    expect(await local.publishClaimPage('source-exact', 1, 'verified-delivery')).toEqual({ status: 'publication-conflict' });
    expect(await local.publishSourceVerifiedClaimPage('source-exact', 1, 'verified-delivery', { ...authority, objective: 'other' }))
      .toEqual({ status: 'publication-conflict' });
    expect(f.counters()).toEqual(beforeRetry);
    expect(f.measured).toHaveLength(counted);
    expect(f.counters().sends).toBe(0);
  });
});

describe('v3.1.0 T3 rename notice', () => {
  it('flags a bare /ultracode start but stays quiet for /superctx and /berry marathon', () => {
    const plain = selectLocalT3Start('/ultracode ship it');
    expect(plain.kind).toBe('selected');
    expect(plain.kind === 'selected' && plain.start.mode).toBe('ultracode');
    expect(plain.kind === 'selected' && plain.notice).toContain('/superctx');

    const amplified = selectLocalT3Start('/superctx ship it');
    expect(amplified.kind === 'selected' && amplified.start.mode).toBe('superctx');
    expect(amplified.kind === 'selected' && amplified.notice).toBeUndefined();

    const marathon = selectLocalT3Start('/berry marathon ship it');
    expect(marathon.kind === 'selected' && marathon.start.mode).toBe('ultracode');
    expect(marathon.kind === 'selected' && marathon.notice).toBeUndefined();
  });
});
