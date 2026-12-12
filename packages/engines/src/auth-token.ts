/**
 * BerryCode 2.0 out-of-band human authorization token engine (V2-R14 / P-04).
 *
 * Strictly zero `node:sqlite` dependency so `packages/cli` can import directly
 * while preserving the CLI lazy-SQLite invariant.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const AUTH_TOKEN_PREFIX = 'berry_auth_v1_';
export const AUTH_TOKEN_TTL_MS = 5 * 60_000;
/** Detection / redaction only (a token anywhere in text). Consumption uses the anchored `extractAuthTokenFromText`. */
export const AUTH_TOKEN_RE = /\bberry_auth_v1_[A-Za-z0-9_-]{32,64}\b/;
/** V2-R3 A2: a note is one printable line (no C0/C1 control characters, so no `\n`), 1..200 chars. */
export const AUTH_TOKEN_NOTE_RE = /^[^\u0000-\u001f\u007f-\u009f]{1,200}$/u;
/** V2-R3 A2: ids (runId / noteId) are plain tokens; no whitespace, separators or control characters. */
export const AUTH_TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** V2-R3 A2: a note must not smuggle a slash-command (`/berry abort`) into the command the gate rebuilds from it. */
const SLASH_COMMAND_RE = /\/(?:berry|ultracode|superctx)(?:\s|$)/i;

export type AuthTokenAction = 'amend' | 'pause' | 'resume' | 'replan' | 'abort' | 'cancel' | 'retire-debt';

export const VALID_AUTH_TOKEN_ACTIONS: ReadonlySet<string> = new Set([
  'amend',
  'pause',
  'resume',
  'replan',
  'abort',
  'cancel',
  'retire-debt',
]);

export interface StoredAuthTokenMeta {
  readonly runId: string;
  readonly action: AuthTokenAction;
  readonly note?: string;
  readonly noteId?: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface MintAuthTokenInput {
  readonly dshHome?: string;
  readonly repoHash: string;
  readonly runId: string;
  readonly action: AuthTokenAction;
  readonly note?: string;
  readonly noteId?: string;
  readonly ttlMs?: number;
  readonly now?: number;
}

export interface MintAuthTokenResult {
  readonly token: string;
  readonly tokenHash: string;
  readonly metaPath: string;
  readonly expiresAt: number;
}

export type ConsumeAuthTokenResult =
  | { readonly ok: true; readonly meta: StoredAuthTokenMeta }
  | { readonly ok: false; readonly reason: string };

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function isAuthTokenFormat(raw: string): boolean {
  return /^berry_auth_v1_[A-Za-z0-9_-]{32,64}$/.test(raw.trim());
}

/**
 * V2-R3 S3: a token is consumed ONLY when the (trimmed) message is exactly the token. A token embedded in prose
 * ("please berry_auth_v1_…", a quoted sentence, a pasted log line) is not an authorisation and must not be consumed;
 * the pre-step gate reports it as rejected instead.
 */
export function extractAuthTokenFromText(text: string): string | null {
  const trimmed = text.trim();
  return isAuthTokenFormat(trimmed) ? trimmed : null;
}

/** True when the text merely *contains* a token (control-bearing detection / redaction), without accepting it. */
export function containsAuthToken(text: string): boolean {
  return AUTH_TOKEN_RE.test(text);
}

const resolveTokenHome = (dshHome?: string): string => dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
const safeRepoHash = (repoHash: string): string => repoHash.replace(/[^a-f0-9]/gi, '').slice(0, 32) || 'default';

export function resolveAuthTokenDir(repoHash: string, dshHome?: string): string {
  return join(resolveTokenHome(dshHome), 'berrycode', 'auth-tokens', safeRepoHash(repoHash));
}

/**
 * V2-R14: lstat every BerryCode-owned component (`berrycode`, `auth-tokens`, `<repoHash>`) before creating or
 * chmodding it, so a planted symlink is refused instead of followed. `$DSH_HOME` itself may be a symlink.
 */
function ensurePrivateTokenDir(repoHash: string, dshHome?: string): string {
  let cur = resolveTokenHome(dshHome);
  for (const part of ['berrycode', 'auth-tokens', safeRepoHash(repoHash)]) {
    cur = join(cur, part);
    assertNotSymlink(cur);
    mkdirSync(cur, { recursive: true, mode: 0o700 });
    assertNotSymlink(cur);
  }
  chmodSync(cur, 0o700);
  return cur;
}

function assertNotSymlink(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink in auth-token storage: ${targetPath}`);
  }
}

/** V2-R3 A4: every BerryCode-owned component (`berrycode`, `auth-tokens`, `<repoHash>`) is lstat'd, never followed. */
function tokenPathComponents(repoHash: string, dshHome?: string): string[] {
  const parts: string[] = [];
  let cur = resolveTokenHome(dshHome);
  for (const part of ['berrycode', 'auth-tokens', safeRepoHash(repoHash)]) {
    cur = join(cur, part);
    parts.push(cur);
  }
  return parts;
}

function assertNoSymlinkInTokenPath(repoHash: string, dshHome?: string): void {
  for (const component of tokenPathComponents(repoHash, dshHome)) assertNotSymlink(component);
}

export function pruneExpiredAuthTokens(repoHash: string, dshHome?: string, now = Date.now()): number {
  const dir = resolveAuthTokenDir(repoHash, dshHome);
  if (!existsSync(dir)) return 0;
  assertNoSymlinkInTokenPath(repoHash, dshHome);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const meta = JSON.parse(readFileSync(full, 'utf8')) as Partial<StoredAuthTokenMeta>;
      if (typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) {
        unlinkSync(full);
        removed += 1;
      }
    } catch {
      try {
        unlinkSync(full);
        removed += 1;
      } catch {
        // ignore concurrent cleanup
      }
    }
  }
  return removed;
}

export type AuthTokenMetaProblem = { readonly field: 'action' | 'note' | 'noteId' | 'runId'; readonly reason: string };

/** V2-R3 A2: the single validator shared by mint and consume, so the gate can trust a consumed meta file. */
const ID_REASONS = { runId: 'must be a plain identifier', noteId: 'must be a plain identifier (letters, digits, . _ -)' } as const;

const idProblem = (field: 'runId' | 'noteId', value: unknown): AuthTokenMetaProblem | null =>
  typeof value === 'string' && AUTH_TOKEN_ID_RE.test(value)
    ? null
    : { field, reason: `Invalid auth-token ${field}: ${ID_REASONS[field]} (${JSON.stringify(value) ?? 'missing'})` };

const noteProblem = (note: unknown): AuthTokenMetaProblem | null =>
  typeof note === 'string' && AUTH_TOKEN_NOTE_RE.test(note) && !SLASH_COMMAND_RE.test(note)
    ? null
    : { field: 'note', reason: 'Invalid auth-token note: must be 1..200 printable characters on one line, without a slash-command' };

export function validateAuthTokenMeta(meta: {
  readonly runId?: unknown;
  readonly action?: unknown;
  readonly note?: unknown;
  readonly noteId?: unknown;
}): AuthTokenMetaProblem | null {
  if (typeof meta.action !== 'string' || !VALID_AUTH_TOKEN_ACTIONS.has(meta.action)) {
    return { field: 'action', reason: `Unsupported auth-token action: ${JSON.stringify(meta.action) ?? 'missing'}` };
  }
  const id = idProblem('runId', meta.runId) ?? (meta.noteId === undefined ? null : idProblem('noteId', meta.noteId));
  if (id) return id;
  return meta.note === undefined ? null : noteProblem(meta.note);
}

export function mintOutOfBandAuthToken(input: MintAuthTokenInput): MintAuthTokenResult {
  if (typeof input.action !== 'string' || !VALID_AUTH_TOKEN_ACTIONS.has(input.action)) {
    throw new Error(`Unsupported auth-token action: ${String(input.action)}`);
  }
  if (input.action === 'amend' && !input.note?.trim()) {
    throw new Error('amend auth-token requires non-empty --note');
  }
  if (input.action === 'retire-debt' && !input.noteId?.trim()) {
    throw new Error('retire-debt auth-token requires non-empty --note-id');
  }
  const problem = validateAuthTokenMeta({
    runId: input.runId,
    action: input.action,
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.noteId !== undefined ? { noteId: input.noteId } : {}),
  });
  if (problem) throw new Error(problem.reason);
  const now = input.now ?? Date.now();
  const ttlMs = Math.max(1_000, Math.min(input.ttlMs ?? AUTH_TOKEN_TTL_MS, 30 * 60_000));
  const dir = ensurePrivateTokenDir(input.repoHash, input.dshHome);
  pruneExpiredAuthTokens(input.repoHash, input.dshHome, now);

  const token = `${AUTH_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(token);
  const metaPath = join(dir, `${tokenHash}.json`);
  const expiresAt = now + ttlMs;
  const meta: StoredAuthTokenMeta = {
    runId: input.runId,
    action: input.action,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    ...(input.noteId?.trim() ? { noteId: input.noteId.trim() } : {}),
    issuedAt: now,
    expiresAt,
  };
  writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(metaPath, 0o600);
  return { token, tokenHash, metaPath, expiresAt };
}

type ConsumeInput = {
  readonly expectedRunId?: string;
  readonly expectedAction?: AuthTokenAction;
  readonly expectedNoteId?: string;
};

/** The caller's expected (run, action, noteId) must match what the token was minted for; null when they agree. */
function bindingMismatch(input: ConsumeInput, meta: StoredAuthTokenMeta): string | null {
  if (input.expectedRunId && meta.runId !== input.expectedRunId) {
    return `Auth token bound to run ${meta.runId}, not ${input.expectedRunId}`;
  }
  if (input.expectedAction && meta.action !== input.expectedAction) {
    return `Auth token bound to action ${meta.action}, not ${input.expectedAction}`;
  }
  if (input.expectedNoteId && meta.noteId !== input.expectedNoteId) {
    return `Auth token bound to note ${meta.noteId ?? 'none'}, not ${input.expectedNoteId}`;
  }
  return null;
}

export function consumeOutOfBandAuthToken(input: {
  readonly token: string;
  readonly repoHash: string;
  readonly dshHome?: string;
  readonly now?: number;
} & ConsumeInput): ConsumeAuthTokenResult {
  const trimmed = input.token.trim();
  if (!isAuthTokenFormat(trimmed)) {
    return { ok: false, reason: 'Invalid berry_auth_v1 token format' };
  }
  const dir = resolveAuthTokenDir(input.repoHash, input.dshHome);
  const tokenHash = sha256Hex(trimmed);
  const metaPath = join(dir, `${tokenHash}.json`);
  try {
    // V2-R3 A4: same per-component lstat as mint, so a symlinked `berrycode/` or `auth-tokens/` parent is refused
    // before anything below it is read or renamed (existsSync would happily follow the link).
    assertNoSymlinkInTokenPath(input.repoHash, input.dshHome);
    assertNotSymlink(metaPath);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!existsSync(metaPath)) {
    return { ok: false, reason: 'Auth token not found or already consumed' };
  }

  const claimedPath = `${metaPath}.consumed.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    renameSync(metaPath, claimedPath);
  } catch {
    return { ok: false, reason: 'Auth token already consumed by a concurrent caller' };
  }

  try {
    const raw = readFileSync(claimedPath, 'utf8');
    const meta = JSON.parse(raw) as StoredAuthTokenMeta;
    const now = input.now ?? Date.now();
    if (!meta || typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) {
      return { ok: false, reason: 'Auth token expired' };
    }
    // V2-R3 A2: a meta file is untrusted input until its shape matches what mint would have written.
    const problem = validateAuthTokenMeta(meta);
    if (problem) {
      return { ok: false, reason: `Auth token metadata rejected (${problem.field}): ${problem.reason}` };
    }
    const mismatch = bindingMismatch(input, meta);
    return mismatch ? { ok: false, reason: mismatch } : { ok: true, meta };
  } catch (err) {
    return { ok: false, reason: `Malformed auth token metadata: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    try {
      unlinkSync(claimedPath);
    } catch {
      // already unlinked
    }
  }
}

export function assertHumanCliCaller(options: {
  readonly isTty: boolean;
  readonly ppidChain: readonly number[];
  readonly activeOwnerPids: ReadonlySet<number>;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!options.isTty) {
    return { ok: false, reason: 'berrycode auth-token requires an interactive human TTY (stdin & stdout)' };
  }
  if (options.ppidChain.length === 0 || options.ppidChain[0] === 1) {
    return { ok: false, reason: 'berrycode auth-token refused for detached/double-forked process (ppid=1)' };
  }
  for (const pid of options.ppidChain) {
    if (options.activeOwnerPids.has(pid)) {
      return {
        ok: false,
        reason: `berrycode auth-token refused: caller descends from active agent host pid ${pid}`,
      };
    }
  }
  return { ok: true };
}
