import { execFile } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-monorepo-pnpm-workspace-refs-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_ACME_API_KEY = ['sk', 'proj', 'AcmeMonorepoRefsKey43091827'].join('-');
const SYNTH_ACME_BEARER = ['Bearer', ['eyJhbGciOiJSUzI1NiJ9', 'acme_ts_refs_jwt_43091827'].join('.')].join(' ');

describe('examples/run-monorepo-pnpm-workspace-refs-demo.mjs Large-Project Demo #43 (1,400-File TypeScript Project-References Monorepo: tsconfig.base.json + composite: true + references + @acme/* paths Aliases + Staged-vs-Unstaged Split Edits + Merge-Conflict Resilience)', () => {
  it('runs all 4 live stages end-to-end within 120s CI timeout with zero temp leakage, zero secret leaks, and zero repo pollution', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-tsrefs43-isolated-tmp-'));

    let status = 0;
    let out = '';
    let err = '';
    try {
      try {
        const r = await execFileAsync(process.execPath, [DEMO_SCRIPT], {
          cwd: REPO_ROOT,
          env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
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
        'Large-Project Demo #43: 1,400-File TypeScript Project-References Monorepo (tsconfig.base.json + composite: true + references + @acme/* paths Aliases + Staged-vs-Unstaged Split Edits + Merge-Conflict Resilience)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 1,400-File TS Project-References Boot + Cross-Package tsconfig.base.json & paths Alias Real tsc',
        'tracked files (>= 1400) |',
        '7 tsconfigs (6 composite:true packages + tsconfig.base.json)',
        'crossPkgTS2322=CAUGHT',
        'tsconfigBaseCacheInvalidation=PASS(TS2307)',
        'Arch @acme/*   : exactAliasForbid=CAUGHT',
        '(< 1000ms over',
        '[Stage 2] Staged (git add) vs Working-Tree Unstaged Split Edits (berrycode check + GitWorkspaceEngine) + Merge-Conflict Resilience',
        'Staged check   : stagedMatchedWT=CAUGHT(exit=1,EMPTY_CATCH)',
        'Split WIP MM   : lockedTestRollback=PASS(staged+unstaged human WIP preserved)',
        'Merge conflict : UU detected=true | verifyGitControlPlane=ok | cliCheckDuringConflict=exit=1(tscTS1185=true) | abort+cleanup=PASS',
        '[Stage 3] Real Workspace Vitest + Cross-Package stale_by_ripple Through @acme/types -> @acme/billing + Real TS Generic Arrow DECL_HEADER_RE (W81-04) -> P1-P4 Closeout',
        'W81-04 Arrow   : TS generic arrow guard deletion=BLOCKED(SECURITY_GUARD_REGRESSION, unit+host) | headerRename=0 FP | inlineArrow=0 FP | synthSecrets=CAUGHT(2)',
        'Ripple V8      : orc-billing-vitest dep_index includes packages/types/src/index.ts -> edit @acme/types -> stale_by_ripple(',
        'Vitest 4/4     : billing(2) + auth(2) + types(1) + portal(1) | customVerifiers=0 | tsconfig.base.json locked',
        'attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        '[Stage 4] Compiled CLI From Nested apps/portal/ Subdir (check zero node:sqlite + status + export --json --curia + check-docs.mjs --strict 0 warnings)',
        'CLI nested     : cwd=apps/portal/ | check=exit=0(zero node:sqlite,diff-guard=PASS,arch-manifest=PASS) | status=IDLE/sentinel=OK',
        'CLI export     : exit=0 | eventChainValid=true | units=4/4 | oracles=4/4 | curia=repoRoot/.agents (portal/.agents=absent)',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | secretLeaks=0 | mainHEAD=UNMOVED | exposedBugs=',
        'Summary        : PASS in ',
        '| ripple=PASS | W81-04=PASS | nested CLI+Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }

      expect(out).not.toContain(SYNTH_ACME_API_KEY);
      expect(out).not.toContain(SYNTH_ACME_BEARER);
      expect(err).not.toContain(SYNTH_ACME_API_KEY);
      expect(err).not.toContain(SYNTH_ACME_BEARER);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(1400);

      const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+cp=[\d.]+ms \| median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(115));

      const tempBase = /Temp Base Dir\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempRepo = /Temp Repo Root\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
      expect(tempBase).toBeTruthy();
      expect(tempRepo).toBeTruthy();
      expect(tempDsh).toBeTruthy();
      expect(existsSync(tempBase!)).toBe(false);
      expect(existsSync(tempRepo!)).toBe(false);
      expect(existsSync(tempDsh!)).toBe(false);

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(120000)));
});
