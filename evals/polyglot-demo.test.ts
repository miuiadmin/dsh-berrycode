import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-polyglot-monorepo-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-polyglot-demo-');

describe('examples/run-polyglot-monorepo-demo.mjs 4-language polyglot monorepo demo', () => {
  it('runs end-to-end with exit code 0, verifies all 5 stages across JS/TS+Python+Go+Rust, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(60000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] TypeScript/JS Service (services/api-js/)',
      'UNJUSTIFIED_TYPE_SUPPRESSION',
      'NODE_V8_COVERAGE=',
      '[Stage 2] Python 3 Service (services/pricing-py/)',
      'ancestor services/pricing-py/conftest.py locked',
      'EMPTY_CATCH',
      '[Stage 3] Go Service (services/gateway-go/)',
      'TEST_SKIP_OR_TAUTOLOGY',
      '[Stage 4] Rust Crate (services/ledger-rs/)',
      'BLOCKED #[ignore] (TEST_SKIP_OR_TAUTOLOGY) while allowing #[derive(Debug)]',
      '--message-format=json (cargo-json)',
      '0-test=ZERO_TESTS_EXECUTED',
      '[Stage 5] Unified T2 Closeout + Built CLI check & export --json',
      'state=IDLE / completed',
      'CLI export     : exit=0 | eventChainValid=true | units=4/4 done | oracles=4/4 proven',
      'Summary        : PASS in ',
      'langs=JS/TS+Python+Go+Rust(4/4) | cliCheck=0 | chainValid=true | zero repo pollution',
    ]) {
      expect(out).toContain(marker);
    }

    // The `CLI check` row is derived (`exit=` from the spawn and the report head parsed to
    // `<mode> <verdict>`), so no verdict sentence is hand-copied into the demo.
    expect(out, `CLI check row must stay derived:\n${out}`).toMatch(/^CLI check      : exit=0 — git PASS \(zero node:sqlite\)$/m);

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
  }, Math.round(harnessBudget(65000)));
});
