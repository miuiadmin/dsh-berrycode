import { createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

export interface CanaryApprovalScope {
  readonly profileId: string;
  readonly sessionId: string;
  readonly publicationId: string;
  readonly receiverId: string;
  readonly sourcePlanDigest: string;
}
export interface CanaryApprovalPayload extends CanaryApprovalScope {
  readonly runId: string;
  readonly notBeforeMs: number;
  readonly expiresAtMs: number;
}
export interface CanaryApprovalFile {
  readonly path: string;
  readonly keyId: string;
  readonly publicKeyPem: string;
}
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const ms = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const maxApprovalMs = 30 * 60 * 1000;
const maxFileBytes = 4096;

export function amplificationCanaryApprovalSigningInput(keyId: string, payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`berry-amplification-canary-approval/v1\0${keyId}\0`, 'ascii'), payload]);
}
function decode(input: unknown, limit: number): Buffer | null {
  if (typeof input !== 'string' || !input || input.length > Math.ceil(limit * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const bytes = Buffer.from(input, 'base64url');
  return bytes.length <= limit && bytes.toString('base64url') === input ? bytes : null;
}
function parse(bytes: Buffer): Record<string, unknown> | null {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return null;
  const value: unknown = JSON.parse(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** A missing, stale, or invalid file never inherits the previous approval.
 * The signing key and scope come only from the host's trusted composition. */
export function createCanaryApprovalFileReader(workspace: string, scope: CanaryApprovalScope, config: CanaryApprovalFile,
  now: () => number = Date.now): (() => string | null) | null {
  const { path, keyId, publicKeyPem } = config;
  const fields = ['profileId', 'sessionId', 'publicationId', 'receiverId', 'sourcePlanDigest'] as const;
  if (!id(keyId) || typeof publicKeyPem !== 'string' || publicKeyPem.length > 4096 ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[\s\S]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(publicKeyPem) ||
      !isAbsolute(path) || !isAbsolute(workspace)) return null;
  const expected = Object.freeze({ ...scope });
  let file: string, verifier;
  try {
    const parent = realpathSync(dirname(path)), root = realpathSync(workspace);
    if (!statSync(root).isDirectory() || !statSync(parent).isDirectory()) return null;
    file = join(parent, basename(path));
    const rel = relative(root, file);
    if (!rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return null;
    verifier = createPublicKey(publicKeyPem);
    if (verifier.asymmetricKeyType !== 'ed25519') return null;
  } catch { return null; }
  const key = verifier;
  return () => {
    try {
      const opened = readApprovalFile(file);
      if (!opened) return null;
      const runId = verifyApprovalData(opened.data, keyId, key, expected, fields, now());
      if (!runId) return null;
      return fileUnchanged(file, opened.stats) ? runId : null;
    } catch { return null; }
  };
}

/** Read the approval file with TOCTOU-resistant fd/stat pairing; null on any anomaly. */
function readApprovalFile(file: string): { data: Buffer; stats: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number } } | null {
  let fd: number | undefined;
  try {
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.size < 1 || entry.size > maxFileBytes) return null;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size) return null;
    const data = Buffer.alloc(opened.size), extra = Buffer.alloc(1);
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, offset);
      if (!n) return null;
      offset += n;
    }
    if (readSync(fd, extra, 0, 1, data.length) !== 0) return null;
    return { data, stats: opened };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Verify signature, fixed scope, and time window of the decoded payload. */
function verifyApprovalData(data: Buffer, keyId: string, key: ReturnType<typeof createPublicKey>, expected: Readonly<CanaryApprovalScope>,
  fields: readonly (keyof CanaryApprovalScope)[], at: number): string | null {
  const envelope = parse(data);
  if (!envelope || Object.keys(envelope).length !== 3 || envelope.keyId !== keyId) return null;
  const payload = decode(envelope.payload, 2048), signature = decode(envelope.signature, 64);
  if (!payload || signature?.length !== 64 || !verify(null, amplificationCanaryApprovalSigningInput(keyId, payload), key, signature)) return null;
  const decoded = parse(payload);
  if (!decoded || Object.keys(decoded).length !== 8 || !fields.every(f => decoded[f] === expected[f])) return null;
  const { runId, notBeforeMs, expiresAtMs } = decoded;
  if (!id(runId) || !ms(at) || !ms(notBeforeMs) || !ms(expiresAtMs) || at < notBeforeMs || at >= expiresAtMs ||
      expiresAtMs - notBeforeMs > maxApprovalMs) return null;
  return runId;
}

/** Post-verification re-stat: the verified bytes must still describe the file on disk. */
function fileUnchanged(file: string, opened: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): boolean {
  const current = lstatSync(file);
  return current.dev === opened.dev && current.ino === opened.ino && current.size === opened.size &&
    current.mtimeMs === opened.mtimeMs && current.ctimeMs === opened.ctimeMs;
}
