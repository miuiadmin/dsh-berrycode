import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as engines from '@berrycode/engines';
import { createGitAmplificationSnapshot } from '../src/context-amplification-git-source.js';
import { runAmplificationHost } from '../src/context-amplification-host.js';

const file = 'src/[sample].txt', original = '固定提交 🧪\n', id = 'source-1';
async function fixture(run: (spec: Parameters<typeof createGitAmplificationSnapshot>[0]) => Promise<void>) {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'berry-amplification-git-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot, encoding: 'utf8' }).trim();
  try {
    git('init', '-b', 'main');
    mkdirSync(join(workspaceRoot, 'src'));
    writeFileSync(join(workspaceRoot, file), original);
    writeFileSync(join(workspaceRoot, 'src/s.txt'), 'not selected\n');
    writeFileSync(join(workspaceRoot, 'binary'), Buffer.from([0xc0, 0xaf]));
    symlinkSync(file, join(workspaceRoot, 'link'));
    git('--literal-pathspecs', 'add', '--', file, 'src/s.txt', 'binary', 'link');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'snapshot');
    const commit = git('rev-parse', 'HEAD');
    writeFileSync(join(workspaceRoot, file), 'later commit\n');
    git('--literal-pathspecs', 'add', '--', file);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'later');
    writeFileSync(join(workspaceRoot, file), 'uncommitted edit\n');
    await run({ workspaceRoot, commit, runId: 'r1', sources: [{ id, path: file }], maxSourceBytes: 1024, maxInputBytes: 4096 });
  } finally { rmSync(workspaceRoot, { recursive: true, force: true }); }
}

describe('local immutable Git source', () => {
  it('feeds exact committed evidence through the host and never reads HEAD or worktree edits', async () => {
    await fixture(async spec => {
      const source = createGitAmplificationSnapshot(spec);
      const outcome = await runAmplificationHost({ ...source.scope, sources: [id] },
        { routeRevision: 'git-fixture', input: 1000, total: 1100, output: 50, inputGuard: 0, extraReasoning: 0 },
        { maxShardChars: 256, maxGroupSize: 2, maxSummaryChars: 80, maxCitations: 2, maxEvidenceChars: 128,
          maxTotalTokens: 1500, maxChecks: 5, maxCalls: 5, extractOutput: 20, reduceOutput: 20 },
        { maxSources: 2, maxSourceBytes: 1024, maxInputBytes: 4096, maxReplyBytes: 2048, maxArtifactBytes: 4096 }, {
          ...source,
          readReplyWindow: () => ({ revision: 'local-conversation', remaining: 2048 }),
          countReply: async wire => Buffer.byteLength(wire, 'utf8'),
          putArtifact: async () => false,
          async *readArtifact() { return; },
        }, {
          currentRouteRevision: () => 'git-fixture',
          countInput: async image => Buffer.byteLength(image.body, 'utf8'),
          async send(image) {
            const work = JSON.parse(image.body);
            expect(work.text).toBe(original);
            return { image, stop: 'complete', value: { summary: 'fixture', citations: [work.span] } };
          },
        });
      if (outcome.kind !== 'reply') throw new Error(outcome.reason);
      expect(JSON.parse(outcome.wire)).toMatchObject({ status: 'complete', snapshotId: spec.commit,
        evidence: [{ id, text: original }] });
    });
  });

  it('rejects unauthorized IDs, mutable names, malformed text, symlinks, and invalid paths', async () => {
    await fixture(async spec => {
      const regular = createGitAmplificationSnapshot(spec);
      expect(await regular.authorize({ ...regular.scope, sources: ['src/s.txt'] })).toBeNull();
      expect(await regular.authorize({ ...regular.scope, runId: 'another', sources: [id] })).toBeNull();
      expect(() => createGitAmplificationSnapshot({ ...spec, commit: 'HEAD' })).toThrow('invalid-approved-git-snapshot');
      expect(() => createGitAmplificationSnapshot({ ...spec, sources: [{ id, path: '../outside' }] })).toThrow('invalid-approved-git-snapshot');
      for (const path of ['missing', 'binary', 'link', 'src']) {
        const source = createGitAmplificationSnapshot({ ...spec, sources: [{ id, path }] });
        expect(await source.authorize({ ...source.scope, sources: [id] })).toBeNull();
      }
      const unavailable = createGitAmplificationSnapshot({ ...spec, commit: '0'.repeat(spec.commit.length) });
      expect(await unavailable.authorize({ ...unavailable.scope, sources: [id] })).toBeNull();
    });
  });

  it('enforces byte caps and only releases verified bytes once under the original scope', async () => {
    await fixture(async spec => {
      const bytes = Buffer.byteLength(original, 'utf8');
      const tooSmall = createGitAmplificationSnapshot({ ...spec, maxSourceBytes: bytes - 1 });
      expect(await tooSmall.authorize({ ...tooSmall.scope, sources: [id] })).toBeNull();
      const multiple = createGitAmplificationSnapshot({ ...spec, maxInputBytes: bytes,
        sources: [...spec.sources, { id: 'extra', path: 'src/s.txt' }] });
      expect(await multiple.authorize({ ...multiple.scope, sources: [id, 'extra'] })).toBeNull();
      const exact = createGitAmplificationSnapshot({ ...spec, maxSourceBytes: bytes, maxInputBytes: bytes });
      const manifest = await exact.authorize({ ...exact.scope, sources: [id] });
      expect(manifest?.sources).toHaveLength(1);
      const ref = manifest?.sources[0];
      if (!ref) throw new Error('expected authorized source');
      expect((await exact.readSource(exact.scope, { ...ref, sha256: '0'.repeat(64) })[Symbol.asyncIterator]().next()).done).toBe(true);
      const read = [];
      for await (const chunk of exact.readSource(exact.scope, ref)) read.push(chunk);
      expect(Buffer.concat(read).toString('utf8')).toBe(original);
      expect((await exact.readSource(exact.scope, ref)[Symbol.asyncIterator]().next()).done).toBe(true);
    });
  });
});

it('opens only an ordered subset of the mapped paths and shares the one-use fence with full reads', async () => {
  await fixture(async spec => {
    const source = createGitAmplificationSnapshot({ ...spec, maxInputBytes: Buffer.byteLength(original),
      sources: [...spec.sources, { id: 'unused', path: 'binary' }] });
    const request = { ...source.scope, sources: [id] };
    expect(await source.authorize(request)).toBeNull();
    for (const invalid of [[], ['missing'], ['unused', id], [id, id]]) {
      expect(await source.authorizeSubset({ ...request, sources: invalid })).toBeNull();
    }
    expect(await source.authorizeSubset({ ...request, snapshotId: 'another' })).toBeNull();
    const manifest = await source.authorizeSubset(request);
    const ref = manifest?.sources[0];
    expect(manifest?.sources.map(s => s.id)).toEqual([id]);
    if (!ref) throw new Error('expected selected file');
    const stream = source.readSource(source.scope, ref)[Symbol.asyncIterator]();
    const first = await stream.next();
    if (first.done) throw new Error('expected original bytes');
    expect(Buffer.from(first.value).toString('utf8')).toBe(original);
    expect((await stream.next()).done).toBe(true);
    expect(await source.authorizeSubset(request)).toBeNull();
    expect(await source.authorize({ ...source.scope, sources: [id, 'unused'] })).toBeNull();
  });
});

it('batches tree queries, verifies identical blobs once, and accounts for every logical alias', async () => {
  await fixture(async spec => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: spec.workspaceRoot, encoding: 'utf8' }).trim();
    const paths = Array.from({ length: 35 }, (_, i) => `src/同-[${i.toString().padStart(2, '0')}].txt`).reverse();
    for (const path of paths) writeFileSync(join(spec.workspaceRoot, path), original);
    git('--literal-pathspecs', 'add', '--', ...paths);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'batch');
    const sources = paths.map((path, i) => ({ id: `s${i}`, path }));
    sources.push({ id: 'alias', path: paths[0]! });
    const ids = sources.map(s => s.id), total = ids.length * Buffer.byteLength(original, 'utf8');
    const config = { ...spec, commit: git('rev-parse', 'HEAD'), sources };
    const exec = vi.spyOn(engines, 'execHardenedGit');
    try {
      const exact = createGitAmplificationSnapshot({ ...config, maxInputBytes: total });
      const manifest = await exact.authorize({ ...exact.scope, sources: ids });
      expect(manifest?.sources.map(ref => ref.id)).toEqual(ids);
      expect(exec.mock.calls.filter(([, args]) => args.includes('ls-tree'))).toHaveLength(2);
      expect(exec.mock.calls.filter(([, args]) => args.includes('--batch'))).toHaveLength(1);
      const first = manifest?.sources[0], last = manifest?.sources.at(-1);
      if (!first || !last) throw new Error('missing source refs');
      expect(last.sha256).toBe(first.sha256);
      for await (const chunk of exact.readSource(exact.scope, first)) chunk.fill(0);
      const chunks: Uint8Array[] = [];
      for await (const chunk of exact.readSource(exact.scope, last)) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString('utf8')).toBe(original);
      exec.mockClear();
      const tooTight = createGitAmplificationSnapshot({ ...config, maxInputBytes: total - 1 });
      expect(await tooTight.authorize({ ...tooTight.scope, sources: ids })).toBeNull();
      expect(exec.mock.calls.filter(([, args]) => args.includes('--batch'))).toHaveLength(0);
      const missing = createGitAmplificationSnapshot({ ...config, maxInputBytes: total,
        sources: [...sources.slice(0, -1), { id: 'alias', path: 'missing' }] });
      expect(await missing.authorize({ ...missing.scope, sources: ids })).toBeNull();
      expect(exec.mock.calls.filter(([, args]) => args.includes('--batch'))).toHaveLength(0);
    } finally { exec.mockRestore(); }
  });
});

it('reads distinct blobs in bounded batches and releases nothing if a later transcript is wrong', async () => {
  await fixture(async spec => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: spec.workspaceRoot, encoding: 'utf8' }).trim();
    const sources = Array.from({ length: 65 }, (_, i) => ({ id: `b${i}`, path: `src/blob-${i}.txt` }));
    const text = (i: number) => `行 ${i} 🧪\nlooks like another frame\n`;
    for (const [i, { path }] of sources.entries()) writeFileSync(join(spec.workspaceRoot, path), text(i));
    git('--literal-pathspecs', 'add', '--', ...sources.map(s => s.path));
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'distinct blobs');
    const config = { ...spec, commit: git('rev-parse', 'HEAD'), sources,
      maxInputBytes: sources.reduce((bytes, _, i) => bytes + Buffer.byteLength(text(i)), 0) };
    const ids = sources.map(s => s.id), execute = engines.execHardenedGit;
    const exec = vi.spyOn(engines, 'execHardenedGit');
    try {
      const snapshot = createGitAmplificationSnapshot(config);
      const manifest = await snapshot.authorize({ ...snapshot.scope, sources: ids });
      expect(manifest?.sources.map(ref => ref.id)).toEqual(ids);
      const batches = exec.mock.calls.filter(([, args]) => args.includes('--batch'));
      expect(batches.map(([, , options]) => options?.input?.trim().split('\n').length)).toEqual([64, 1]);
      const first = manifest?.sources[0], last = manifest?.sources.at(-1);
      if (!first || !last) throw new Error('expected both batches');
      for (const [i, ref] of [[0, first], [64, last]] as const) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of snapshot.readSource(snapshot.scope, ref)) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString('utf8')).toBe(text(i));
      }
      const mutations = [
        (wire: string) => wire.replace('64 🧪', '65 🧪'),
        (wire: string) => wire.slice(0, -1),
        (wire: string) => wire + '\n',
        (wire: string) => `${wire[0] === '0' ? '1' : '0'}${wire.slice(1)}`,
      ];
      for (const mutate of mutations) {
        let batchesSeen = 0;
        exec.mockImplementation(async (...args) => {
          const result = await execute(...args);
          return args[1].includes('--batch') && ++batchesSeen === 2 ? { ...result, stdout: mutate(result.stdout) } : result;
        });
        const corrupt = createGitAmplificationSnapshot(config);
        expect(await corrupt.authorize({ ...corrupt.scope, sources: ids })).toBeNull();
        expect(batchesSeen).toBe(2);
        expect((await corrupt.readSource(corrupt.scope, first)[Symbol.asyncIterator]().next()).done).toBe(true);
      }
      const controller = new AbortController();
      const cancelled = createGitAmplificationSnapshot(config);
      let batchesSeen = 0;
      exec.mockImplementation(async (...args) => {
        expect(args[2]?.signal).toBe(controller.signal);
        const result = await execute(...args);
        if (args[1].includes('--batch')) { batchesSeen++; controller.abort(); }
        return result;
      });
      expect(await cancelled.authorize({ ...cancelled.scope, sources: ids }, controller.signal)).toBeNull();
      expect(batchesSeen).toBe(1);
      expect((await cancelled.readSource(cancelled.scope, first)[Symbol.asyncIterator]().next()).done).toBe(true);
      exec.mockClear();
      const stoppedBeforeRead = createGitAmplificationSnapshot(config);
      expect(await stoppedBeforeRead.authorize({ ...stoppedBeforeRead.scope, sources: ids }, controller.signal)).toBeNull();
      expect(exec).not.toHaveBeenCalled();
    } finally { exec.mockRestore(); }
  });
});

it('refuses a missing promisor blob without fetching it, then accepts the same snapshot once hydrated', async () => {
  await fixture(async spec => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const clone = join(spec.workspaceRoot, 'partial');
    git(spec.workspaceRoot, 'config', 'uploadpack.allowFilter', 'true');
    git(spec.workspaceRoot, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(spec.workspaceRoot, 'clone', '--no-local', '--no-checkout', '--filter=blob:none', spec.workspaceRoot, clone);
    const fetchMarker = join(spec.workspaceRoot, 'upload-pack-called');
    const uploadPack = join(spec.workspaceRoot, 'record-upload-pack.sh');
    const quote = (s: string) => `'${s.replaceAll("'", "'\"'\"'")}'`;
    writeFileSync(uploadPack, `#!/bin/sh\nprintf 'called\\n' >> ${quote(fetchMarker)}\nexec git upload-pack "$@"\n`, { mode: 0o700 });
    git(clone, 'config', 'remote.origin.uploadpack', quote(uploadPack));
    const oid = git(spec.workspaceRoot, 'rev-parse', `${spec.commit}:${file}`);
    const hasBlob = () => {
      try { return git(clone, '--no-lazy-fetch', 'cat-file', '-t', oid) === 'blob'; }
      catch { return false; }
    };
    assertMissing();
    const snapshot = () => createGitAmplificationSnapshot({ ...spec, workspaceRoot: clone });
    expect(await snapshot().inspectMetadata()).toBeNull();
    const missing = snapshot();
    expect(await missing.authorize({ ...missing.scope, sources: [id] })).toBeNull();
    assertMissing();
    expect(existsSync(fetchMarker)).toBe(false);
    // Positive control: a normal Git read can hydrate this exact object.
    expect(git(clone, 'cat-file', 'blob', oid)).toBe(original.trim());
    expect(existsSync(fetchMarker)).toBe(true);
    expect(hasBlob()).toBe(true);
    const hydrated = snapshot();
    expect(await hydrated.inspectMetadata()).toEqual({ sources: 1, totalBytes: Buffer.byteLength(original) });
    const ref = (await hydrated.authorize({ ...hydrated.scope, sources: [id] }))?.sources[0];
    if (!ref) throw new Error('expected hydrated source');
    const chunks = [];
    for await (const chunk of hydrated.readSource(hydrated.scope, ref)) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(original);
    const mixed = createGitAmplificationSnapshot({ ...spec, workspaceRoot: clone,
      sources: [...spec.sources, { id: 'missing-2', path: 'src/s.txt' }] });
    expect(await mixed.authorize({ ...mixed.scope, sources: [id, 'missing-2'] })).toBeNull();
    expect((await mixed.readSource(mixed.scope, ref)[Symbol.asyncIterator]().next()).done).toBe(true);
    function assertMissing() { expect(hasBlob()).toBe(false); }
  });
});

it('reads the approved original bytes even when ordinary Git resolves a replacement commit', async () => {
  await fixture(async spec => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: spec.workspaceRoot, encoding: 'utf8' });
    const replacement = git('rev-parse', 'HEAD').trim();
    expect(replacement).not.toBe(spec.commit);
    git('replace', '-f', spec.commit, replacement);
    expect(git('show', `${spec.commit}:${file}`)).toBe('later commit\n');
    const snapshot = createGitAmplificationSnapshot(spec);
    expect(await snapshot.inspectMetadata()).toEqual({ sources: 1, totalBytes: Buffer.byteLength(original) });
    const manifest = await snapshot.authorize({ ...snapshot.scope, sources: [id] });
    const ref = manifest?.sources[0];
    if (!ref) throw new Error('expected approved source');
    const chunks = [];
    for await (const chunk of snapshot.readSource(snapshot.scope, ref)) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(original);
  });
});

it('terminates a real Git process waiting for stdin instead of returning any partial output', async () => {
  await fixture(async spec => {
    const controller = new AbortController();
    // No input is supplied: the pipe stays open and Git waits for a request.
    const running = engines.execHardenedGit(spec.workspaceRoot, ['--no-lazy-fetch', 'cat-file', '--batch'],
      { signal: controller.signal, timeoutMs: 4500 });
    await new Promise<void>(resolve => setImmediate(resolve));
    const started = Date.now();
    controller.abort();
    expect(await running).toEqual({ stdout: '', stderr: 'git-cancelled', exitCode: 1 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await engines.execHardenedGit(spec.workspaceRoot, ['rev-parse', 'HEAD'], { signal: controller.signal }))
      .toEqual({ stdout: '', stderr: 'git-cancelled', exitCode: 1 });
  });
});
