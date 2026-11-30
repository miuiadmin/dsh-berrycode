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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-biotech-genomics-hpc-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-biotech-hpc-demo-');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_BIO_SECRET_TS = ['sk', 'proj', 'GenomicsHpcBioSecret742918'].join('-');
const SYNTH_BIO_SECRET_C = ['ghp', 'GenomicsSimdToken981234567890'].join('_');

describe('examples/run-biotech-genomics-hpc-demo.mjs Large-Project Demo #34 (1,100-File Biotech / Genomics HPC Pipeline Monorepo: Windows CRLF + UTF-8 BOM + core.autocrlf=false + C/C++ SIMD + Real Rust cargo-json + Real Python unittest + Binary .bam.bin + WriteIntent.content Bio-Safety Guard + GUARD_EVAL_CACHE Single-Invocation)', () => {
  it('runs all 4 live stages end-to-end within 110s CI timeout with zero temp leakage, zero secret leaks, and zero repo pollution', async () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    let status = 0;
    let out = '';
    let err = '';
    try {
      const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(105000)),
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
      'Large-Project Demo #34: 1,100-File Biotech / Genomics HPC Pipeline Monorepo (Windows CRLF + UTF-8 BOM + core.autocrlf=false + C/C++ SIMD + Real Rust cargo-json + Real Python unittest + Binary .bam.bin + WriteIntent.content Bio-Safety Guard + GUARD_EVAL_CACHE Single-Invocation)',
      '[Stage 1] 1,100-File CRLF & UTF-8 BOM Diff-Guard / Arch-Fitness / Prewarmer Stress + O(dirty) Benchmark',
      'tracked files (>= 1100) | core.autocrlf=false |',
      'binary=hg38.bam.bin(4096B)',
      'Diff-Guard BOM : CRLF+BOM caught=[TEST_SNIFF_BACKDOOR, EMPTY_CATCH(TS+Py), UNJUSTIFIED_TYPE_SUPPRESSION, SECRET_EXPOSURE(TS+C)] | justified/comments=0 false positives',
      'Arch & Prewarm : BOM+CRLF forbidden import=CAUGHT(inc+full, line=1) | prewarmPack=',
      '(< 1000ms across 5 cycles) |',
      '| BOM+CRLF rollback=BYTE_EXACT',
      '[Stage 2] Custom WriteIntent.content Bio-Safety Guard + GUARD_EVAL_CACHE Exact Single-Invocation Verification',
      'Bio-Safety     : shell_exec(=BLOCKED(0 disk writes) | eval(=BLOCKED(0 disk writes) | async unsafe_bio_export(=BLOCKED(pre-execute, 0 disk writes) | WriteIntent.content=VERIFIED',
      'GUARD_EVAL_CACHE: allowed write -> syncEvalCalls=1 (NOT 2), asyncEvalCalls=1 (NOT 2) | dispose()=CLEAN (guards=0, postDisposeCalls=0)',
      '[Stage 3] Built-In Real Rust (cargo-json) + Real Python (unittest, 0 __pycache__) + TS (node --test V8 100%) + Binary .bam.bin Racy-Git Rollback -> P1-P4 Closeout',
      'Binary racy-git: datasets/hg38.bam.bin same-second overwrite + backdated-mtime locked overwrite -> ROLLED_BACK(byte-exact, sha256=',
      'Rust cargo-json: built-in runOracleInPlace (cwd=crates/fasta-rs) |',
      '| RED -> GREEN (passed=2) | customVerifiers=0',
      'Python unittest: built-in runOracleInPlace (cwd=analysis/variant-py) | python3 -m unittest | RED -> GREEN (passed=3) | __pycache__=0 | customVerifiers=0',
      'TS & C SIMD    : built-in runOracleInPlace | node --test V8=100% (passed=3) + C SIMD BOM+CRLF contract (passed=1) + tsc --noEmit=PASS | customVerifiers=0',
      '| state=IDLE/completed | Dock=null | events=',
      '| eventChain=VALID | PRAGMA integrity_check=ok',
      '[Stage 4] Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
      'CLI check      : exit=0 | zero node:sqlite |',
      '| BerryCode check (git): PASS',
      'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
      'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=4/4 | curia=repoRoot/.agents',
      'Curia strict   : exit=0 | 告警 0 条',
      'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | rustTargetInRepo=0 | secretLeaks=0 | bamByteExact=true | autocrlf=false | exposedBugs=',
      'Summary        : PASS in ',
      'files (LF+CRLF+BOM) | O(dirty)=',
      '| GUARD_EVAL_CACHE=1-call | Rust+Py(0 pycache)+TS(V8 100%)+C SIMD+BAM racy-git+P1-P4=PASS | Curia 0 warnings | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).not.toContain(SYNTH_BIO_SECRET_TS);
    expect(out).not.toContain(SYNTH_BIO_SECRET_C);
    expect(err).not.toContain(SYNTH_BIO_SECRET_TS);
    expect(err).not.toContain(SYNTH_BIO_SECRET_C);

    const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
    expect(Number.isFinite(fileCount)).toBe(true);
    expect(fileCount).toBeGreaterThanOrEqual(1100);

    const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+cp=[\d.]+ms \| median=([\d.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(medianDirtyMs)).toBe(true);
    expect(medianDirtyMs).toBeGreaterThan(0);
    expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(105));

    const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempRepo = /Temp Repo Root\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempCargo = /Cargo Target\s+:\s+(\S+)/.exec(out)?.[1]?.trim();
    expect(tempBase).toBeTruthy();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(tempCargo).toBeTruthy();
    expect(existsSync(tempBase!)).toBe(false);
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);
    expect(existsSync(tempCargo!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(110000)));
});
