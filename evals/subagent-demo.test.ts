import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-subagent-steering-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-subagent-demo-');

describe('examples/run-subagent-steering-demo.mjs 4-stage multi-agent governance showcase', () => {
  it('runs end-to-end with exit code 0, emits all 4 stage markers, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Zero-Tax Capsule & Read-Only Isolation',
      '[Stage 2] Risk-Aware Model Routing',
      '[Stage 3] Zero-LLM 4-Way Prewarm Pack + L1 Reuse Catalog',
      '[Stage 4] Multi-Hop 4-Bucket Token Rollup & Stubborn-Child Amend Reparenting',
      'interpolate=false',
      'Subagent tax   : impl-child=0B | helper-grandchild=0B | readonly-auditor=0B',
      'ReadOnly guard : read=ALLOW | write=BLOCKED(readonly) | bash=BLOCKED(readonly)',
      'Grandchild R1-4: R1_CREDENTIAL | R2_OUT_OF_LEASE | R3_DESTRUCTIVE | R4_LOCKED_TEST (all BLOCKED)',
      'Route #1 Wave0 : selection=frontier | role=architect | orthogonal=false',
      'Route #2 Auth  : selection=frontier | role=implementer_high | orthogonal=false',
      'Route #3 R2    : selection=frontier | role=implementer_high | orthogonal=true',
      'Route #4 EcoW1 : selection=fast | role=implementer_eco | orthogonal=false',
      'Route #5 1-Fam : selection=inherit | agentOptions={}',
      'L1 Reuse Catalog=',
      '4-way contents : Exports(helper.mjs) + Co-change(tax-rules.mjs) + FTS5(discount rounding cap) + Curia(BILLING.md v2.0.0)',
      'prewarmContamination=false',
      '4-bucket rollup: root(2000) + child(1500) + grandchild(1000) = 4500 tokens (1950 reasoningTokens ignored) | spent_usd=0.09',
      'Amend cancel   : cancelledSubagents=2/3 (impl-child, readonly-auditor purged) | stubborn=helper-grandchild',
      'Reparenting    : helper-grandchild edge sess-impl-child -> sess-lead | policy=r1_r4 | post-amend R1-R4=BLOCKED',
      'Post-amend roll: sqlite spent_tokens=4700 | spent_usd=0.10 | gitDirty=false',
    ]) {
      expect(out).toContain(marker);
    }

    expect(out).toMatch(
      /Summary\s+:\s+PASS in \d+\.\d+s \| subagents=3 \| routing=5\/5 \| prewarm=\d+B\/2200B \| zero repo pollution/,
    );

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
  }, Math.round(harnessBudget(30000)));
});
