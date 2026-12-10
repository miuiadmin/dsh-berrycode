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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-bundle-partial-clone-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_MEDIA_API_KEY = ['sk', 'proj', 'MediaAssetRenditionKey56081726'].join('-');
const SYNTH_TRANSCODE_TOKEN = ['ghp', 'MediaTranscodeJobToken56081726'].join('_');

describe('examples/run-bundle-partial-clone-demo.mjs Large-Project Demo #56 (5,500-File Media Asset Platform: git bundle offline clone + partial clone --filter=blob:none --no-local with promisor lazy-fetch cat-file rollback, hostile promisor url repoint CAUGHT + promisor semantics-flip CAUGHT (digest-visible), core.fsmonitor canary 0 under hardened git + repo-local fsmonitor hook tamper CAUGHT, 3-language built-in oracles + T2 closeout)', () => {
  it('runs all 4 live stages end-to-end within 150s CI timeout with 5,500+ files / 30 commits / binary blobs, zero temp leakage, zero secret leaks, and origin objects untouched', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-media56-isolated-tmp-'));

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
        'Large-Project Demo #56: 5,500-File Media Asset Platform (git bundle offline clone + partial clone --filter=blob:none + fsmonitor hook hardening)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] Bundle Offline Clone: git bundle create + git clone <bundle> + Control Plane + O(dirty) + Atomic Rollback',
        'tracked files (>= 5500) | commits=30 |',
        'localFilterProbe: git clone --filter=blob:none (no --no-local) -> IGNORED(warning) | promisorPacks=0',
        'Bundle boot    : bundleVerify=PASS | offlineClone(remote=bundle,promisorPacks=0) | verifyGitControlPlane=PASS',
        'AtomicCatFileRB: bundle(localObjects) -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2(binarySafe=1) | gitStatus=CLEAN',
        '[Stage 2] Partial Clone --filter=blob:none --no-local: Promisor Packs + Lazy-Fetch cat-file Rollback + Hostile Promisor Repoint',
        'Promisor boot  : promisor=true | filter=blob:none |',
        'HEADblobs=LOCAL(checkout-fetched) | historyBlobs=MISSING | cp=PASS',
        'LazyFetchProbe : historyBlob cat-file -> FETCH_TRIGGERED(',
        'contentMatchesOrigin=PASS',
        'blob packs -> HEADblob=MISSING | hardened cat-file -> LAZY_FETCH(',
        'scanIndexClean=PASS(no blob access)',
        'AtomicCatFileRB: promisor(lazyFetch) -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2 |',
        'Hostile promisor: url repoint -> /tmp/evil-promisor -> CONTROL_PLANE_TAMPERED(digestChanged=true) | byteExactRestore=PASS',
        'Promisor flip  : promisor=false -> digestCHANGED(CAUGHT) | promisor=false+filter_unset -> CONTROL_PLANE_TAMPERED | byteExactRestore=PASS',
        '[Stage 3] core.fsmonitor Canary: Hardened Git Must NOT Execute Hook (0 canary) + Repo-Local fsmonitor Hook Tamper',
        '(positive control) | hardened(cp+dirty+status+reconcile) canary=0 | hookTamper=CONTROL_PLANE_TAMPERED | restore=PASS',
        '[Stage 4] 3-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest) + T2 Closeout + Compiled CLI check/export --curia + check-docs --strict',
        'Runner #1 (TS) : assets rendition | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=3) | customVerifiers=0',
        'Runner #2 (Go) : built-in runOracleInPlace (cwd=services/transcode-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=4) | customVerifiers=0',
        'Runner #3 (Py) : built-in runOracleInPlace (cwd=services/metadata-py) | python3 -m unittest | RED(fail=3) -> GREEN(passed=3, __pycache__=0) | customVerifiers=0',
        'tier=T2 | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=work/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Origin untouched: originHEAD=UNMOVED | packSHA256=IDENTICAL(',
        'looseObjects=0 | bundleSHA256=IDENTICAL | originBare=TRUE',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | bundleHEAD=UNMOVED | partialHEAD=UNMOVED | exposedBugs=',
        'Summary        : PASS in ',
        'bundle(offline)=PASS | partial(promisor+lazyFetchRB)=PASS | fsmonitor(canary=0)=PASS | 3-Lang+T2=PASS | Curia 0 warnings | exposedBugs=',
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

      // Synthetic secrets must NEVER leak into stdout/stderr
      expect(out).not.toContain(SYNTH_MEDIA_API_KEY);
      expect(out).not.toContain(SYNTH_TRANSCODE_TOKEN);
      expect(err).not.toContain(SYNTH_MEDIA_API_KEY);
      expect(err).not.toContain(SYNTH_TRANSCODE_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(5500);

      const commitCount = Number(/commits=(\d+)/.exec(out)?.[1]);
      expect(commitCount).toBe(30);

      const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(5000));

      // Atomic cat-file rollback on the partial clone MUST trigger promisor lazy fetches
      const rbMatch = /AtomicCatFileRB: promisor\(lazyFetch\) -> FIREWALL_BLOCKED\+ROLLBACK=2\/2 \| bytesRestored=2\/2 \| newPromisorPacks=(\d+) \| latency=([\d.]+)ms/.exec(out);
      expect(rbMatch).toBeTruthy();
      expect(Number(rbMatch![1])).toBeGreaterThanOrEqual(1);
      const rbLatencyMs = Number(rbMatch![2]);
      expect(rbLatencyMs).toBeGreaterThan(0);
      expect(rbLatencyMs).toBeLessThan(evalPerfBudget(30000));

      // fsmonitor positive control: raw git DID execute the benign hook at least once
      const rawCanary = Number(/rawGitStatus canary=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(rawCanary)).toBe(true);
      expect(rawCanary).toBeGreaterThanOrEqual(1);

      // The promisor semantics-flip digest coverage gap is FIXED: zero exposed bugs.
      const exposedBugs = Number(/Summary\s+:.*exposedBugs=(\d+)/.exec(out)?.[1]);
      expect(Number.isFinite(exposedBugs)).toBe(true);
      expect(exposedBugs).toBe(0);
      expect(out.split('\n').filter((l) => l.startsWith('EXPOSED_BUG    : '))).toHaveLength(0);

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(145));

      const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempOrigin = /Temp Origin\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempBundle = /Temp Bundle\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempBundleClone = /Temp Bundle Clone\s*:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempPartialClone = /Temp Partial Clone\s*:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempBase).toBeTruthy();
      expect(tempOrigin).toBeTruthy();
      expect(tempBundle).toBeTruthy();
      expect(tempBundleClone).toBeTruthy();
      expect(tempPartialClone).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempBase!)).toBe(false);
      expect(existsSync(tempOrigin!)).toBe(false);
      expect(existsSync(tempBundle!)).toBe(false);
      expect(existsSync(tempBundleClone!)).toBe(false);
      expect(existsSync(tempPartialClone!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(150000)));
});