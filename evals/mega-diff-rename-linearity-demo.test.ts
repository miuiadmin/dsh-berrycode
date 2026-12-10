import { execFile } from 'node:child_process';
import { parseAnalyzersSummary } from '../examples/lib/cli-check-output.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { perfBudget as evalPerfBudget } from '../examples/perf-budget.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-mega-diff-rename-linearity-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean.
const SYNTH_ETL_API_KEY = ['sk', 'proj', 'EtlPipelineApiKey65081726'].join('-');
const SYNTH_STREAM_TOKEN = ['ghp', 'StreamJobToken65081726'].join('_');

describe('examples/run-mega-diff-rename-linearity-demo.mjs Large-Project Demo #65 (8,500-File Data Platform: mega-diff linearity torture — 5MB/100k-line TS file + 50,000-line unified diff with slop only in the last hunk caught < 3s O(N), 500-file R050 rename oldPath tracking under diff.renameLimit=1000 + renameLimit=10 skip control + 500-hop chain-end security-guard rename evasion catch, 20MB binary .pack delta NUL-skip < 500ms with no UTF-16 false positive + untracked binary skip + UTF-16 positive control, 3-language built-in oracles + T2 closeout)', () => {
  it('runs all 4 live stages end-to-end within 180s CI timeout with 8,500+ files, zero temp leakage, zero secret leaks, and correct mega-diff/rename/binary behavior (0 exposedBugs)', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-data65-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
          encoding: 'utf8',
          timeout: 175_000,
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
        'Large-Project Demo #65: 8,500-File Data Platform (mega-diff linearity + 500-hop R050 rename chains + 20MB binary .pack delta + diff.renameLimit)',
        'Loaded bundles : packages/dsh-host/lib/index.js + packages/dsh-host/lib/client.js + packages/cli/lib/bin.js',
        'Control plane  : diff.renameLimit=1000 set | verifyGitControlPlane=OK (non-security config key)',
        '[Stage 1] Mega-Diff Linearity: 5MB/100k-Line TS File + 50,000-Line Diff (slop only in LAST hunk) Caught < 3s (O(N))',
        'slop=asAny@99990+EMPTY_CATCH@99992 (LAST hunk) | CAUGHT(2) in ',
        'Linearity O(N) : 10k=',
        'CLI mega-budget: dirty check diff-guard=FAIL(2) | analyzers=ok ran=[',
        '[Stage 2] Rename Chains: 500-File R050 (diff.renameLimit=1000) oldPath Tracking + 500-Hop Chain-End Security Evasion',
        '500-file R050  : renameFrom=500 | similarity50=500 | SECURITY_GUARD_REGRESSION=500 all at archive/notes_* (oldPath tracked)',
        'renameLimit=10 : renameFrom=0 (detection skipped) | findings=500 at guards/guard_* (old paths)',
        '500-hop chain  : guards/auth_chain.ts -> ... -> misc/chain_end.ts | R050 | oldPath=guards/auth_chain.ts | chain-end evasion CAUGHT at misc/chain_end.ts',
        '[Stage 3] Binary Delta: 20MB .pack NUL-Skip < 500ms (no UTF-16 FP) + Untracked Binary Skip + UTF-16 Positive Control',
        'index-pack=OK | verify-pack=ok (real delta chain)',
        'decodeDiffBytes: pack20MB=null(binary) in ',
        'UTF16-FP=NONE',
        'git diff --binary: GIT binary patch | runDiffGuard=PASS(0 findings)',
        'Untracked skip : 20MB .pack skipped(size) + 1MB NUL binary skipped(NUL)',
        'UTF-16 control : untracked UTF-16 slop decoded & CAUGHT(2) -> NUL-skip is selective, not over-skipping',
        'CLI binary     : exit=1 (UTF-16 slop caught) | 20MB .pack + NUL binary skipped | wall=',
        '[Stage 4] 3-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest) + T2 Closeout + CLI export --curia + check-docs --strict',
        'Runner #1 (TS) : ETL engine | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #2 (Go) : stream planner (cwd=services/stream-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=4) | customVerifiers=0',
        'Runner #3 (Py) : data-quality (cwd=services/quality-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'tier=T2 | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=work/.agents',
        'Curia strict   : exit=0 | 告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | HEAD=UNMOVED | exposedBugs=',
        'Summary        : PASS in ',
        'megaDiff(50k,O(N)<3s) | R050(500 renames+500-hop chain) | binary20MB(NUL-skip<500ms,noUTF16-FP) | 3-Lang+T2=PASS | Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }
      // The dirty mega-diff row is derived too: the diff-guard verdict/findings and the analyzers that
      // really ran are parsed out of that report (a "did not run" tsc warn would not read as `tsc`).
      expect(out, `mega-diff row must stay derived:\n${out}`).toMatch(
        /^CLI mega-budget: dirty check diff-guard=FAIL\(2\) \| analyzers=ok ran=\[([^\]]*)\] \| wall=[\d.]+ms < 30000ms$/m,
      );
      const megaRan = /^CLI mega-budget: .*?ran=\[([^\]]*)\]/m.exec(out)?.[1]?.split(', ').map((s) => s.trim()) ?? [];
      expect(megaRan, `tsc must appear as a completed run on the mega-diff:\n${out}`).toContain('tsc');
      const checkRow = /^CLI check      : (exit=\d+) — diff-guard=(PASS|FAIL) \| analyzers=(ok|FAIL) \| findings=(\d+)$/m.exec(out);
      expect(checkRow, `CLI check row must stay derived (no hand-written analyzer set):\n${out}`).toBeTruthy();
      expect([checkRow![1], checkRow![2], checkRow![3]]).toEqual(['exit=0', 'PASS', 'ok']);
      expect(Number(checkRow![4])).toBeGreaterThanOrEqual(0);
      // The post-export re-check row is derived from its own report; cross-check what it claims:
      // a `curia-docs ran` claim must correspond to the report, never to a hand-written sentence.
      const reCheckRow = /^CLI re-check   : (exit=\d+) \| (.*) \(exported \.agents notes strict-clean\)$/m.exec(out);
      expect(reCheckRow, `CLI re-check row must stay derived:\n${out}`).toBeTruthy();
      expect(reCheckRow![1]).toBe('exit=0');
      expect(reCheckRow![2], `row must be one coherent claim:\n${out}`).toMatch(/^(curia-docs ran|curia-docs (SKIPPED|not selected))/);
      // Cross-check the claim against the analyzers summary the demo printed for that report.
      const analyzersSummary = /^analyzers=\[[^\]]*\] \| findings=\d+ \| ([^\n]+)$/m.exec(out)?.[1] ?? '';
      const summaryPairs = parseAnalyzersSummary(analyzersSummary);
      if (summaryPairs.length > 0) {
        const claimed = { ran: 'ran', SKIPPED: 'SKIPPED(did not run)' }[summaryPairs[0]?.[1] as string] ?? 'not selected on this host';
        expect(reCheckRow![2]).toBe(`curia-docs ${claimed}`);
      }

      // Synthetic secrets must NEVER leak into stdout/stderr.
      expect(out).not.toContain(SYNTH_ETL_API_KEY);
      expect(out).not.toContain(SYNTH_STREAM_TOKEN);
      expect(err).not.toContain(SYNTH_ETL_API_KEY);
      expect(err).not.toContain(SYNTH_STREAM_TOKEN);

      // Scale: >= 8,500 tracked files, 502 fast-import commits, >= 5MB mega-file.
      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(8500);
      const commitCount = Number(/commits=(\d+)/.exec(out)?.[1]);
      expect(commitCount).toBe(502);
      const megaMb = Number(/megaFile=([\d.]+)MB\/100000 lines/.exec(out)?.[1]);
      expect(Number.isFinite(megaMb)).toBe(true);
      expect(megaMb).toBeGreaterThanOrEqual(5);

      // Stage 1: >= 50,000-line mega-diff, both slop findings caught in < 3s, O(N) ratio bounded.
      const megaDiffLines = Number(/Mega-diff\s+:\s+(\d+) lines/.exec(out)?.[1]);
      expect(Number.isFinite(megaDiffLines)).toBe(true);
      expect(megaDiffLines).toBeGreaterThanOrEqual(50_000);
      const guardMs = Number(/CAUGHT\(2\) in ([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(guardMs)).toBe(true);
      expect(guardMs).toBeLessThan(evalPerfBudget(3000));
      const linRatio = Number(/ratio50k\/10k=([\d.]+)/.exec(out)?.[1]);
      expect(Number.isFinite(linRatio)).toBe(true);
      expect(linRatio).toBeLessThan(20);
      const cliMegaMs = Number(/CLI mega-budget:.*wall=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(cliMegaMs)).toBe(true);
      expect(cliMegaMs).toBeLessThan(evalPerfBudget(30_000));

      // Stage 2: all 500 R050 renames tracked to the NEW non-security paths; chain-end evasion caught.
      expect(out).toContain('renameFrom=500 | similarity50=500 | SECURITY_GUARD_REGRESSION=500');
      expect(out).toContain('chain-end evasion CAUGHT at misc/chain_end.ts');

      // Stage 3: 20MB pack NUL-skipped to null in < 500ms, no UTF-16 false positive.
      const decMs = Number(/pack20MB=null\(binary\) in ([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(decMs)).toBe(true);
      expect(decMs).toBeLessThan(evalPerfBudget(500));
      expect(out).toContain('UTF16-FP=NONE');

      // No real bugs exposed: every torture check characterized correct behavior.
      const exposedBugs = Number(/Summary\s+:.*exposedBugs=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(exposedBugs)).toBe(true);
      expect(exposedBugs).toBe(0);
      const bugLines = out.split('\n').filter((l) => l.startsWith('EXPOSED_BUG    : '));
      expect(bugLines).toHaveLength(0);

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(175));

      const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempRepo).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempRepo!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, 180_000);
});