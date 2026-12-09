import { createHash } from 'node:crypto';
import { execHardenedGit } from '@berrycode/engines';
import type { AmplificationHostPorts } from './context-amplification-host.js';

type SourcePorts = Pick<AmplificationHostPorts, 'authorize' | 'readSource'>;
type SourceRef = Parameters<SourcePorts['readSource']>[1];
interface ApprovedGitSnapshot {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly commit: string;
  /** Host-authorized mapping for this one tool invocation, in request order. */
  readonly sources: readonly { readonly id: string; readonly path: string }[];
  readonly maxSourceBytes: number;
  readonly maxInputBytes: number;
}
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maxTreePaths = 32;
const maxTreeArgumentBytes = 48 * 1024;
const maxSinglePathBytes = 16 * 1024;
const maxBlobBatchBytes = 4 * 1024 * 1024;
const maxBlobBatchObjects = 64;
type BlobSpec = Readonly<{ oid: string; size: number }>;
type VerifiedBlob = { bytes: Buffer; sha256: string };

const batchHeader = ({ oid, size }: BlobSpec) => `${oid} blob ${size}\n`;
const frameBytes = (blob: BlobSpec) => blob.size + batchHeader(blob).length + 1;

/** A transactional transcript: wrong ID/order/type/length, missing or extra
 * bytes, or one malformed blob invalidates the complete read. */
function parseBlobBatch(stdout: string, batch: readonly BlobSpec[], expectedLength: number): VerifiedBlob[] | null {
  const transcript = Buffer.from(stdout, 'utf8');
  if (transcript.length !== expectedLength) return null;
  const verified: VerifiedBlob[] = [];
  let offset = 0;
  for (const spec of batch) {
    const header = Buffer.from(batchHeader(spec), 'ascii');
    if (!transcript.subarray(offset, offset + header.length).equals(header)) return null;
    offset += header.length;
    const bytes = transcript.subarray(offset, offset + spec.size);
    offset += spec.size;
    if (transcript[offset++] !== 0x0a || bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) return null;
    // The executor decodes UTF-8; rehash the re-encoded bytes as a Git blob
    // so decoding invalid bytes cannot silently change the result.
    const actual = createHash(spec.oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${spec.size}\0`).update(bytes).digest('hex');
    if (actual !== spec.oid) return null;
    verified.push({ bytes, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return offset === transcript.length ? verified : null;
}

const positive = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
function literalRepoPath(path: string): boolean {
  return typeof path === 'string' && !!path && Buffer.byteLength(path, 'utf8') <= maxSinglePathBytes &&
    !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && segment.toLowerCase() !== '.git');
}

/** Read a host-authorized immutable Git commit. The worktree, user-selected
 * paths/revisions, smudge filters and lazy fetching are not data sources here.
 * A new capability is required per invocation; all verified bytes fit its cap. */
export function createGitAmplificationSnapshot(spec: ApprovedGitSnapshot): SourcePorts & {
  readonly scope: { readonly runId: string; readonly snapshotId: string };
  readonly sourcePlanDigest: string;
  /** Audit-only projection of the same authorized mapping. */
  readonly authorizeSubset: SourcePorts['authorize'];
  inspectMetadata(signal?: AbortSignal): Promise<{ sources: number; totalBytes: number } | null>;
} {
  const { runId, workspaceRoot, commit, maxSourceBytes, maxInputBytes } = spec;
  if (!Array.isArray(spec.sources) || spec.sources.length === 0 || spec.sources.length > 256) {
    throw new Error('invalid-approved-git-snapshot');
  }
  const sources = spec.sources.map(({ id, path }) => ({ id, path }));
  if (!idPattern.test(runId) || !oidPattern.test(commit) || !workspaceRoot || !positive(maxSourceBytes) || !positive(maxInputBytes) ||
      sources.some(x => !idPattern.test(x.id) || !literalRepoPath(x.path)) ||
      new Set(sources.map(s => s.id)).size !== sources.length) throw new Error('invalid-approved-git-snapshot');
  const scope = Object.freeze({ runId, snapshotId: commit });
  // Commit and ordered ID/path pairs come from the same copy used to read blobs.
  const sourcePlanDigest = createHash('sha256').update(JSON.stringify([
    'git-amplification-source-plan/v1', commit, sources.map(({ id, path }) => [id, path]),
  ])).digest('hex');
  const matches = (candidate: typeof scope): boolean => candidate.runId === runId && candidate.snapshotId === commit;
  let attempted = false;
  let loaded = new Map<string, { ref: SourceRef; bytes: Buffer }>();
  const byId = new Map(sources.map((entry, i) => [entry.id, { entry, i }]));
  const exec = (args: readonly string[], signal?: AbortSignal, maxBuffer = 8192, input?: string) => execHardenedGit(workspaceRoot,
    ['--no-lazy-fetch', ...args], { maxBuffer, ...(input === undefined ? {} : { input }), ...(signal ? { signal } : {}) });
  /** Resolve oid/size metadata for the requested paths via batched ls-tree. */
  async function readTreeMetadata(paths: readonly string[], signal?: AbortSignal): Promise<Map<string, { oid: string; size: number }> | null> {
    const metadata = new Map<string, { oid: string; size: number }>();
    for (let cursor = 0; cursor < paths.length;) {
      const batch: string[] = [];
      let argumentBytes = 0;
      while (cursor < paths.length && batch.length < maxTreePaths) {
        const path = paths[cursor]!, bytes = Buffer.byteLength(path, 'utf8') + 1;
        if (bytes > maxTreeArgumentBytes - argumentBytes) break;
        batch.push(path);
        argumentBytes += bytes;
        cursor++;
      }
      if (!batch.length || signal?.aborted) return null;
      const result = await exec(['--literal-pathspecs', 'ls-tree', '-l', '-z', '--full-tree', commit, '--', ...batch],
        signal, argumentBytes + 128 * batch.length);
      if (signal?.aborted || result.exitCode !== 0 || !result.stdout.endsWith('\0')) return null;
      const entries = result.stdout.slice(0, -1).split('\0'), expected = new Set(batch);
      if (entries.length !== batch.length) return null;
      for (const entry of entries) {
        const match = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\t([^\0]+)$/.exec(entry);
        const path = match?.[3], oid = match?.[1], size = Number(match?.[2]);
        if (path === undefined || !expected.delete(path) || !oid || !oidPattern.test(oid) || oid.length !== commit.length ||
            !positive(size) || size > maxSourceBytes) return null;
        metadata.set(path, { oid, size });
      }
    }
    return metadata;
  }
  async function inspectSelected(requested: typeof sources, signal?: AbortSignal) {
    if (signal?.aborted) return null;
    const type = await exec(['cat-file', '-t', commit], signal);
    if (signal?.aborted || type.exitCode !== 0 || type.stdout.trim() !== 'commit') return null;
    const paths = [...new Set(requested.map(entry => entry.path))];
    const metadata = await readTreeMetadata(paths, signal);
    if (!metadata) return null;
    // Reserve against the logical sources, even if several names have the
    // same content. Finish this check before starting any blob reads.
    let total = 0;
    const selected: { id: string; oid: string; size: number }[] = [];
    for (const { id, path } of requested) {
      const meta = metadata.get(path);
      if (!meta || meta.size > maxInputBytes - total) return null;
      selected.push({ id, ...meta });
      total += meta.size;
    }
    return { selected, total };
  }
  /** Validate the requested ordered subset against the approved source list. */
  function collectRequestedSubset(request: Parameters<SourcePorts['authorize']>[0], subset: boolean): typeof sources | null {
    if (attempted || !matches(request) || !Array.isArray(request.sources) || !request.sources.length ||
        request.sources.length > sources.length || (!subset && request.sources.length !== sources.length)) return null;
    const requested: typeof sources = [];
    let previous = -1;
    for (const id of request.sources) {
      const found = byId.get(id);
      if (!found || found.i <= previous) return null;
      requested.push(found.entry);
      previous = found.i;
    }
    return requested;
  }
  /** Fetch and verify the distinct blobs for the inspected selection. */
  async function loadVerifiedBlobs(selected: readonly { id: string; oid: string; size: number }[], signal: AbortSignal | undefined):
    Promise<Map<string, VerifiedBlob> | null> {
    const distinct = new Map<string, BlobSpec>();
    for (const { oid, size } of selected) {
      const prior = distinct.get(oid);
      if (prior && prior.size !== size) return null;
      if (!prior) distinct.set(oid, { oid, size });
    }
    const unique = [...distinct.values()], blobs = new Map<string, VerifiedBlob>();
    for (let cursor = 0; cursor < unique.length;) {
      let bytes = 0;
      const batch: BlobSpec[] = [];
      while (cursor < unique.length && batch.length < maxBlobBatchObjects) {
        const spec = unique[cursor]!, size = frameBytes(spec);
        if (!positive(size)) return null;
        if (batch.length && size > maxBlobBatchBytes - bytes) break;
        batch.push(spec);
        bytes += size;
        cursor++;
      }
      if (signal?.aborted) return null;
      // A single larger object may use its already-proved byte cap. Mixed
      // batches stay under the fixed transcript cap above.
      const result = await exec(['cat-file', '--batch'], signal, bytes, batch.map(({ oid }) => `${oid}\n`).join(''));
      if (signal?.aborted || result.exitCode !== 0) return null;
      const parsed = parseBlobBatch(result.stdout, batch, bytes);
      if (!parsed) return null;
      for (const [i, blob] of parsed.entries()) blobs.set(batch[i]!.oid, blob);
    }
    return blobs;
  }
  async function authorizeSelected(request: Parameters<SourcePorts['authorize']>[0], signal: AbortSignal | undefined, subset: boolean) {
    if (signal?.aborted) return null;
    const requested = collectRequestedSubset(request, subset);
    if (!requested) return null;
    attempted = true;
    const inspected = await inspectSelected(requested, signal);
    if (!inspected || signal?.aborted) return null;
    const { selected } = inspected;
    const blobs = await loadVerifiedBlobs(selected, signal);
    if (!blobs) return null;
    const verified = new Map<string, { ref: SourceRef; bytes: Buffer }>();
    for (const { id, oid, size } of selected) {
      const blob = blobs.get(oid)!;
      const ref = Object.freeze({ id, bytes: size, sha256: blob.sha256 });
      verified.set(id, { ref, bytes: blob.bytes });
    }
    loaded = verified;
    return Object.freeze({ ...scope, sources: Object.freeze([...verified.values()].map(x => x.ref)) });
  }
  return {
    scope, sourcePlanDigest,
    async inspectMetadata(signal) {
      const result = await inspectSelected(sources, signal);
      return result && !signal?.aborted ? { sources: result.selected.length, totalBytes: result.total } : null;
    },
    authorize: (request, signal) => authorizeSelected(request, signal, false),
    authorizeSubset: (request, signal) => authorizeSelected(request, signal, true),
    async *readSource(requestScope, ref, signal) {
      if (signal?.aborted || !matches(requestScope)) return;
      const found = loaded.get(ref.id);
      if (!found || found.ref.bytes !== ref.bytes || found.ref.sha256 !== ref.sha256) return;
      loaded.delete(ref.id);
      // Other authorized IDs may resolve to the same immutable blob buffer.
      yield Buffer.from(found.bytes);
    },
  };
}
