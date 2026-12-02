import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-storage-resilience-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-storage-demo-');

describe('examples/run-storage-resilience-demo.mjs 5-stage storage-resilience showcase', () => {
  it('runs end-to-end with exit code 0, emits all 5 stage markers, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] External state.db (0700/0600, Zero Repo Pollution), FTS5 Ledger & SHA-256 Event Chain',
      '[Stage 2] Lossless Online SQLite Schema Migrations (v1 -> v2 -> v3 -> v4 -> v5)',
      '[Stage 3] Forward-Compatibility Refusal (user_version = 99 -> SCHEMA_VERSION_TOO_NEW)',
      '[Stage 4] Out-of-Band DatabaseSync Tamper Caught by RAM (ino, data_version, criticalTableSha256) Sentinel',
      '[Stage 5] Built CLI (status / debt / export --json): Exit 0 Healthy vs Fail-Closed Exit 1 Tampered',
      'Permissions    : dir=0700 file=0600 | repoFilesAdded=0 | gitDirty=false',
      'verifyEventHashChain=VALID',
      'v1 -> v2 (table-rebuild) -> v3 -> v4 -> v5 | WAL checkpointed',
      'Backups pruned : 3 retained (<= 3), all mode=0600',
      'PRAGMA foreign_key_check=0 violations | rowPreservation=100%',
      'Future refused : SCHEMA_VERSION_TOO_NEW (diskVersion=99 > codeVersion=2)',
      'Byte equality  : identical=true',
      'sidecars=0',
      'OOB SQL tamper : CONTROL_PLANE_TAMPERED',
      'criticalTableSha256 mismatch',
      'Inode swap     : CONTROL_PLANE_TAMPERED',
      'Host fail-close: berry_step=CONTROL_PLANE_TAMPERED | /berry status -> sentinel=TAMPERED',
      'CLI healthy    : status=0 | debt=0 | export --json=0 (eventChainValid=true)',
      'CLI chain fail : status=1 (CONTROL_PLANE_TAMPERED: Offline event hash chain tamper detected on open for run-',
      'CLI corrupt    : status=1 | debt=1 | export --json=1 (all CONTROL_PLANE_TAMPERED)',
      'Summary        : PASS in ',
      'migrations=v1..v5(.bak<=3) | futureRefused=true | tamperCaught=true | cliExit=0/1 | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter(
      (name) => isDemoTempDir(name) && !beforeTmp.has(name),
    );
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(30000)));
});
