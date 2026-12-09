import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { AmplificationHostPorts } from './context-amplification-host.js';

type ArtifactPorts = Pick<AmplificationHostPorts, 'putArtifact' | 'readArtifact'>;
type Ref = Parameters<ArtifactPorts['putArtifact']>[0];
type Scope = Pick<Ref, 'runId' | 'snapshotId'>;
interface ArtifactLimits { readonly maxArtifactBytes: number; readonly maxStoredBytes: number }
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const validId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(s);
const hash = (body: Uint8Array): string => createHash('sha256').update(body).digest('hex');

/** Provision explicitly in a trusted local directory. Limits are logical
 * payload bytes, not a cap on the database file or its journal. */
export function initializeLocalAmplificationArtifacts(path: string, limits: ArtifactLimits): void {
  if (!positive(limits.maxArtifactBytes) || !positive(limits.maxStoredBytes) || limits.maxArtifactBytes > limits.maxStoredBytes) {
    throw new Error('invalid-artifact-limits');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.exec(`CREATE TABLE amplification_artifact_limits (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), max_artifact INTEGER NOT NULL, max_stored INTEGER NOT NULL
    );
    CREATE TABLE amplification_artifacts (
      run_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, digest TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes > 0), body BLOB NOT NULL CHECK (length(body) = bytes),
      PRIMARY KEY (run_id, snapshot_id, digest)
    );`);
    db.prepare('INSERT INTO amplification_artifact_limits VALUES (1, ?, ?)').run(limits.maxArtifactBytes, limits.maxStoredBytes);
    db.exec('COMMIT;');
  } finally { db.close(); }
}

/** The host must authorize scope before opening this scoped capability.
 * Recovery requires the original database; it never provisions a replacement. */
export function openLocalAmplificationArtifacts(path: string, scope: Scope, readOnly = false): ArtifactPorts & { close(): void } {
  const { runId, snapshotId } = scope;
  if (!validId(runId) || !validId(snapshotId) || !existsSync(path)) throw new Error('artifact-store-unavailable');
  const db = new DatabaseSync(path, { readOnly });
  try {
    const limits = db.prepare('SELECT max_artifact, max_stored FROM amplification_artifact_limits WHERE singleton = 1').get();
    const maxArtifact = limits?.max_artifact, maxStored = limits?.max_stored;
    if (!positive(maxArtifact) || !positive(maxStored) || maxArtifact > maxStored) throw new Error('artifact-store-unavailable');
    // The admission predicate and write share one SQL statement; two open
    // connections cannot each commit against the same free payload capacity.
    const insert = db.prepare(`INSERT INTO amplification_artifacts (run_id, snapshot_id, digest, bytes, body)
      SELECT ?, ?, ?, ?, ? WHERE ? <= ? - (SELECT coalesce(sum(bytes), 0) FROM amplification_artifacts)
      ON CONFLICT(run_id, snapshot_id, digest) DO NOTHING`);
    const read = db.prepare(`SELECT body FROM amplification_artifacts
      WHERE run_id = ? AND snapshot_id = ? AND digest = ? AND bytes = ?`);
    const inScope = (ref: Ref): boolean => ref.runId === runId && ref.snapshotId === snapshotId &&
      /^[a-f0-9]{64}$/.test(ref.sha256) && ref.key === ref.sha256 && positive(ref.bytes) && ref.bytes <= maxArtifact;
    function verify(bytes: Uint8Array, ref: Ref): boolean {
      if (bytes.byteLength !== ref.bytes || hash(bytes) !== ref.sha256) return false;
      try {
        const payload = JSON.parse(Buffer.from(bytes).toString('utf8')) as Scope | null;
        return payload?.runId === runId && payload?.snapshotId === snapshotId;
      } catch { return false; }
    }
    function find(ref: Ref): Uint8Array | null {
      const body = read.get(runId, snapshotId, ref.sha256, ref.bytes)?.body;
      return body instanceof Uint8Array && verify(body, ref) ? body : null;
    }
    return {
      close: () => db.close(),
      async putArtifact(ref, body, signal) {
        if (signal?.aborted || !inScope(ref) || Buffer.byteLength(body, 'utf8') !== ref.bytes) return false;
        const bytes = Buffer.from(body, 'utf8');
        if (!verify(bytes, ref)) return false;
        const changed = insert.run(runId, snapshotId, ref.sha256, ref.bytes, bytes, ref.bytes, maxStored).changes;
        // A full store still acknowledges a byte-identical, verified replay.
        return Number(changed) === 1 || find(ref) !== null;
      },
      async *readArtifact(ref, signal) {
        if (signal?.aborted || !inScope(ref)) return;
        const bytes = find(ref);
        if (bytes) yield bytes;
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
