import { spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-monorepo-demo.mjs');

const isDemoTempDir = (name: string): boolean => name.startsWith('dsh-berrycode-monorepo-demo-');

describe('examples/run-monorepo-demo.mjs 3-package monorepo demo', () => {
  it('runs end-to-end with exit code 0, emits all stage markers, and leaves zero leftover temp dirs', () => {
    const beforeTmp = new Set(readdirSync(tmpdir()).filter(isDemoTempDir));

    const res = spawnSync(process.execPath, [DEMO_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(30000)),
    });

    expect(res.status, `Demo stderr:\n${res.stderr}\nDemo stdout:\n${res.stdout}`).toBe(0);

    const out = res.stdout;
    for (const marker of [
      '[Stage 1] Isolated 3-Package Monorepo Sandbox & Built Bundle Boot',
      '[Stage 2] Wave 0 Shared Primitive, .berrycode/arch-manifest.yaml Guard & L1 Living Reuse Catalog',
      '[Stage 3] Downstream packages/billing Prewarm (ContextPrewarmerEngine.buildSubagentPack <= 2,200 B)',
      '[Stage 4] Cross-Package Ripple Invalidation (stale_by_ripple), Premature Close Block & Re-Proof',
      '[Stage 5] Built CLI check, export --curia & Real check-docs.mjs --strict Validation',
      'Packages       : packages/shared -> packages/billing -> packages/gateway',
      'arch-manifest@packages/shared/src/money.mjs:1 Layer shared forbids import "../../gateway/src/router.mjs"',
      'shared_primitive recorded -> packages/shared/src/money.mjs: formatCents',
      'ContextPrewarmerEngine.buildSubagentPack (',
      '<= 2200 B)',
      '[L1 Reuse Catalog] | packages/shared/src/money.mjs: formatCents',
      'dep_index(orc-billing)=[packages/billing/src/invoice.mjs, packages/billing/tests/invoice.test.mjs, packages/shared/src/money.mjs]',
      'orc-billing=stale_by_ripple',
      'Premature close: BLOCKED (GUARD_BLOCKED)',
      'REQ-BILLING',
      'orc-billing=proven',
      'state=IDLE / completed',
      'CLI check      : exit=0 | BerryCode check (git): PASS',
      'CLI export     : exit=0 | chain=VALID | curiaReport & curiaNote generated',
      'Curia strict   : exit=0',
      '检查 2 篇 / 告警 0 条',
      'Summary        : PASS',
    ]) {
      expect(out).toContain(marker);
    }

    const prewarmBytes = Number(/ContextPrewarmerEngine\.buildSubagentPack \((\d+) B <= 2200 B\)/.exec(out)?.[1]);
    expect(Number.isFinite(prewarmBytes)).toBe(true);
    expect(prewarmBytes).toBeGreaterThan(0);
    expect(prewarmBytes).toBeLessThanOrEqual(2200);

    const tempRepo = /Temp Git repo\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    const tempDsh = /External DSH\s+:\s+(.+)/.exec(out)?.[1]?.trim();
    expect(tempRepo).toBeTruthy();
    expect(tempDsh).toBeTruthy();
    expect(existsSync(tempRepo!)).toBe(false);
    expect(existsSync(tempDsh!)).toBe(false);

    const leakedTmp = readdirSync(tmpdir()).filter((name) => isDemoTempDir(name) && !beforeTmp.has(name));
    expect(leakedTmp).toEqual([]);
  }, Math.round(harnessBudget(30000)));
});
