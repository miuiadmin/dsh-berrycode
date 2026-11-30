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
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-open-banking-graphql-federation-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_OAUTH_BEARER = ['Bearer', ['eyJhbGciOiJSUzI1NiJ9', 'openbanking_synth_jwt_94726105'].join('.')].join(' ');
const SYNTH_BANK_API_KEY = ['sk', 'proj', 'OpenBankingFedSignKey94726105'].join('-');

describe('examples/run-open-banking-graphql-federation-demo.mjs Large-Project Demo #40 (1,600-File Open-Banking GraphQL Federation Monorepo: 100755 Executable Scripts + 120000 Tracked In-Repo Symlinks + Apollo .graphql Subgraphs + TS/Go/Python + OAuth2/JWT Diff-Guard + Atomic Rollback Mode/Symlink Preservation)', () => {
  it('runs all 4 live stages end-to-end within 120s CI timeout with zero temp leakage, zero secret leaks, and zero repo pollution', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-openbanking-isolated-tmp-'));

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
        'Large-Project Demo #40: 1,600-File Open-Banking GraphQL Federation Monorepo (100755 Executable Scripts + 120000 Tracked In-Repo Symlinks + Apollo .graphql Subgraphs + TS/Go/Python + OAuth2/JWT Diff-Guard + Atomic Rollback Mode/Symlink Preservation)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 1,600-File Boot + Atomic Rollback Mode Preservation (100755 Executable & 120000 Tracked Symlink)',
        'tracked files (>= 1600) |',
        '.graphql +',
        '100755=scripts/migrate-db.sh | 120000=schemas/current.graphql -> ../subgraphs/accounts-ts/schema.graphql',
        'Rollback 100755: locked(overwrite+chmod644)=PASS(mode=0o755) | headBlob=PASS(mode=0o755) | chmodOnly=PASS',
        'Rollback 120000: locked(symlink->plain)=PASS(isSymlink=true) | headBlob=PASS(isSymlink=true) | target=../subgraphs/accounts-ts/schema.graphql',
        '(< 1000ms over',
        '[Stage 2] OAuth2/JWT SECURITY_GUARD_REGRESSION + DECL_HEADER_RE Live Verification',
        'DECL_HEADER_RE : verifyOAuth2Token(_tok) body-guard deletion=CAUGHT(SECURITY_GUARD_REGRESSION) | pureParamRename=0 FP | sigOnlyRename=0 FP',
        'Diff-Guard FP  : author.ts=0 FP | authorities/directory.ts=0 FP | syntheticOAuth2Secrets=CAUGHT(2 SECRET_EXPOSURE)',
        '[Stage 3] Built-In 3-Language Subgraph Verification (Real Vitest + Real Go go test -json + Real Python unittest, 0 custom verifiers) + Deferred Federated Integration Oracle -> P1-P4 Closeout',
        'Host Rollback  : compiled dsh-host bash tamper=BLOCKED(FIREWALL_BLOCKED) | 100755=PRESERVED | 120000=PRESERVED',
        'Live DiffGuard : compiled dsh-host submit_unit(verifyOAuth2Token(_tok))=BLOCKED(SECURITY_GUARD_REGRESSION) | upgraded+author+authorities=0 FP',
        'Subgraph TS    : built-in Vitest (orc-accounts-vitest) | RED -> GREEN (passed=2, tsconfig locked) | orc-supergraph-e2e=unverified (deferred) | customVerifiers=0',
        'Subgraph Go    : built-in go test -json (cwd=subgraphs/payments-go) | RED -> GREEN (passed=3) | orc-supergraph-e2e=unverified (STILL deferred) | customVerifiers=0',
        'Subgraph Py+E2E: built-in python3 -m unittest (cwd=subgraphs/risk-py) | RED -> GREEN (passed=4, __pycache__=0) -> triggered orc-supergraph-e2e=proven (passed=1) | customVerifiers=0',
        'attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        '[Stage 4] Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
        'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=OK',
        'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=4/4 | curia=repoRoot/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | migrateDbExecIntact=true | symlinkIntact=true | secretLeaks=0 | exposedBugs=0',
        'Summary        : PASS in ',
        '100755+120000 rollback=PRESERVED',
        '| Vitest+Go+Python=PASS | Curia 0 warnings | zero repo pollution',
      ]) {
        expect(out).toContain(marker);
      }

      expect(out).not.toContain(SYNTH_OAUTH_BEARER);
      expect(out).not.toContain(SYNTH_BANK_API_KEY);
      expect(err).not.toContain(SYNTH_OAUTH_BEARER);
      expect(err).not.toContain(SYNTH_BANK_API_KEY);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(1600);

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
