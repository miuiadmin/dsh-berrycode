import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearStaleGitLocks,
  LOG_DIR_MAX_BYTES,
  readTailRedacted,
  recoverCrashNonDestructively,
  RECOVERY_BRIEFING_MAX_BYTES,
  redactSensitiveText,
  RING_LOG_HEAD_BYTES,
  RING_LOG_TAIL_BYTES,
  writeRingLog,
} from '../src/forensics.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(files: Record<string, string>): string {
  const dir = makeTempDir('berry-forensics-');
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Test User']);
  gitSync(dir, ['config', 'user.email', 'test@example.com']);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('forensics constants & redactSensitiveText', () => {
  it('exports expected byte budgets', () => {
    expect(RECOVERY_BRIEFING_MAX_BYTES).toBe(1536);
    expect(RING_LOG_HEAD_BYTES).toBe(16 * 1024);
    expect(RING_LOG_TAIL_BYTES).toBe(64 * 1024);
    expect(LOG_DIR_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  it('redacts PEM private keys, sk-/ghp_/AKIA tokens, Bearer headers, and KEY/TOKEN/SECRET/PASSWORD assignments', () => {
    const sample = [
      'safe line: unit u-1 failed at src/app.ts:12',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEAsupersecretkeymaterial1234567890',
      '-----END RSA PRIVATE KEY-----',
      '-----BEGIN PRIVATE KEY-----\nabcdef123456\n-----END PRIVATE KEY-----',
      'openai=sk-proj-abc1234567890XYZ_',
      'github=ghp_1234567890abcdef1234567890',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecret.sig123',
      'FOO_TOKEN=my_raw_token_987',
      'API_SECRET="quoted secret value"',
      "DB_PASSWORD: 'p@ssword123'",
      'SIGNING_KEY=hexdeadbeef1234',
    ].join('\n');

    const redacted = redactSensitiveText(sample);

    expect(redacted).toContain('safe line: unit u-1 failed at src/app.ts:12');
    expect(redacted).toContain('FOO_TOKEN=[REDACTED]');
    expect(redacted).toContain('API_SECRET=[REDACTED]');
    expect(redacted).toContain('DB_PASSWORD: [REDACTED]');
    expect(redacted).toContain('SIGNING_KEY=[REDACTED]');
    expect(redacted).toContain('Authorization: Bearer [REDACTED]');
    for (const leaked of [
      'BEGIN RSA PRIVATE KEY',
      'supersecretkeymaterial',
      'abcdef123456',
      'sk-proj-abc1234567890XYZ_',
      'ghp_1234567890abcdef1234567890',
      'AKIAIOSFODNN7EXAMPLE',
      'eyJhbGciOiJIUzI1NiJ9',
      'my_raw_token_987',
      'quoted secret value',
      'p@ssword123',
      'hexdeadbeef1234',
    ]) {
      expect(redacted).not.toContain(leaked);
    }
  });

  it('redacts truncated PEM private key blocks without an END footer while keeping trailing text after complete blocks', () => {
    const truncated = [
      'safe prefix before crash',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
      'truncated-without-end-footer-secret-material',
    ].join('\n');

    const redactedTruncated = redactSensitiveText(truncated);
    expect(redactedTruncated).toBe('safe prefix before crash\n[REDACTED]');
    expect(redactedTruncated).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(redactedTruncated).not.toContain('truncated-without-end-footer-secret-material');

    const completeWithSuffix = [
      'before',
      '-----BEGIN EC PRIVATE KEY-----\nSECRET_EC_BODY\n-----END EC PRIVATE KEY-----',
      'after-safe-line',
    ].join('\n');
    const redactedComplete = redactSensitiveText(completeWithSuffix);
    expect(redactedComplete).toBe('before\n[REDACTED]\nafter-safe-line');
    expect(redactedComplete).not.toContain('SECRET_EC_BODY');
  });
});

describe('writeRingLog & readTailRedacted', () => {
  it('caps oversized writes to 16KB head + marker + 64KB tail and preserves small writes', () => {
    const dir = makeTempDir('berry-ring-');
    const smallPath = path.join(dir, 'small.log');
    writeRingLog(smallPath, 'hello small log');
    expect(fs.readFileSync(smallPath, 'utf8')).toBe('hello small log');

    const head = 'H'.repeat(RING_LOG_HEAD_BYTES);
    const middle = 'M'.repeat(30_000);
    const tail = 'T'.repeat(RING_LOG_TAIL_BYTES);
    const bigPath = path.join(dir, 'big.log');
    writeRingLog(bigPath, head + middle + tail);

    const written = fs.readFileSync(bigPath, 'utf8');
    expect(written.startsWith(head)).toBe(true);
    expect(written.endsWith(tail)).toBe(true);
    expect(written).toContain('\n...[RING_TRUNCATED]...\n');
    expect(written).not.toContain('MMMMM');
    expect(Buffer.byteLength(written, 'utf8')).toBe(
      RING_LOG_HEAD_BYTES + Buffer.byteLength('\n...[RING_TRUNCATED]...\n', 'utf8') + RING_LOG_TAIL_BYTES,
    );
  });

  it('prunes oldest .log files by mtime when directory exceeds logDirMaxBytes', () => {
    const dir = makeTempDir('berry-lru-');
    const keepNonLog = path.join(dir, 'notes.txt');
    fs.writeFileSync(keepNonLog, 'x'.repeat(2000));

    const f1 = path.join(dir, 'run-1.log');
    const f2 = path.join(dir, 'run-2.log');
    const f3 = path.join(dir, 'run-3.log');
    fs.writeFileSync(f1, '1'.repeat(1000));
    fs.writeFileSync(f2, '2'.repeat(1000));
    const now = Date.now() / 1000;
    fs.utimesSync(f1, now - 300, now - 300);
    fs.utimesSync(f2, now - 200, now - 200);

    // Budget 2200B: f1(1000) + f2(1000) + f3(1000) = 3000B -> prune oldest f1, keep f2 & f3
    writeRingLog(f3, '3'.repeat(1000), 2200);

    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.existsSync(f2)).toBe(true);
    expect(fs.existsSync(f3)).toBe(true);
    expect(fs.existsSync(keepNonLog)).toBe(true);
  });

  it('seeks to last 4KB and returns redacted tail', () => {
    const dir = makeTempDir('berry-tail-');
    const logPath = path.join(dir, 'crash.log');
    const earlyMarker = 'EARLY_HEAD_SHOULD_NOT_BE_READ';
    const tailSecret = 'crash: API_SECRET=topsecret999 sk-live1234567890abcdef END_MARKER';
    const content = earlyMarker + 'A'.repeat(12_000) + '\n' + tailSecret;
    fs.writeFileSync(logPath, content, 'utf8');

    const tail = readTailRedacted(logPath);
    expect(tail).not.toContain(earlyMarker);
    expect(tail).toContain('END_MARKER');
    expect(tail).toContain('API_SECRET=[REDACTED]');
    expect(tail).not.toContain('topsecret999');
    expect(tail).not.toContain('sk-live1234567890abcdef');
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(4096);
    expect(readTailRedacted(path.join(dir, 'missing.log'))).toBe('');
  });
});

describe('clearStaleGitLocks', () => {
  it('clears dead-PID, numeric-PID and stale ownerless locks while preserving live-PID and fresh ownerless locks', () => {
    const repo = initRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const indexLock = path.join(repo, '.git', 'index.lock');
    const headLock = path.join(repo, '.git', 'HEAD.lock');
    const liveLock = path.join(repo, '.git', 'packed-refs.lock');
    const refLock = path.join(repo, '.git', 'refs', 'heads', 'main.lock');

    fs.writeFileSync(indexLock, '', 'utf8');
    const staleSec = Date.now() / 1000 - 120;
    fs.utimesSync(indexLock, staleSec, staleSec);
    fs.writeFileSync(headLock, 'pid=999999\n', 'utf8');
    fs.writeFileSync(liveLock, `{"pid":${process.pid}}\n`, 'utf8');
    fs.writeFileSync(refLock, '888888', 'utf8');

    const cleared = clearStaleGitLocks(repo, (pid) => pid === process.pid);

    // 统一裁决（W100）：带 pid 的锁按属主存活判定回收；无主锁仅当 mtime 年龄 ≥ 60s 才回收，未过龄保留，且从不探 PID 0。
    expect(cleared).toEqual(['.git/HEAD.lock', '.git/index.lock', '.git/refs/heads/main.lock']);
    expect(fs.existsSync(indexLock)).toBe(false);
    expect(fs.existsSync(headLock)).toBe(false);
    expect(fs.existsSync(refLock)).toBe(false);
    expect(fs.existsSync(liveLock)).toBe(true);
  });

  it('age-gates a PID-less .git/index.lock at the 60s boundary without calling isPidAlive(0)', () => {
    const repo = initRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const indexLock = path.join(repo, '.git', 'index.lock');
    fs.writeFileSync(indexLock, '', 'utf8');

    const seenPids: number[] = [];
    const probe = (pid: number): boolean => {
      seenPids.push(pid);
      return false;
    };

    // Fresh PID-less lock is always preserved (with custom probe or default).
    expect(clearStaleGitLocks(repo, probe)).toEqual([]);
    expect(clearStaleGitLocks(repo)).toEqual([]);
    expect(seenPids).toEqual([]);
    expect(fs.existsSync(indexLock)).toBe(true);

    // 30s < STALE_LOCK_AGE_MS (60s): still preserved, and probe(0) is never called.
    const underAgeSec = Date.now() / 1000 - 30;
    fs.utimesSync(indexLock, underAgeSec, underAgeSec);
    expect(clearStaleGitLocks(repo, probe)).toEqual([]);
    expect(seenPids).toEqual([]);
    expect(fs.existsSync(indexLock)).toBe(true);

    // 120s > STALE_LOCK_AGE_MS: the ownerless lock is reclaimed by age alone, still without probing PID 0.
    const expiredSec = Date.now() / 1000 - 120;
    fs.utimesSync(indexLock, expiredSec, expiredSec);
    expect(clearStaleGitLocks(repo, probe)).toEqual(['.git/index.lock']);
    expect(seenPids).toEqual([]);
    expect(fs.existsSync(indexLock)).toBe(false);
  });
});

describe('recoverCrashNonDestructively', () => {
  it('recovers real temp Git repo non-destructively in < 2s while preserving WIP and capping briefing <= 1536B', async () => {
    const repo = initRepo({
      'src/managed.ts': 'export const v = 1;\n',
      'src/human-wip.ts': 'export const wip = 0;\n',
      'src/other-wip.ts': 'export const other = 0;\n',
    });
    const headBefore = gitSync(repo, ['rev-parse', 'HEAD']);
    const branchBefore = gitSync(repo, ['symbolic-ref', 'HEAD']);

    // Simulate pre-run human WIP + mid-run dirty edits + untracked managed temp file + stale lock
    fs.writeFileSync(path.join(repo, 'src/human-wip.ts'), 'export const wip = 42; // human draft\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/other-wip.ts'), 'export const other = 99; // untouched\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/managed.ts'), 'export const v = 999; // crashed partial edit\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/new-managed.ts'), 'export const orphan = true;\n', 'utf8');
    const staleIndexLock = path.join(repo, '.git', 'HEAD.lock');
    fs.writeFileSync(staleIndexLock, 'pid=999999\n', 'utf8');

    const logDir = makeTempDir('berry-logs-');
    const logPath = path.join(logDir, 'run.log');
    const noisyLog = [
      'noise '.repeat(1200),
      '-----BEGIN RSA PRIVATE KEY-----\nMIIE_CRASH_KEY_123456\n-----END RSA PRIVATE KEY-----',
      'fatal: Bearer eyJhbGciOiJIUzI1NiJ9.crashsecret.payload',
      'API_SECRET=ultra_secret_value sk-crash1234567890abcdef ghp_abcdef12345678901234 AKIAIOSFODNN7EXAMPLE',
      'last line before SIGKILL: unit u-7 failed',
    ].join('\n');
    writeRingLog(logPath, noisyLog);

    const t0 = performance.now();
    const plan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-crash-01',
      state: 'EXECUTING',
      activeUnitId: 'u-7',
      managedPaths: ['src/managed.ts', 'src/new-managed.ts', 'src/human-wip.ts'],
      preRunWipPaths: ['src/human-wip.ts'],
      logPath,
      lastEventsSummary: [
        'transition EXECUTING with FOO_TOKEN=event_secret_999',
        'crash detected on u-7',
      ],
      isPidAlive: () => false,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(2000);
    expect(plan.clearedLocks).toEqual(['.git/HEAD.lock']);
    expect(fs.existsSync(staleIndexLock)).toBe(false);

    // Branch HEAD never moved
    expect(gitSync(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(gitSync(repo, ['symbolic-ref', 'HEAD'])).toBe(branchBefore);

    // Dirty tree was snapshotted to refs/berrycode/crash/<runId>/<ts>
    expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-crash-01\/[0-9]+(?:-[0-9]+)?$/);
    const snapManaged = gitSync(repo, ['show', `${plan.crashRef!}:src/managed.ts`]);
    const snapUntracked = gitSync(repo, ['show', `${plan.crashRef!}:src/new-managed.ts`]);
    expect(snapManaged).toContain('crashed partial edit');
    expect(snapUntracked).toContain('orphan = true');

    // Managed files restored, pre-run human WIP 100% preserved and unstaged
    expect(plan.restoredPaths).toEqual(['src/managed.ts']);
    expect(plan.deletedPaths).toEqual(['src/new-managed.ts']);
    expect(plan.preservedWipPaths).toEqual(['src/human-wip.ts', 'src/other-wip.ts']);
    expect(fs.readFileSync(path.join(repo, 'src/managed.ts'), 'utf8')).toBe('export const v = 1;\n');
    expect(fs.existsSync(path.join(repo, 'src/new-managed.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'src/human-wip.ts'), 'utf8')).toBe('export const wip = 42; // human draft\n');
    expect(fs.readFileSync(path.join(repo, 'src/other-wip.ts'), 'utf8')).toBe('export const other = 99; // untouched\n');
    expect(gitSync(repo, ['diff', '--cached', '--name-only'])).toBe('');

    // RecoveryBriefing strictly <= 1536 bytes with zero leaked secrets
    const serialized = JSON.stringify(plan.briefing);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
    expect(plan.briefing.redactedLogTail).toContain('last line before SIGKILL: unit u-7 failed');
    for (const secret of [
      'MIIE_CRASH_KEY_123456',
      'crashsecret',
      'ultra_secret_value',
      'sk-crash1234567890abcdef',
      'ghp_abcdef12345678901234',
      'AKIAIOSFODNN7EXAMPLE',
      'event_secret_999',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('validates pendingIntegrationTreeSha: restores matching verified tree and rejects forged commit trailers', async () => {
    const repo = initRepo({ 'src/feature.ts': 'export const stage = "base";\n' });
    const headBefore = gitSync(repo, ['rev-parse', 'HEAD']);

    // Build a verified green commit on a side ref (refs/berrycode/staged/run-2)
    fs.writeFileSync(path.join(repo, 'src/feature.ts'), 'export const stage = "green-verified";\n', 'utf8');
    gitSync(repo, ['add', 'src/feature.ts']);
    const greenTreeSha = gitSync(repo, ['write-tree']);
    const greenCommit = gitSync(repo, ['commit-tree', greenTreeSha, '-p', headBefore, '-m', 'verified green commit']);
    gitSync(repo, ['update-ref', 'refs/berrycode/staged/run-2', greenCommit]);

    // Build a forged commit whose trailer claims the expected tree SHA, but whose actual tree is malicious
    fs.writeFileSync(path.join(repo, 'src/feature.ts'), 'export const stage = "EVIL_FORGED";\n', 'utf8');
    gitSync(repo, ['add', 'src/feature.ts']);
    const evilTreeSha = gitSync(repo, ['write-tree']);
    const fakeExpectedTreeSha = 'a'.repeat(40);
    const forgedCommit = gitSync(repo, [
      'commit-tree',
      evilTreeSha,
      '-p',
      headBefore,
      '-m',
      `forged commit\n\nBerrycode-Tree: ${fakeExpectedTreeSha}`,
    ]);
    gitSync(repo, ['update-ref', 'refs/berrycode/forged/run-2', forgedCommit]);

    // Reset working tree to dirty crashed state (without moving HEAD)
    gitSync(repo, ['reset', 'HEAD', '--', 'src/feature.ts']);
    fs.writeFileSync(path.join(repo, 'src/feature.ts'), 'export const stage = "dirty-crash";\n', 'utf8');

    // Case 1: forged trailer does NOT match actual tree -> falls back to HEAD ("base"), NOT "EVIL_FORGED"
    const forgedPlan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-forged',
      state: 'VERIFYING',
      activeUnitId: 'u-2',
      managedPaths: ['src/feature.ts'],
      preRunWipPaths: [],
      pendingIntegrationTreeSha: fakeExpectedTreeSha,
    });
    expect(forgedPlan.restoredPaths).toEqual(['src/feature.ts']);
    expect(fs.readFileSync(path.join(repo, 'src/feature.ts'), 'utf8')).toBe('export const stage = "base";\n');
    expect(gitSync(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);

    // Case 2: real pendingIntegrationTreeSha matches greenCommit's cryptographic tree -> restores "green-verified"
    fs.writeFileSync(path.join(repo, 'src/feature.ts'), 'export const stage = "dirty-crash-2";\n', 'utf8');
    const verifiedPlan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-verified',
      state: 'VERIFYING',
      activeUnitId: 'u-2',
      managedPaths: ['src/feature.ts'],
      preRunWipPaths: [],
      pendingIntegrationTreeSha: greenTreeSha,
    });
    expect(verifiedPlan.restoredPaths).toEqual(['src/feature.ts']);
    expect(fs.readFileSync(path.join(repo, 'src/feature.ts'), 'utf8')).toBe('export const stage = "green-verified";\n');
    expect(gitSync(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('strictly caps RecoveryBriefing <= 1536B even when metadata lists and log tail are huge', async () => {
    const repo = initRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const logDir = makeTempDir('berry-huge-');
    const logPath = path.join(logDir, 'huge.log');
    fs.writeFileSync(logPath, '🚀中文日志-'.repeat(1000), 'utf8');

    const plan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-huge-briefing',
      state: 'PAUSED',
      activeUnitId: 'u-99',
      managedPaths: ['src/a.ts'],
      preRunWipPaths: Array.from({ length: 40 }, (_, i) => `src/deep/nested/wip-file-${i}.ts`),
      lastEventsSummary: Array.from({ length: 40 }, (_, i) => `event-${i}: ${'x'.repeat(80)}`),
      logPath,
    });

    const bytes = Buffer.byteLength(JSON.stringify(plan.briefing), 'utf8');
    expect(bytes).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
  });

  it('removes broken symlinks in managedPaths via lstatSync and ignores ../outside traversal paths', async () => {
    const repo = initRepo({ 'src/a.ts': 'export const a = 1;\n', 'outside.txt': 'inside-file\n' });
    const outsideFile = path.join(path.dirname(repo), `berry-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'do-not-delete\n', 'utf8');
    const brokenLink = path.join(repo, 'src/broken-link');
    fs.symlinkSync(path.join(repo, 'nonexistent-target'), brokenLink);

    try {
      fs.writeFileSync(path.join(repo, 'outside.txt'), 'dirty-inside-wip\n', 'utf8');
      const plan = await recoverCrashNonDestructively({
        repoRoot: repo,
        runId: 'run-symlink-traversal',
        state: 'EXECUTING',
        activeUnitId: 'u-1',
        managedPaths: ['src/broken-link', `../${path.basename(outsideFile)}`, '../outside.txt'],
        preRunWipPaths: [],
      });

      expect(plan.restoredPaths).toEqual([]);
      expect(plan.deletedPaths).toEqual(['src/broken-link']);
      expect(fs.lstatSync(brokenLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('do-not-delete\n');
      expect(fs.readFileSync(path.join(repo, 'outside.txt'), 'utf8')).toBe('dirty-inside-wip\n');
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }
  });

  it('W21-FOR-01: does not traverse symlink parent directories when restoring tracked or untracked managedPaths', async () => {
    const repo = initRepo({ 'dir/victim.txt': 'tracked-content\n' });
    const outsideDir = makeTempDir('berry-outside-dir-');
    const outsideVictim = path.join(outsideDir, 'victim.txt');
    const outsideUntracked = path.join(outsideDir, 'untracked.txt');
    fs.writeFileSync(outsideVictim, 'outside-secret\n', 'utf8');
    fs.writeFileSync(outsideUntracked, 'outside-untracked\n', 'utf8');

    // Replace tracked directory `dir` with a symlink pointing outside repoRoot
    fs.rmSync(path.join(repo, 'dir'), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(repo, 'dir'));

    // First verify untracked path through symlink parent is NOT deleted
    await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-w21-for-01-untracked',
      state: 'EXECUTING',
      activeUnitId: 'u-1',
      managedPaths: ['dir/untracked.txt'],
    });
    expect(fs.existsSync(outsideUntracked)).toBe(true);
    expect(fs.readFileSync(outsideUntracked, 'utf8')).toBe('outside-untracked\n');

    // Then verify tracked path through symlink parent restores safely inside repo without deleting outside file
    const plan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-w21-for-01',
      state: 'EXECUTING',
      activeUnitId: 'u-1',
      managedPaths: ['dir/victim.txt'],
      preRunWipPaths: [],
    });

    expect(fs.existsSync(outsideVictim)).toBe(true);
    expect(fs.readFileSync(outsideVictim, 'utf8')).toBe('outside-secret\n');
    expect(fs.existsSync(outsideUntracked)).toBe(true);
    expect(fs.readFileSync(outsideUntracked, 'utf8')).toBe('outside-untracked\n');
    expect(plan.restoredPaths).toContain('dir/victim.txt');
    expect(fs.readFileSync(path.join(repo, 'dir/victim.txt'), 'utf8')).toBe('tracked-content\n');
  });

  it('W21-FOR-02: preserves untracked files and preRunWipPaths when managedPaths contains a tracked directory', async () => {
    const repo = initRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/wip.ts': 'export const wip = 0;\n',
    });
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 999;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/wip.ts'), 'export const wip = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/untracked.txt'), 'keep-me\n', 'utf8');

    const plan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-w21-for-02',
      state: 'EXECUTING',
      activeUnitId: 'u-2',
      managedPaths: ['src'],
      preRunWipPaths: ['src/wip.ts'],
    });

    expect(fs.readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(fs.readFileSync(path.join(repo, 'src/wip.ts'), 'utf8')).toBe('export const wip = 42;\n');
    expect(fs.existsSync(path.join(repo, 'src/untracked.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'src/untracked.txt'), 'utf8')).toBe('keep-me\n');
    expect(plan.restoredPaths).toEqual(['src/a.ts']);
    expect(plan.preservedWipPaths).toContain('src/wip.ts');
    expect(plan.preservedWipPaths).toContain('src/untracked.txt');
  });

  it('W21-FOR-03: preserves tracked git submodule (160000 gitlink) instead of deleting it', async () => {
    const subOrigin = initRepo({ 'lib.txt': 'sub-v1\n' });
    const repo = initRepo({ 'README.md': '# super\n' });
    gitSync(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor/sub']);
    gitSync(repo, ['commit', '-m', 'add submodule']);

    const plan = await recoverCrashNonDestructively({
      repoRoot: repo,
      runId: 'run-w21-for-03',
      state: 'EXECUTING',
      activeUnitId: 'u-3',
      managedPaths: ['vendor/sub'],
    });

    expect(fs.existsSync(path.join(repo, 'vendor/sub'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'vendor/sub/lib.txt'), 'utf8')).toBe('sub-v1\n');
    expect(plan.restoredPaths).toContain('vendor/sub');
  });

  it('FR-01: stages pathspec-magic/glob filenames literally, skips ignored-only entries, and aborts destructive restore if staging fails', async () => {
    const repo = initRepo({ '.gitignore': 'ignored.log\n', 'src.ts': 'export const v = 1;\n' });
    fs.writeFileSync(path.join(repo, 'src.ts'), 'export const v = 2; // dirty\n', 'utf8');
    fs.writeFileSync(path.join(repo, ':(exclude)src.ts'), 'magic-exclude\n', 'utf8');
    fs.writeFileSync(path.join(repo, ':(bogus)file.txt'), 'magic-bogus\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'glob*.txt'), 'glob-literal\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ignored.log'), 'ignored-data\n', 'utf8');

    const plan = await recoverCrashNonDestructively({
      repoRoot: repo, runId: 'run-fr01', state: 'EXECUTING', activeUnitId: 'u-1', managedPaths: ['src.ts'], preRunWipPaths: [],
    });
    expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-fr01\//);
    expect(gitSync(repo, ['show', `${plan.crashRef!}:src.ts`])).toContain('dirty');
    expect(gitSync(repo, ['show', `${plan.crashRef!}: :(exclude)src.ts`.replace(': ', ':')])).toBe('magic-exclude');
    expect(gitSync(repo, ['show', `${plan.crashRef!}: :(bogus)file.txt`.replace(': ', ':')])).toBe('magic-bogus');
    expect(gitSync(repo, ['show', `${plan.crashRef!}:glob*.txt`])).toBe('glob-literal');
    expect(fs.readFileSync(path.join(repo, 'src.ts'), 'utf8')).toBe('export const v = 1;\n');
    expect(fs.readFileSync(path.join(repo, 'ignored.log'), 'utf8')).toBe('ignored-data\n');

    // F-11：快照不可写（.git 只读）→ degraded 失败关闭，绝不伪造 crashRef 或覆盖脏的受管文件
    fs.writeFileSync(path.join(repo, 'src.ts'), 'export const v = 3; // must-not-lose\n', 'utf8');
    const gitDir = path.join(repo, '.git'), mode = fs.statSync(gitDir).mode;
    fs.chmodSync(gitDir, 0o500);
    try {
      const blocked = await recoverCrashNonDestructively({
        repoRoot: repo, runId: 'run-fr01-lock', state: 'EXECUTING', activeUnitId: 'u-1',
        managedPaths: ['src.ts'],
      });
      expect(blocked.crashRef).toBeNull();
      expect(blocked.degraded).toBe(true);
      expect(blocked.restoredPaths).toEqual([]);
      expect(fs.readFileSync(path.join(repo, 'src.ts'), 'utf8')).toBe('export const v = 3; // must-not-lose\n');
    } finally {
      fs.chmodSync(gitDir, mode);
      fs.rmSync(path.join(gitDir, 'index.lock'), { force: true });
    }
  });

  it('FR-02: redacts secrets and multi-line PEM private keys straddling the 4KB tail boundary', () => {
    const dir = makeTempDir('berry-fr02-');
    const pemBegin = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
    const pemEnd = ['-----END', 'RSA PRIVATE KEY-----'].join(' ');
    const skVal = ['sk', '-straddle1234567890abcdef'].join('');
    const ghpVal = ['ghp', '_straddle1234567890abcdef'].join('');
    const akiaVal = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const bearerVal = ['Bear', 'er eyJhbGciOiJIUzI1NiJ9.straddlesecret123'].join('');

    // 1. Single-line secrets straddling the exact 4096-byte boundary from EOF
    const splitPath = path.join(dir, 'split.log');
    const tailPad = '\n' + 'Z'.repeat(4080) + '\nTAIL_OK';
    const straddleLine = `API_SECRET=straddle_secret_999 ${bearerVal} ${skVal} ${ghpVal} ${akiaVal}`;
    fs.writeFileSync(splitPath, 'H'.repeat(5000) + '\n' + straddleLine + tailPad, 'utf8');
    const splitTail = readTailRedacted(splitPath, 4096);
    expect(splitTail).toContain('TAIL_OK');
    expect(Buffer.byteLength(splitTail, 'utf8')).toBeLessThanOrEqual(4096);
    for (const leaked of ['straddle_secret_999', 'straddlesecret123', 'straddle1234567890abcdef', akiaVal]) {
      expect(splitTail).not.toContain(leaked);
    }

    // 2. Oversized PEM private key whose BEGIN header precedes even the 4KB lookbehind window
    const pemPath = path.join(dir, 'pem.log');
    const pemBody = 'MIIE_PEM_BODY_SECRET_LINE\n'.repeat(400); // > 10KB
    fs.writeFileSync(pemPath, `prefix\n${pemBegin}\n${pemBody}${pemEnd}\nSAFE_AFTER_PEM\n`, 'utf8');
    const pemTail = readTailRedacted(pemPath, 4096);
    expect(pemTail).toContain('SAFE_AFTER_PEM');
    expect(pemTail).not.toContain('MIIE_PEM_BODY_SECRET_LINE');
    expect(pemTail).not.toContain(pemEnd);
  });
});
