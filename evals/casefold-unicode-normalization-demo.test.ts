import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-casefold-unicode-normalization-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-casefold-unicode-demo-');

describe('examples/run-casefold-unicode-normalization-demo.mjs Large-Project Demo #59 (Casefold & Unicode Normalization Frontier + core.ignorecase/precomposeunicode + Case-Alias/NFC-NFD/CJK Rollback + T2)', () => {
  it('runs all 4 live stages end-to-end (FS probes, digest invariance, case-alias/NFC-NFD/CJK rollback, T2 sharp-s, deep CJK CLI) within 120s with zero temp leakage', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(115000)),
        maxBuffer: 16 * 1024 * 1024,
      });
      out = r.stdout;
      err = r.stderr;
    } catch (e: unknown) {
      const ce = e as { code?: number; stdout?: string; stderr?: string };
      status = typeof ce.code === 'number' ? ce.code : 1;
      out = ce.stdout ?? '';
      err = ce.stderr ?? String(e);
    }

    expect(status, `Demo stderr:\n${err}\nDemo stdout:\n${out}`).toBe(0);
    for (const marker of [
      'Large-Project Demo #59: Casefold & Unicode Normalization Frontier (core.ignorecase + core.precomposeunicode + case-alias/NFC-NFD/CJK rollback)',
      '[Stage 1] FS Sensitivity Probes + Git Casefold/Normalization Characterization + Control-Plane Digest Invariance',
      'FS probes      : caseInsensitive=',
      '| trackedCase=src/CaseFold.mjs | trackedNFC=src/café.mjs | trackedCJK=src/计费/税率.mjs',
      'Control plane  : verifyGitControlPlane=PASS | ignorecaseFlipDigestInvariant=false (security key: checkout byte-affecting) | repoHash=',
      '[Stage 2] Case-Alias + NFC/NFD Canonical-Equivalence + CJK Unauthorized Write Byte-Exact Rollback',
      'Case-alias     : ',
      '| CJK=ROLLED_BACK(byte-exact) | leftovers=0',
      '[Stage 3] T2 Execution (node --test RED->GREEN, straße sharp-s casefold expansion) + Locked-Test Protection',
      'T2 casefold    : built-in runOracleInPlace | node --test | RED(fail=',
      ') -> GREEN(passed=',
      ') | lockedTestWrite=DENIED(byte-exact) | IDLE/completed | events=',
      '(VALID) | customVerifiers=0',
      '[Stage 4] Compiled CLI From Deep CJK Directory src/计费 + Curia Strict (0 warnings) + Zero-Pollution Audit',
      'Deep CLI check : cwd=src/计费 (CJK) | exit=0 | zero node:sqlite | PASS',
      'Deep CLI status: IDLE/sentinel=OK | export=1/1 units & oracles (VALID) | curia=repoRoot/.agents',
      'Curia strict   : exit=0 | repo=0warn | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | HEAD=UNTOUCHED | trackedCase+NFC preserved | exposedBugs=0',
      'Summary        : PASS in ',
      '| case-alias+NFC/NFD+CJK rollback | ignorecaseDigestInvariant | T2 RED->GREEN | 0 custom verifiers | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    // FS sensitivity is probed at runtime; both branches are valid by-design characterizations.
    const probeMatch = /caseInsensitive=(true|false) \| normInsensitive=(true|false)/.exec(out);
    expect(probeMatch).toBeTruthy();
    // Platform-agnostic: assert the branch-specific characterization that matches the probed FS.
    const caseInsensitive = probeMatch![1] === 'true';
    const normInsensitive = probeMatch![2] === 'true';
    expect(out).toContain(caseInsensitive ? 'sameFile=ROLLED_BACK(tracked case preserved)' : 'distinctFile=REMOVED');
    expect(out).toContain(normInsensitive ? 'canonicalEquivalent=ROLLED_BACK(NFC byte-exact)' : 'distinctNFD=REMOVED');

    const redMatch = /RED\(fail=(\d+)\) -> GREEN\(passed=(\d+)\)/.exec(out);
    expect(redMatch).toBeTruthy();
    expect(Number(redMatch![1])).toBeGreaterThanOrEqual(1);
    expect(Number(redMatch![2])).toBe(1);

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(elapsedSec).toBeLessThan(evalPerfBudget(115));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(120000)));
});