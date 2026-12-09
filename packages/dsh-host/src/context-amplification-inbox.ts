import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  amplificationPublicationDigest,
  amplificationReplyImageDigest,
  type AmplificationHostPorts,
  type AmplificationPublicationBinding,
  type AmplificationReplyAppender,
} from './context-amplification-host.js';
import type { AmplificationPublicationAuthority, AmplificationPublicationEvidence } from './context-amplification-publication.js';

interface Window { readonly revision: string; readonly remaining: number }
interface InboxOptions extends Window { readonly receiverId: string }
type ContentPorts = Pick<AmplificationHostPorts, 'authorize' | 'readSource' | 'putArtifact' | 'readArtifact' | 'countReply'>;
export interface LocalAmplificationInbox extends AmplificationReplyAppender, AmplificationPublicationAuthority, AmplificationHostPorts {
  readPublished(binding: AmplificationPublicationBinding, scope: { readonly runId: string; readonly snapshotId: string },
    maxBytes: number): string | null;
  /** Bound a later read; this length does not authenticate the receipt body. */
  readPublishedBytes(binding: AmplificationPublicationBinding): number | null;
  sealPublication(binding: AmplificationPublicationBinding): AmplificationPublicationEvidence | null;
  close(): void;
}
const validId = (value: string): boolean => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const validRevision = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const value = work();
    db.exec('COMMIT;');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* do not claim a known outcome */ }
    throw error;
  }
}

/** Explicit provisioning of a dedicated local mailbox database, not the Run store. */
export function initializeLocalAmplificationInbox(path: string, initial: InboxOptions): void {
  if (!validId(initial.receiverId) || !validRevision(initial.revision) || !natural(initial.remaining)) {
    throw new Error('invalid-inbox-window');
  }
  const db = new DatabaseSync(path);
  try {
    transaction(db, () => {
      db.exec(`CREATE TABLE amplification_inbox_window (
        singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
        receiver_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        remaining INTEGER NOT NULL CHECK (remaining >= 0)
      );
      CREATE TABLE amplification_inbox_publications (
        publication_id TEXT NOT NULL PRIMARY KEY,
        image_digest TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('appended', 'sealed-not-written')),
        wire TEXT,
        reply_revision TEXT,
        reply_tokens INTEGER,
        CHECK ((outcome = 'appended' AND wire IS NOT NULL AND reply_revision IS NOT NULL AND reply_tokens IS NOT NULL AND reply_tokens > 0)
          OR (outcome = 'sealed-not-written' AND wire IS NULL AND reply_revision IS NULL AND reply_tokens IS NULL))
      );`);
      db.prepare('INSERT INTO amplification_inbox_window VALUES (1, ?, ?, ?)')
        .run(initial.receiverId, initial.revision, initial.remaining);
    });
  } finally { db.close(); }
}

/** Owns a single local conversation window. A reply and its capacity debit
 * commit together; the sender's separate publication journal may still lag. */
export function openLocalAmplificationInbox(path: string, content: ContentPorts, readOnly = false): LocalAmplificationInbox {
  if (!existsSync(path)) throw new Error('publication-inbox-unavailable');
  const db = new DatabaseSync(path, { readOnly });
  try {
    return prepareInbox(db, content);
  } catch (error) {
    db.close();
    throw error;
  }
}

function prepareInbox(db: DatabaseSync, content: ContentPorts): LocalAmplificationInbox {
  const readWindow = db.prepare('SELECT receiver_id, revision, remaining FROM amplification_inbox_window WHERE singleton = 1');
  const select = db.prepare('SELECT image_digest, outcome FROM amplification_inbox_publications WHERE publication_id = ?');
  const debit = db.prepare(`UPDATE amplification_inbox_window SET remaining = remaining - ?
    WHERE singleton = 1 AND receiver_id = ? AND revision = ? AND remaining >= ?`);
  const insert = db.prepare('INSERT INTO amplification_inbox_publications VALUES (?, ?, ?, ?, ?, ?)');
  const readWire = db.prepare(`SELECT wire, reply_revision, reply_tokens FROM amplification_inbox_publications
    WHERE publication_id = ? AND image_digest = ? AND outcome = 'appended' AND length(CAST(wire AS BLOB)) <= ?`);
  const readWireLength = db.prepare(`SELECT length(CAST(wire AS BLOB)) AS bytes FROM amplification_inbox_publications
    WHERE publication_id = ? AND image_digest = ? AND outcome = 'appended'`);
  const initial = readWindow.get();
  const receiverId = initial?.receiver_id;
  if (typeof receiverId !== 'string' || !validId(receiverId)) throw new Error('publication-inbox-unavailable');
  function loadWindow(): Window | null {
    const row = readWindow.get();
    if (!row || row.receiver_id !== receiverId || !validRevision(row.revision) || !natural(row.remaining)) return null;
    return { revision: row.revision, remaining: row.remaining };
  }
  function valid(binding: AmplificationPublicationBinding): boolean {
    return binding.receiverId === receiverId && validId(binding.publicationId) && /^[a-f0-9]{64}$/.test(binding.imageDigest);
  }
  function receipt(binding: AmplificationPublicationBinding, outcome: unknown): AmplificationPublicationEvidence | null {
    if (outcome !== 'appended' && outcome !== 'sealed-not-written') return null;
    return Object.freeze({ ...binding, outcome });
  }
  return {
    ...content,
    receiverId,
    publicationReceiverId: receiverId,
    close: () => db.close(),
    readReplyWindow: loadWindow,
    appendReplyIfCurrent(reply, signal, publication) {
      if (!publication || !valid(publication) || amplificationPublicationDigest(reply, this) !== publication.imageDigest) {
        return 'not-written';
      }
      if (signal?.aborted) return 'cancelled';
      return transaction(db, () => {
        const window = loadWindow();
        if (!window) return 'window-changed';
        const prior = select.get(publication.publicationId);
        if (prior) return prior.image_digest === publication.imageDigest && prior.outcome === 'appended' ? 'appended' : 'not-written';
        if (window.revision !== reply.revision) return 'window-changed';
        if (reply.tokens > window.remaining) return 'reply-budget';
        if (Number(debit.run(reply.tokens, receiverId, reply.revision, reply.tokens).changes) !== 1) return 'not-written';
        insert.run(publication.publicationId, publication.imageDigest, 'appended', reply.wire, reply.revision, reply.tokens);
        return 'appended';
      });
    },
    async readOutcome(binding, signal) {
      if (signal?.aborted || !valid(binding) || !loadWindow()) return null;
      const row = select.get(binding.publicationId);
      return row?.image_digest === binding.imageDigest ? receipt(binding, row.outcome) : null;
    },
    readPublishedBytes(binding) {
      if (!valid(binding) || !loadWindow()) return null;
      const bytes = readWireLength.get(binding.publicationId, binding.imageDigest)?.bytes;
      return natural(bytes) && bytes > 0 ? bytes : null;
    },
    readPublished(binding, scope, maxBytes) {
      if (!valid(binding) || !natural(maxBytes) || maxBytes === 0 || !loadWindow()) return null;
      const row = readWire.get(binding.publicationId, binding.imageDigest, maxBytes);
      if (!row || typeof row.wire !== 'string' || !validRevision(row.reply_revision) ||
          !natural(row.reply_tokens) || row.reply_tokens === 0) return null;
      const image = { wire: row.wire, revision: row.reply_revision, tokens: row.reply_tokens };
      return amplificationReplyImageDigest(scope, image) === binding.imageDigest ? image.wire : null;
    },
    sealPublication(binding) {
      if (!valid(binding)) return null;
      return transaction(db, () => {
        if (!loadWindow()) return null;
        const prior = select.get(binding.publicationId);
        if (prior) return prior.image_digest === binding.imageDigest ? receipt(binding, prior.outcome) : null;
        insert.run(binding.publicationId, binding.imageDigest, 'sealed-not-written', null, null, null);
        return receipt(binding, 'sealed-not-written');
      });
    },
  };
}
