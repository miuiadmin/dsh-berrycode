import { closeSync, linkSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeLocalAmplificationArtifacts } from './context-amplification-artifacts.js';
import { initializeLocalAmplificationInbox } from './context-amplification-inbox.js';
import { initializeLocalAmplificationPublicationJournal } from './context-amplification-publication.js';

function location(workspaceRoot: unknown, path: unknown) {
  if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot) || typeof path !== 'string' || !isAbsolute(path)) return null;
  try {
    const root = realpathSync(workspaceRoot), name = basename(path);
    if (!name.endsWith('.sqlite') || !statSync(root).isDirectory()) return null;
    const parent = realpathSync(dirname(path));
    if (!statSync(parent).isDirectory()) return null;
    const target = join(parent, name), rel = relative(root, target);
    if (!rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return null;
    return { parent, target };
  } catch { return null; }
}

/** Publish a complete fresh database under a new name, never replace a file. */
function provisionDatabase(workspaceRoot: unknown, path: unknown, initialize: (file: string) => void):
  'created' | 'exists' | 'unavailable' | 'invalid-config' {
  const resolved = location(workspaceRoot, path);
  if (!resolved) return 'invalid-config';
  const { parent, target } = resolved;

  let staging: string | undefined;
  try {
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      try {
        lstatSync(target + suffix);
        return 'exists';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    staging = mkdtempSync(join(parent, '.berry-amplification-init-'));
    const fresh = join(staging, 'journal.sqlite');
    closeSync(openSync(fresh, 'wx', 0o600));
    initialize(fresh);
    // Atomic no-replace publication. A competing initializer can only win
    // with a fully initialized file; no partially created target is exposed.
    linkSync(fresh, target);
    return 'created';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'unavailable';
  } finally {
    if (staging) {
      try { rmSync(staging, { recursive: true, force: true }); }
      catch { /* The database publication outcome is already determined. */ }
    }
  }
}

export function provisionAmplificationJournal(workspaceRoot: unknown, path: unknown) {
  const result = provisionDatabase(workspaceRoot, path, initializeLocalAmplificationPublicationJournal);
  return result === 'invalid-config' ? result : `journal-${result}` as const;
}

const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
function configRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function inboxConfig(value: unknown) {
  const config = configRecord(value);
  if (!config) return null;
  const { path, receiverId, revision, remaining } = config;
  return Object.keys(config).length === 4 && typeof path === 'string' && typeof receiverId === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(receiverId) && typeof revision === 'string' && revision.trim() && revision.length <= 128 &&
      integer(remaining) && remaining >= 0 ? { path, receiverId, revision, remaining } : null;
}
function artifactsConfig(value: unknown) {
  const config = configRecord(value);
  if (!config) return null;
  const { path, maxArtifactBytes, maxStoredBytes } = config;
  return Object.keys(config).length === 3 && typeof path === 'string' && integer(maxArtifactBytes) && integer(maxStoredBytes) &&
    maxArtifactBytes > 0 && maxArtifactBytes <= maxStoredBytes ? { path, maxArtifactBytes, maxStoredBytes } : null;
}

export function provisionAmplificationReceiverStore(kind: 'inbox' | 'artifacts', workspaceRoot: unknown, value: unknown) {
  if (kind === 'inbox') {
    const config = inboxConfig(value);
    if (!config) return 'invalid-config';
    const result = provisionDatabase(workspaceRoot, config.path, file => initializeLocalAmplificationInbox(file, config));
    return result === 'invalid-config' ? result : `inbox-${result}` as const;
  }
  const config = artifactsConfig(value);
  if (!config) return 'invalid-config';
  const result = provisionDatabase(workspaceRoot, config.path, file => initializeLocalAmplificationArtifacts(file, config));
  return result === 'invalid-config' ? result : `artifacts-${result}` as const;
}

/** Local CLI preflight for profiles that declare the receiver stores. No
 * initialization, capacity reset, material reads or network are performed. */
export function inspectAmplificationReception(workspaceRoot: string, journal: string, inboxSpec: unknown, artifactsSpec: unknown):
  'configured' | 'invalid-config' | 'journal-unavailable' | 'inbox-unavailable' | 'inbox-window-empty' | 'artifacts-unavailable' {
  const inbox = inboxConfig(inboxSpec), artifacts = artifactsConfig(artifactsSpec);
  if (!inbox || !artifacts) return 'invalid-config';
  const locations = [journal, inbox.path, artifacts.path].map(path => location(workspaceRoot, path)?.target);
  if (locations.some(path => !path) || new Set(locations).size !== 3) return 'invalid-config';
  const seen = new Set<string>();
  const file = (path: string) => {
    const stat = lstatSync(path);
    const identity = `${stat.dev}:${stat.ino}`;
    if (!stat.isFile() || seen.has(identity)) throw new Error('unproved-storage');
    seen.add(identity);
  };
  try { file(locations[0]!); } catch { return 'journal-unavailable'; }
  try {
    file(locations[1]!);
    const db = new DatabaseSync(locations[1]!, { readOnly: true });
    try {
      db.prepare('SELECT publication_id, image_digest, outcome, wire, reply_revision, reply_tokens FROM amplification_inbox_publications LIMIT 0');
      const row = db.prepare('SELECT receiver_id, revision, remaining FROM amplification_inbox_window WHERE singleton = 1').get();
      if (row?.receiver_id !== inbox.receiverId || row.revision !== inbox.revision || !integer(row.remaining) ||
          row.remaining < 0 || row.remaining > inbox.remaining) return 'inbox-unavailable';
      if (row.remaining === 0) return 'inbox-window-empty';
    } finally { db.close(); }
  } catch { return 'inbox-unavailable'; }
  try {
    file(locations[2]!);
    const db = new DatabaseSync(locations[2]!, { readOnly: true });
    try {
      db.prepare('SELECT run_id, snapshot_id, digest, bytes, body FROM amplification_artifacts LIMIT 0');
      const row = db.prepare('SELECT max_artifact, max_stored FROM amplification_artifact_limits WHERE singleton = 1').get();
      if (row?.max_artifact !== artifacts.maxArtifactBytes || row.max_stored !== artifacts.maxStoredBytes) return 'artifacts-unavailable';
    } finally { db.close(); }
  } catch { return 'artifacts-unavailable'; }
  return 'configured';
}
