import { execFile } from 'node:child_process';
import { parseAnalyzersSummary } from '../examples/lib/cli-check-output.mjs';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-attributes-filters-encoding-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean.
const SYNTH_CMS_API_KEY = ['sk', 'proj', 'CmsContentApiKey62081726'].join('-');
const SYNTH_RENDER_TOKEN = ['ghp', 'CmsRenderJobToken62081726'].join('_');

describe('examples/run-attributes-filters-encoding-demo.mjs Large-Project Demo #62 (7,500-File Global CMS: .gitattributes merge=ours driver never auto-executed + benign b64 clean/smudge round-trip with W88 byte-exact smudge-aware atomic restore, working-tree-encoding UTF-16LE/UTF-32LE diff-guard coverage + W88 untracked-UTF-16 decode + mojibake normalization, eol=crlf byte-exact rollback, hostile smudge git-checkout parity (mid-dispatch injection digest-blocked), 3-language built-in oracles + T2 closeout)', () => {
  it('runs all 4 live stages end-to-end within 150s CI timeout with 7,500+ files, zero temp leakage, zero secret leaks, and W88-fixed smudge/encoding behavior (0 exposedBugs)', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-cms62-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(145000)),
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
        'Large-Project Demo #62: 7,500-File Global CMS (.gitattributes merge drivers + clean/smudge filter round-trip + working-tree-encoding UTF-16 + eol=crlf)',
        'Loaded bundles : packages/dsh-host/lib/index.js + packages/dsh-host/lib/client.js + packages/cli/lib/bin.js',
        '[Stage 1] UTF-16LE Working-Tree vs UTF-8 Index: Diff-Guard Mojibake/NUL Coverage + Byte-Exact Locked Rollback',
        'UTF-16 seed    : workingTree=UTF-16LE(NULs,',
        'Diff-guard     : trackedUTF16(git-decoded)=CAUGHT(2) | untrackedUTF16(W88-decoded)=CAUGHT(2) | untrackedUTF8=CAUGHT(2) | mojibakeFeed(W88-normalized)=CAUGHT(2)',
        'UTF-16 rollback: protectedMirror=BYTE-EXACT(UTF-16LE,clean) | atomicRestore=BYTE-EXACT(UTF-16LE,clean) -> W88 smudge applied',
        'UTF-32 rollback: workingTree=UTF-32LE(4B/char) | atomicRestore=BYTE-EXACT(UTF-32LE,clean) -> W88 smudge applied',
        '[Stage 2] Benign b64 Clean/Smudge Round-Trip: Atomic cat-file Rollback Bypasses Smudge + Hostile Smudge Canary=0',
        'b64 round-trip : workingTree=RAW(',
        'b64 rollback   : protectedMirror=BYTE-EXACT(raw,clean) | atomicRestore=BYTE-EXACT(raw,clean) -> W88 smudge applied',
        'Hostile smudge : engineRollback canary=',
        '(git-checkout parity, W88 smudge) | rawGitCheckout canary=',
        '(positive control) | mid-dispatch filter injection blocked by control-plane digest',
        '[Stage 3] merge=ours Driver Never Auto-Executed by Engine (canary=0) + eol=crlf Locked-File Rollback',
        'merge=ours     : engineBattery canary=0(never auto-executed) | rawGitMerge canary=',
        '(positive control) | oursKept=PASS',
        'eol=crlf RB    : protectedMirror=BYTE-EXACT(CRLF,clean) | atomicRestore=BYTE-EXACT(CRLF,clean) -> W88 eol conversion applied',
        '[Stage 4] 3-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest) + T2 Closeout + CLI export --curia + check-docs --strict',
        'Runner #1 (TS) : content engine | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #2 (Go) : render planner (cwd=services/render-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=4) | customVerifiers=0',
        'Runner #3 (Py) : i18n (cwd=services/i18n-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'tier=T2 | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=work/.agents',
        'Curia strict   : exit=0 | 告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | HEAD=UNMOVED | hostileCanary=0 | mergeCanary=0 | exposedBugs=',
        'Summary        : PASS in ',
        '3-Lang+T2=PASS | Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }
      // The `CLI check` summary row is derived (exit=, diff-guard=, findings= and the analyzers= verdict
      // all parsed out of the report). Parse it back instead of matching a hand-written sentence: it must
      // report exit 0, a passing diff-guard, a green analyzers leg and the report's own findings count.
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
      expect(out).not.toContain(SYNTH_CMS_API_KEY);
      expect(out).not.toContain(SYNTH_RENDER_TOKEN);
      expect(err).not.toContain(SYNTH_CMS_API_KEY);
      expect(err).not.toContain(SYNTH_RENDER_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(7500);

      // Positive controls: raw git DID execute the hostile smudge / merge driver at least once.
      const rawSmudgeCanary = Number(/rawGitCheckout canary=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(rawSmudgeCanary)).toBe(true);
      expect(rawSmudgeCanary).toBeGreaterThanOrEqual(1);
      const rawMergeCanary = Number(/rawGitMerge canary=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(rawMergeCanary)).toBe(true);
      expect(rawMergeCanary).toBeGreaterThanOrEqual(1);

      // W88: both formerly-exposed bugs (cat-file smudge-bypass + untracked UTF-16 blind spot) are FIXED -> 0 exposed bugs.
      const exposedBugs = Number(/Summary\s+:.*exposedBugs=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(exposedBugs)).toBe(true);
      expect(exposedBugs).toBe(0);
      const bugLines = out.split('\n').filter((l) => l.startsWith('EXPOSED_BUG    : '));
      expect(bugLines).toHaveLength(0);
      // W88 engine atomic restore smudges via git checkout (repo-filter parity): engine canary >= 1.
      const engineSmudgeCanary = Number(/engineRollback canary=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(engineSmudgeCanary)).toBe(true);
      expect(engineSmudgeCanary).toBeGreaterThanOrEqual(1);

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(145));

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
  }, Math.round(harnessBudget(150000)));
});