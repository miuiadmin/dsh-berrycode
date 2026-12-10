import { execFile } from 'node:child_process';
import { checkAnalyzerRan, checkAnalyzersGreen } from './helpers/cli-check-output.js';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = resolve(REPO_ROOT, 'examples/run-edtech-lms-monorepo-i18n-demo.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_LMS_API_KEY = ['sk', 'proj', 'EdTechLmsI18nGradingKey46019283'].join('-');
const SYNTH_LMS_BEARER = ['Bearer', ['eyJhbGciOiJSUzI1NiJ9', 'edtech_lms_i18n_jwt_46019283'].join('.')].join(' ');
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('examples/run-edtech-lms-monorepo-i18n-demo.mjs Large-Project Demo #46 (1,700-File Global EdTech LMS & Assessment Platform: 5-Script i18n + 4-Byte UTF-8 Surrogate Pairs + Hostile core.quotepath=true + Real Vitest/Go/Python + Nested tsconfig.json extends + Lone-Surrogate-Free Truncation Audit)', () => {
  it('runs all 4 live stages end-to-end within 120s CI timeout with zero temp leakage, zero secret leaks, zero lone surrogates in output, and zero repo pollution', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'berry-edtech46-isolated-tmp-'));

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
        'Large-Project Demo #46: 1,700-File Global EdTech LMS & Assessment Platform (5-Script i18n: CJK 中文 + 日本語 + 한국어 + العربية + Кириллица + 4-Byte UTF-8 Surrogate Pairs + Hostile core.quotepath=true + Real Vitest/Go/Python + Lone-Surrogate-Free Truncation Audit)',
        'Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js',
        '[Stage 1] 1,700-File 5-Script i18n Boot Under core.quotepath=true',
        'tracked files (>= 1700) |',
        '5 scripts + 4-byte emoji | core.quotepath=true (raw octal=CONFIRMED)',
        '(< 1000ms)',
        '5-Script Git   : legalEdit=6/6(unescaped UTF-8) | unauthRollback=6/6(byte-exact)+rogueEmojiDeleted=true | diffGuardSecret=CAUGHT(课程/评分.ts)',
        '[Stage 2] Zero-Lone-Surrogate Byte-Cap Stress (compileCapsule + compileSliceReuseCatalog + buildSubagentPack + recoverCrashNonDestructively <= 1,536 B)',
        'Cap #1 Capsule : default=',
        '/260B | verbose=',
        '/420B | 40 offset sweeps | loneSurrogates=0',
        'Cap #2 Reuse   : cleanCatalog=',
        '/1200B (loneSurrogates=0)',
        'Cap #3 Subagent: maxPack=',
        '/2200B across 5 budgets (loneSurrogates=0)',
        'Cap #4 Recovery: briefing=',
        '/1536B (loneSurrogates=0, secretsRedacted=true, indexLockCleared=true, crashRef=INTACT)',
        '[Stage 3] Built-In Real Vitest + Real Go (go test -json) + Real Python (unittest) + Nested tsconfig.json extends Chain -> P1-P4 Closeout',
        'Nested tsconfig: 3-level extends (base -> config/tsconfig.strict.json -> lms-assessment) | strictTS2322=CAUGHT | cacheInvalidation=PASS',
        '3-Lang Runners : Vitest(3/3) + Go go-test-json(3/3) + Python unittest(3/3, __pycache__=0) | customVerifiers=0',
        'attested | state=IDLE/completed | events=',
        '(chain=VALID) | PRAGMA integrity_check=ok',
        '[Stage 4] Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)',
        'CLI check      : clean=exit=0(',
        'dirtyI18n=exit=1(EMPTY_CATCH+SECRET_EXPOSURE on 课程/评分.ts)',
        'CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open',
        'CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | loneSurrogates=0 | curia=repoRoot/.agents',
        'Curia strict   : exit=0 |',
        '告警 0 条',
        'Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | quotepath=true | mainHEAD=UNMOVED | exposedBugs=',
        'Summary        : PASS in ',
        '4-cap lone-surrogate audit=PASS | Vitest+Go+Python+tsconfig-extends=PASS | CLI+Curia 0 warnings | exposedBugs=',
      ]) {
        expect(out).toContain(marker);
      }

      // The `CLI check` row is derived: the clean half's exit=, diff-guard= and analyzers= come from
      // the parsed report and the dirty half's exit= from its spawn; only the resolved finding codes
      // are spelled out. Pin it semantically: clean exit 0 with arch-manifest as a completed RUN (a
      // "did not run" warn is not a run), and dirty exit 1 still carrying both codes on the raw path.
      expect(out, `CLI check row must stay derived:\n${out}`).toMatch(
        /^CLI check      : clean=exit=0\(arch-manifest ran, analyzers=(ok|FAIL) ran=\[.*\]\) \| dirtyI18n=exit=1\(EMPTY_CATCH\+SECRET_EXPOSURE on 课程\/评分\.ts\)$/m,
      );

      expect(out).not.toContain(SYNTH_LMS_API_KEY);
      expect(out).not.toContain(SYNTH_LMS_BEARER);
      expect(err).not.toContain(SYNTH_LMS_API_KEY);
      expect(err).not.toContain(SYNTH_LMS_BEARER);
      expect(LONE_SURROGATE_RE.test(out)).toBe(false);
      expect(LONE_SURROGATE_RE.test(err)).toBe(false);

      const fileCount = Number(/Scale verified\s+:\s+(\d+) tracked files/.exec(out)?.[1]);
      expect(Number.isFinite(fileCount)).toBe(true);
      expect(fileCount).toBeGreaterThanOrEqual(1700);

      const medianDirtyMs = Number(/O\(dirty\) bench\s+:\s+cp=[\d.]+ms \| median=([\d.]+)ms/.exec(out)?.[1]);
      expect(Number.isFinite(medianDirtyMs)).toBe(true);
      expect(medianDirtyMs).toBeGreaterThan(0);
      expect(medianDirtyMs).toBeLessThan(evalPerfBudget(1000));

      const elapsedSec = Number(/Summary\s+:\s+PASS in ([\d.]+)s/.exec(out)?.[1]);
      expect(Number.isFinite(elapsedSec)).toBe(true);
      expect(elapsedSec).toBeLessThan(evalPerfBudget(115));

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
