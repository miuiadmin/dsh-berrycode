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
export const AUTH_TOKEN_RE = /\bberry_auth_v1_[A-Za-z0-9_-]{32,64}\b/;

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

export function extractAuthTokenFromText(text: string): string | null {
  const match = AUTH_TOKEN_RE.exec(text);
  return match ? match[0] : null;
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

export function pruneExpiredAuthTokens(repoHash: string, dshHome?: string, now = Date.now()): number {
  const dir = resolveAuthTokenDir(repoHash, dshHome);
  if (!existsSync(dir)) return 0;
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

export function mintOutOfBandAuthToken(input: MintAuthTokenInput): MintAuthTokenResult {
  if (!VALID_AUTH_TOKEN_ACTIONS.has(input.action)) {
    throw new Error(`Unsupported auth-token action: ${String(input.action)}`);
  }
  if (input.action === 'amend' && !input.note?.trim()) {
    throw new Error('amend auth-token requires non-empty --note');
  }
  if (input.action === 'retire-debt' && !input.noteId?.trim()) {
    throw new Error('retire-debt auth-token requires non-empty --note-id');
  }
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

export function consumeOutOfBandAuthToken(input: {
  readonly token: string;
  readonly repoHash: string;
  readonly dshHome?: string;
  readonly expectedRunId?: string;
  readonly expectedAction?: AuthTokenAction;
  readonly expectedNoteId?: string;
  readonly now?: number;
}): ConsumeAuthTokenResult {
  const trimmed = input.token.trim();
  if (!isAuthTokenFormat(trimmed)) {
    return { ok: false, reason: 'Invalid berry_auth_v1 token format' };
  }
  const dir = resolveAuthTokenDir(input.repoHash, input.dshHome);
  const tokenHash = sha256Hex(trimmed);
  const metaPath = join(dir, `${tokenHash}.json`);
  if (!existsSync(metaPath)) {
    return { ok: false, reason: 'Auth token not found or already consumed' };
  }
  try {
    assertNotSymlink(dir);
    assertNotSymlink(metaPath);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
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
    if (input.expectedRunId && meta.runId !== input.expectedRunId) {
      return { ok: false, reason: `Auth token bound to run ${meta.runId}, not ${input.expectedRunId}` };
    }
    if (input.expectedAction && meta.action !== input.expectedAction) {
      return { ok: false, reason: `Auth token bound to action ${meta.action}, not ${input.expectedAction}` };
    }
    if (input.expectedNoteId && meta.noteId !== input.expectedNoteId) {
      return { ok: false, reason: `Auth token bound to note ${meta.noteId ?? 'none'}, not ${input.expectedNoteId}` };
    }
    return { ok: true, meta };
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
