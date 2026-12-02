import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mintOutOfBandAuthToken, resolveAuthTokenDir } from '../src/auth-token.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkdirs(): { dshHome: string; outside: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-authtok-'));
  temps.push(dir);
  const outside = join(dir, 'outside');
  mkdirSync(outside, { mode: 0o755 });
  return { dshHome: join(dir, 'dsh'), outside };
}

const HASH = 'deadbeef12345678';

describe('V2-R14 auth-token storage hardening', () => {
  it('mints into a 0o700 directory and a 0o600 metadata file', () => {
    const { dshHome } = mkdirs();
    const minted = mintOutOfBandAuthToken({ dshHome, repoHash: HASH, runId: 'r1', action: 'pause' });
    expect(statSync(resolveAuthTokenDir(HASH, dshHome)).mode & 0o777).toBe(0o700);
    expect(statSync(minted.metaPath).mode & 0o777).toBe(0o600);
  });

  it('refuses a symlinked token directory without chmodding the symlink target', () => {
    const { dshHome, outside } = mkdirs();
    mkdirSync(join(dshHome, 'berrycode', 'auth-tokens'), { recursive: true });
    symlinkSync(outside, resolveAuthTokenDir(HASH, dshHome));
    expect(() => mintOutOfBandAuthToken({ dshHome, repoHash: HASH, runId: 'r1', action: 'pause' })).toThrow(/symlink/);
    expect(statSync(outside).mode & 0o777).toBe(0o755);
  });

  it('refuses a symlinked ancestor (berrycode/auth-tokens)', () => {
    const { dshHome, outside } = mkdirs();
    mkdirSync(join(dshHome, 'berrycode'), { recursive: true });
    symlinkSync(outside, join(dshHome, 'berrycode', 'auth-tokens'));
    expect(() => mintOutOfBandAuthToken({ dshHome, repoHash: HASH, runId: 'r1', action: 'pause' })).toThrow(/symlink/);
    expect(statSync(outside).mode & 0o777).toBe(0o755);
  });
});
