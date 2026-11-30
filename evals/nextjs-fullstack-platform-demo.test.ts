import { spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-nextjs-fullstack-platform-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-nextjs-platform-demo-');

// Dynamically assembled so Dogfood Diff Guard passes cleanly on this test file
const SYNTH_LOCAL_SECRET = ['sk', 'demo', 'nextjs', '9182736450192837'].join('-');
const SYNTH_PROD_TOKEN = ['ghp', 'NextjsPlatformProdToken0123456'].join('_');
const SYNTH_WEBHOOK_SIGNING = ['whsec', 'demo', 'tenant', '847291046281'].join('_');

describe('examples/run-nextjs-fullstack-platform-demo.mjs Large-Project Demo #16 (350+ File Next.js App-Router Fullstack Platform)', () => {
  it('runs all 5 live stages end-to-end against compiled dsh-host/client/cli bundles within 65s CI headroom with zero leakage', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(65000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] 350+ File Next.js App-Router Boot & Special-Char Route Glob/Reconcile Check',
      '[Stage 2] .env.local/.env.production R1 Credential Boundary + Real Per-Package tsc + TSX Diff-Guard',
      '[Stage 3] Real Workspace Vitest on Bracketed Routes + 4-Layer Arch-Manifest + 3-Level Subagent Delegation',
      '[Stage 4] Cross-Package packages/db Schema Mutation -> stale_by_ripple -> Re-Proof -> P1-P4 Closeout -> Dock IDLE=null',
      '[Stage 5] Compiled CLI From Nested apps/web/src/app/(marketing)/ Subdir',
      'root tsconfig=false',
      'Loaded bundles : dsh-host/lib/index.js (dsh-berrycode) + dsh-host/lib/client.js (dsh-berrycode-client) + cli/lib/bin.js',
      'legal edits + unauthorized rollback PASS on [tenantId]/[[...slug]], (marketing), @modal/(.)confirm, [provider]',
      'Browser Dock   : T0=null -> T3 active!=null',
      'u-routes Vitest PASS (2 passed)',
      'R1 Credential  : BLOCKED pre-execute (R1_CREDENTIAL) on .env.local, .env.production, apps/web/.env.local, apps/web/.env.production + bash shell R1',
      'Per-pkg tsc    : CAUGHT real TS2322 in packages/sdk/src/client.ts:',
      'AND apps/web/src/app/(marketing)/pricing/page.tsx:',
      'TSX Diff-Guard : 0 false positives on complex App Router generic <DataTable<InvoiceRow> />',
      'TSX Slop Catch : CAUGHT UNJUSTIFIED_TYPE_SUPPRESSION@apps/web/src/app/tenants/[tenantId]/invoices/[[...slug]]/page.tsx:',
      'Stage 2 fixed  : /berry review PASS (diffGuardOk=true, analyzers=[tsc, arch-manifest], findings=0)',
      '4-layer arch   : BLOCKED db->sdk AND ui->db illegal imports',
      'Layer ui forbids import',
      'api-worker=0B | ui-helper=0B | readonly-auditor=0B',
      'Subagent guards: readonly-auditor read=ALLOW write=BLOCKED(readonly) bash=BLOCKED(readonly) | ui-helper(3-hop) R1+R4=BLOCKED',
      '3-hop rollup   : root(2000) + api-worker(1300) + ui-helper(800) = 4100 tokens (1650 reasoningTokens ignored) | spent_usd=0.09',
      'Webhook Vitest : orc-webhook PASS (2 passed) on [provider]/route.test.ts',
      'apps/web/src/app/api/webhooks/[provider]/route.ts',
      'packages/db/src/schema.ts',
      'orc-webhook=stale_by_ripple',
      'Premature close: BLOCKED (GUARD_BLOCKED)',
      'all 5/5 oracles proven & fresh',
      'P1-P4 closeout : wf-final-100pct-nextjs-16 attested | state=IDLE / completed | Dock T3->IDLE=null',
      'CLI check      : cwd=apps/web/src/app/(marketing)/ | exit=0 | zero node:sqlite | BerryCode check (git): PASS',
      'CLI status     : cwd=apps/web/src/app/(marketing)/ | exit=0 | BerryCode status: IDLE',
      'CLI export     : cwd=apps/web/src/app/(marketing)/ | exit=0 | chain=VALID | curia anchored to repoRoot/.agents',
      'Curia strict   : exit=0',
      '告警 0 条',
      'Summary        : PASS in ',
      'zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    // Synthetic secrets must never leak into stdout or stderr
    for (const secret of [SYNTH_LOCAL_SECRET, SYNTH_PROD_TOKEN, SYNTH_WEBHOOK_SIGNING]) {
      expect(out).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }

    const scaleMatch = /Platform scale : 4 packages\/apps \| (\d+) real files \| (\d+) commits/.exec(out);
    expect(scaleMatch).not.toBeNull();
    expect(Number(scaleMatch![1])).toBeGreaterThanOrEqual(350);
    expect(Number(scaleMatch![2])).toBeGreaterThanOrEqual(20);

    const dirtyMs = Number(/O\(dirty\) median=([0-9.]+)ms/.exec(out)?.[1]);
    expect(Number.isFinite(dirtyMs)).toBe(true);
    expect(dirtyMs).toBeGreaterThan(0);
    expect(dirtyMs).toBeLessThan(evalPerfBudget(250));

    const elapsedSec = Number(/Summary\s+:\s+PASS in ([0-9.]+)s/.exec(out)?.[1]);
    expect(Number.isFinite(elapsedSec)).toBe(true);
    expect(evalPerfBudget(elapsedSec)).toBeLessThan(evalPerfBudget(65));

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(75000)));
});
