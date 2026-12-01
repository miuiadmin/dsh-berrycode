import { execFile } from 'node:child_process';
import {
  machineBudget as evalMachineBudget,
  perfBudget as evalPerfBudget,
  harnessBudget,
} from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-blockchain-defi-protocol-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_VAULT_SECRET = ['sk', 'proj', 'DefiVaultSignKey83719204'].join('-');
const SYNTH_RELAY_TOKEN = ['ghp', 'EthBridgeRelayerToken91827364'].join('_');

describe('examples/run-blockchain-defi-protocol-demo.mjs Large-Project Demo #37 (1,300-File Web3 / DeFi Smart-Contract & Zero-Knowledge Protocol Monorepo: Solidity .sol + Circom .circom + Real Rust cargo-json Prover + Real Go go test -json Relayer + TS SDK vitest + Security-Critical Globs + W57-AUD-02 Split-Req Sibling Deferral + 100 FTS5 Ledger Notes)', () => {
  it('runs all 4 live stages end-to-end within 120s CI timeout with zero temp leakage, zero secret leaks, and zero repo pollution', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-defi-zk-isolated-tmp-'));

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
        'Large-Project Demo #37: 1,300-File Web3 / DeFi Smart-Contract & Zero-Knowledge Protocol Monorepo (Solidity .sol + Circom .circom + Real Rust cargo-json Prover + Real Go go test -json Relayer + TS SDK vitest + Security-Critical Globs + Split-Req Sibling Deferral u-vault-a/u-vault-b + 100 FTS5 Ledger Notes)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 1,300-File DeFi Protocol Boot + Solidity/Circom SECURITY_GUARD_REGRESSION & O(dirty) Benchmark',
        'tracked files (>= 1300) |',
        'Solidity .sol +',
        'Circom .circom + Rust prover + Go relayer + TS SDK',
        'Diff-Guard Sec : default=[VaultAuth.ts, SignerGuard.sol] | globs=[contracts/vault/**, circuits/zk/** -> +TreasuryEscrow.sol, +WithdrawProof.circom] | author+authorities=0 false positives | refactorGuard=PASS | secretProbe=CAUGHT(2)',
        '(< 1000ms over',
        '[Stage 2] Split-Req Sibling Deferral (W57-AUD-02 Live Proof: REQ-VAULT across u-vault-a & u-vault-b + u-relayer + orc-e2e-bridge)',
        'Step 2a u-vault-a : ran=[orc-vault-deposit] (vitest passed=2, author.ts=0 FP) | orc-e2e-bridge=unverified (deferred)',
        'Step 2b u-relayer : ran=[orc-relayer-go] (go test -json cwd=relayer/eth-go passed=4) | orc-e2e-bridge=unverified (STILL deferred by pending sibling u-vault-b!)',
        'Step 2c u-vault-b : live VaultAuth regression=BLOCKED(SECURITY_GUARD_REGRESSION) -> upgrade+withdraw -> ran=[orc-e2e-bridge, orc-vault-deposit] | orc-e2e-bridge=proven (W57-AUD-02 LIVE PROOF PASS)',
        '[Stage 3] 100-Note FTS5 berry_recall Scale Stress + Built-In Real Rust (cargo-json) + Real Go (go test -json) + Real Vitest + Adversarial FTS5 Queries (NEAR/0, ((, OR *)',
        'FTS5 100-notes : 100 seeded (',
        '(< 500ms) | caps(99999->1536B, 512B)=STRICT',
        'Adversarial FTS: 14/14 safe (NEAR/0, ((, OR *, SQLi, NUL, 12KB bomb) |',
        'Rust cargo-json: built-in runOracleInPlace (cwd=prover/zk-rs) |',
        '| RED -> GREEN (passed=3) | targetInRepo=0 | customVerifiers=0',
        'Go & Vitest    : Go(cwd=relayer/eth-go, go test -json, passed=4) + Vitest(orc-vault-deposit=2, orc-e2e-bridge=1, orc-sdk-zk=3, tsconfig locked) | customVerifiers=0',
        '[Stage 4] P1-P4 Closeout + Compiled CLI check / status / debt / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
        'attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        'CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI debt       : exit=0 | Active debt ledger (33): verified',
        'CLI export     : exit=0 | eventChainValid=true | units=5/5 | oracles=5/5 | curia=repoRoot/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | rustTargetInRepo=0 | secretLeaks=0 | exposedBugs=',
        'Summary        : PASS in ',
        'W57-AUD-02=PASS | FTS5(100 notes)=',
        '| Rust+Go+Vitest=PASS | Curia 0 warnings | zero repo pollution',
      ]) {
        expect(out).toContain(marker);
      }

      expect(out).not.toContain(SYNTH_VAULT_SECRET);
      expect(out).not.toContain(SYNTH_RELAY_TOKEN);
      expect(err).not.toContain(SYNTH_VAULT_SECRET);
      expect(err).not.toContain(SYNTH_RELAY_TOKEN);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(1300);

      const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+cp=[\d.]+ms \| median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

      const medianRecallMs = Number(/recall median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianRecallMs)).toBe(true);
      expect(medianRecallMs).toBeGreaterThan(0);
      // Single-process FTS5 micro-benchmark: use the machine-scale budget with a sane absolute
      // base (local stays at 500ms, CI scales) instead of a 20ms bound that flakes on any loaded
      // host, and instead of the large-repo E2E factor. This mirrors the demo's own
      // machineBudget(500) guard; the functional byte-cap/recall assertions above are unaffected.
      expect(medianRecallMs).toBeLessThan(evalMachineBudget(500));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(115));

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

      const leakedTmp = readdirSync(isolatedTmp).filter((name) => name !== 'node-compile-cache');
      expect(leakedTmp).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  }, Math.round(harnessBudget(120000)));
});
