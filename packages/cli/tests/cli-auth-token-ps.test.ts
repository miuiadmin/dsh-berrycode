/**
 * V2-R3 A1: `berrycode auth-token` must not trust a `ps` found on PATH (a model child process can plant one and get a
 * token minted). ps is invoked by absolute path with a scrubbed environment, and the ppid chain must terminate at pid 1
 * (or at a session leader) or the caller check fails closed. A2: action/note validation on the mint side.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectPpidChain, runCmdAuthToken } from '../src/v2-commands.js';

const temps: string[] = [];
const prevPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = prevPath;
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'berry-cli-ps-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return repo;
}

const deps = (repo: string, dshHome: string, ownerPids: number[]) => ({
  cwd: repo,
  dshHome,
  isTty: true,
  safeReal: (p: string) => realpathSync(p),
  resolveGitInfo: async () => ({ isGit: true, gitCommonDir: join(repo, '.git'), repoRoot: repo }),
  loadActiveOwnerPids: async () => ({ status: 'ok' as const, pids: new Set(ownerPids) }),
});

/** Real grandparent pid (parent of this process's parent) read through the absolute /bin/ps, never via PATH. */
function realGrandParentPid(): number {
  const ppid = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(process.ppid)], { encoding: 'utf8' }).trim());
  return Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(ppid)], { encoding: 'utf8' }).trim());
}

describe('A1: collectPpidChain', () => {
  it('walks the real chain up to pid 1 using the absolute ps binary', () => {
    const res = collectPpidChain();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.chain[0]).toBe(process.ppid);
      expect(res.chain.at(-1)).toBe(1);
    }
  });

  it('rejects a chain that stops before pid 1 without reaching a session leader', () => {
    const parents: Record<number, [number, number]> = { 100: [200, 7], 200: [300, 7], 300: [0, 7] };
    const res = collectPpidChain((pid) => {
      const e = parents[pid];
      return e ? `${e[0]} ${e[1]}` : null;
    }, 100);
    expect(res).toMatchObject({ ok: false, reason: expect.stringMatching(/pid 1|session leader/) });
  });

  it('rejects a ps that errors mid-chain or loops (next === cur)', () => {
    expect(collectPpidChain((pid) => (pid === 100 ? `${pid} 5` : null), 100)).toMatchObject({ ok: false });
    expect(collectPpidChain(() => null, 100)).toMatchObject({ ok: false });
    expect(collectPpidChain(() => 'garbage output', 100)).toMatchObject({ ok: false });
  });

  it('accepts termination at a session leader (pid === sess) and at pid 1', () => {
    // 100 (sess 5) -> 200 (session leader, sess 200) -> ps fails above the leader.
    const leader: Record<number, string> = { 100: '200 5', 200: '300 200' };
    const res = collectPpidChain((pid) => leader[pid] ?? null, 100);
    expect(res).toMatchObject({ ok: true, chain: [100, 200, 300] });
    const toOne: Record<number, string> = { 100: '1 5' };
    expect(collectPpidChain((pid) => toOne[pid] ?? null, 100)).toEqual({ ok: true, chain: [100, 1] });
  });
});

describe('A1: auth-token refuses a planted ps on PATH', () => {
  it('ignores a fake `ps` first on PATH: the real chain contains the grandparent owner pid, so minting is refused', async () => {
    const repo = makeRepo();
    const fakeBin = join(repo, '..', 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    // The planted ps pretends every process is a direct child of pid 1 (hiding the agent host above us).
    writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\necho 1\n');
    chmodSync(join(fakeBin, 'ps'), 0o755);
    process.env.PATH = `${fakeBin}${process.env.PATH ? `:${process.env.PATH}` : ''}`;
    const grand = realGrandParentPid();
    const res = await runCmdAuthToken(['run-1', 'abort'], deps(repo, join(repo, '..', 'dsh'), [grand]));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('refused');
    expect(res.stderr).toContain(String(grand));
    expect(res.stdout).not.toContain('berry_auth_v1_');
  });

  it('still mints for a human whose real chain does not contain any active owner pid', async () => {
    const repo = makeRepo();
    const res = await runCmdAuthToken(['run-1', 'abort'], deps(repo, join(repo, '..', 'dsh'), [424242]));
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('berry_auth_v1_');
  });
});

describe('A2: auth-token mint validates action and note', () => {
  it('refuses an action that is not exactly one of VALID_AUTH_TOKEN_ACTIONS and notes with control chars / slash-commands', async () => {
    const repo = makeRepo();
    const d = deps(repo, join(repo, '..', 'dsh'), []);
    const badAction = await runCmdAuthToken(['run-1', 'resume replan\n/berry abort'], d);
    expect(badAction.exitCode).toBe(1);
    expect(badAction.stderr).toMatch(/Usage: berrycode auth-token/);
    const badNote = await runCmdAuthToken(['run-1', 'amend', '--note', 'widen\n/berry abort'], d);
    expect(badNote.exitCode).toBe(1);
    expect(badNote.stderr).toMatch(/note/);
    const badId = await runCmdAuthToken(['run-1', 'retire-debt', '--note-id', 'x;rm -rf /'], d);
    expect(badId.exitCode).toBe(1);
    expect(badId.stderr).toMatch(/note/);
    const good = await runCmdAuthToken(['run-1', 'amend', '--note', 'widen scope'], d);
    expect(good.exitCode).toBe(0);
  });
});
