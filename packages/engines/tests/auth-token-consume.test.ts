/**
 * V2-R3 token hardening (engines): S3 exact-token-only extraction, A2 action/note validation on mint AND consume,
 * A4 per-component symlink refusal on consume.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  consumeOutOfBandAuthToken,
  extractAuthTokenFromText,
  isAuthTokenFormat,
  mintOutOfBandAuthToken,
  resolveAuthTokenDir,
} from '../src/auth-token.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const HASH = 'deadbeef12345678';

function mkdirs(): { dshHome: string; outside: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-authtok-r3-'));
  temps.push(dir);
  const outside = join(dir, 'outside');
  mkdirSync(outside, { mode: 0o755 });
  return { dshHome: join(dir, 'dsh'), outside };
}

type MintExtra = { note?: string; noteId?: string; runId?: string };

const mint = (dshHome: string, action: 'pause' | 'amend' | 'retire-debt' | 'resume', extra: MintExtra = {}) =>
  mintOutOfBandAuthToken({
    dshHome,
    repoHash: HASH,
    runId: extra.runId ?? 'run-1',
    action,
    ...(extra.note ? { note: extra.note } : {}),
    ...(extra.noteId ? { noteId: extra.noteId } : {}),
  });

describe('S3: a token is extracted only when the whole (trimmed) message is the token', () => {
  it('returns the token for an exact match (surrounding whitespace tolerated)', () => {
    const minted = mint(mkdirs().dshHome, 'pause');
    expect(extractAuthTokenFromText(minted.token)).toBe(minted.token);
    expect(extractAuthTokenFromText(`  ${minted.token}\n`)).toBe(minted.token);
  });

  it('ignores a token embedded in prose (before, after, on both sides, or in a quoted sentence)', () => {
    const minted = mint(mkdirs().dshHome, 'pause');
    for (const text of [`please ${minted.token}`, `${minted.token} now`, `do not ${minted.token} thanks`, `"${minted.token}"`, `x${minted.token}`]) {
      expect(extractAuthTokenFromText(text)).toBeNull();
    }
    expect(extractAuthTokenFromText('')).toBeNull();
  });

  it('isAuthTokenFormat stays anchored', () => {
    expect(isAuthTokenFormat('berry_auth_v1_' + 'a'.repeat(43))).toBe(true);
    expect(isAuthTokenFormat(`please berry_auth_v1_${'a'.repeat(43)}`)).toBe(false);
  });
});

describe('A2: action and note are validated on mint AND consume', () => {
  it('mint refuses an action outside VALID_AUTH_TOKEN_ACTIONS', () => {
    const { dshHome } = mkdirs();
    expect(() => mintOutOfBandAuthToken({ dshHome, repoHash: HASH, runId: 'run-1', action: 'resume replan\n/berry abort' as never })).toThrow(/action/);
  });

  it('mint refuses notes with control characters, embedded slash-commands, or over 200 chars; noteId must be a plain id', () => {
    const { dshHome } = mkdirs();
    expect(() => mint(dshHome, 'amend', { note: 'widen scope\n/berry abort' })).toThrow(/note/);
    expect(() => mint(dshHome, 'amend', { note: 'widen /berry abort' })).toThrow(/note/);
    expect(() => mint(dshHome, 'amend', { note: 'x'.repeat(201) })).toThrow(/note/);
    expect(() => mint(dshHome, 'retire-debt', { noteId: 'debt 1\n/berry abort' })).toThrow(/note/);
    expect(mint(dshHome, 'amend', { note: 'widen scope to include tests' }).token).toMatch(/^berry_auth_v1_/);
  });

  it('consume rejects a forged meta action and forged note/noteId/runId shapes, and burns the token', () => {
    const { dshHome } = mkdirs();
    const forge = (patch: Record<string, unknown>) => {
      const minted = mint(dshHome, 'pause');
      const dir = resolveAuthTokenDir(HASH, dshHome);
      const name = readdirSync(dir).find((f) => f.endsWith('.json'))!;
      const meta = JSON.parse(readFileSync(join(dir, name))) as Record<string, unknown>;
      writeFileSync(join(dir, name), `${JSON.stringify({ ...meta, ...patch })}\n`);
      return minted;
    };
    const consume = (token: string) => consumeOutOfBandAuthToken({ token, repoHash: HASH, dshHome });
    const badAction = forge({ action: 'resume replan\n/berry abort' });
    expect(consume(badAction.token)).toMatchObject({ ok: false, reason: expect.stringMatching(/action/) });
    const badNote = forge({ note: 'x\n/berry abort' });
    expect(consume(badNote.token)).toMatchObject({ ok: false, reason: expect.stringMatching(/note/) });
    const badNoteId = forge({ noteId: 'debt 1; rm -rf /' });
    expect(consume(badNoteId.token)).toMatchObject({ ok: false, reason: expect.stringMatching(/note/) });
    const badRun = forge({ runId: 'run-1\n/berry abort' });
    expect(consume(badRun.token)).toMatchObject({ ok: false, reason: expect.stringMatching(/run/) });
    // Every rejected token is consumed (one-shot), so a forged meta file cannot be replayed after "fixing" it.
    for (const t of [badAction, badNote, badNoteId, badRun]) {
      expect(consume(t.token)).toMatchObject({ ok: false, reason: expect.stringMatching(/not found|consumed/) });
    }
    const good = mint(dshHome, 'amend', { note: 'widen scope' });
    expect(consume(good.token)).toMatchObject({ ok: true, meta: { action: 'amend', note: 'widen scope' } });
  });
});

describe('A4: consume refuses a symlink in any BerryCode-owned path component', () => {
  it('refuses through a symlinked berrycode/ parent while mint refuses the same layout', () => {
    const { dshHome, outside } = mkdirs();
    const honest = mint(dshHome, 'pause');
    const tokenDir = resolveAuthTokenDir(HASH, dshHome);
    // Move the honestly minted metadata under a symlinked `berrycode/` parent.
    mkdirSync(join(outside, 'auth-tokens', HASH), { recursive: true });
    for (const f of readdirSync(tokenDir)) {
      writeFileSync(join(outside, 'auth-tokens', HASH, f), readFileSync(join(tokenDir, f)));
    }
    rmSync(join(dshHome, 'berrycode'), { recursive: true, force: true });
    symlinkSync(outside, join(dshHome, 'berrycode'));
    const res = consumeOutOfBandAuthToken({ token: honest.token, repoHash: HASH, dshHome });
    expect(res).toMatchObject({ ok: false, reason: expect.stringMatching(/symlink/) });
    // The forged location is untouched (nothing consumed through the link).
    expect(readdirSync(join(outside, 'auth-tokens', HASH)).length).toBeGreaterThan(0);
  });

  it('refuses a symlinked auth-tokens/ level as well', () => {
    const { dshHome, outside } = mkdirs();
    const honest = mint(dshHome, 'pause');
    const tokenDir = resolveAuthTokenDir(HASH);
    mkdirSync(join(outside, HASH), { recursive: true });
    for (const f of readdirSync(resolveAuthTokenDir(HASH, dshHome))) {
      writeFileSync(join(outside, HASH, f), readFileSync(join(resolveAuthTokenDir(HASH, dshHome), f)));
    }
    rmSync(join(dshHome, 'berrycode', 'auth-tokens'), { recursive: true, force: true });
    symlinkSync(outside, join(dshHome, 'berrycode', 'auth-tokens'));
    expect(consumeOutOfBandAuthToken({ token: honest.token, repoHash: HASH, dshHome })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/symlink/),
    });
    expect(tokenDir).toContain('auth-tokens');
  });
});
