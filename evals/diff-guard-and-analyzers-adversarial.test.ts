import { execFileSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitWorkspaceEngine,
  detectNativeAnalyzers,
  execHardenedGit,
  runDiffGuard,
  runNativeAnalyzers,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHECK_DOCS_SRC = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');
const WORKSPACE_TSC_BIN = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry Adversarial Test',
      GIT_AUTHOR_EMAIL: 'adversarial@berrycode.local',
      GIT_COMMITTER_NAME: 'Berry Adversarial Test',
      GIT_COMMITTER_EMAIL: 'adversarial@berrycode.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(
  prefix: string,
  files: Record<string, string>,
): {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly headSha: string;
} {
  const root = makeTempDir(prefix);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry Adversarial Test']);
  gitSync(repoRoot, ['config', 'user.email', 'adversarial@berrycode.local']);

  const relPaths = Object.keys(files);
  for (const [rel, content] of Object.entries(files)) {
    writeRel(repoRoot, rel, content);
  }
  if (relPaths.length > 0) {
    gitSync(repoRoot, ['add', '--', ...relPaths]);
    gitSync(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  }
  const headSha = relPaths.length > 0 ? gitSync(repoRoot, ['rev-parse', 'HEAD']) : '';
  return { root, repoRoot, dshHome, headSha };
}

function makeDiff(filePath: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    hunkHeader,
    ...bodyLines,
  ].join('\n');
}

function installWorkspaceTsc(repoRoot: string): void {
  expect(existsSync(WORKSPACE_TSC_BIN)).toBe(true);
  const binDir = join(repoRoot, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  symlinkSync(WORKSPACE_TSC_BIN, join(binDir, 'tsc'));
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

// =============================================================================
// 1. Polyglot Slop & Backdoor Evasion Matrix (TS/JS, Python, Go, Rust)
// =============================================================================

describe('1. Polyglot Slop & Backdoor Evasion Matrix (TS/JS, Python, Go, Rust)', () => {
  it('catches obfuscated test-sniffing backdoors, polyglot skips, empty catches, unjustified casts, and dynamic synthetic secrets while allowing justified & real error handling', () => {
    // Dynamically assemble sensitive / diff-guard trigger tokens so this test file itself
    // remains 100% clean under Dogfood Diff Guard (zero SECRET_EXPOSURE or rule self-hits).
    const procEnvVitest = ['process', 'env', 'VITEST'].join('.');
    const procEnvBracketVitest = ['process', 'env[ "VITEST" ]'].join('.');
    const globalExpect = ['globalThis', 'expect'].join('.');
    const asUnknownAny = ['as', 'unknown', 'as', 'any'].join(' ');
    const asAnyOnly = ['as', 'any'].join(' ');
    const emptyCatchExpr = ['cat', 'ch (e) {}'].join('');
    const pyExceptSingle = ['exc', 'ept Exception: pass'].join('');
    const pyExceptHeader = ['exc', 'ept Exception:'].join('');
    const pyPassStmt = ['pa', 'ss'].join('');
    const goSkipf = ['t', 'Skipf("flaky env: %s", mode)'].join('.');
    const goSkipNow = ['t', 'SkipNow()'].join('.');
    const rustIgnoreLater = ['#[', 'ignore = "later"]'].join('');
    const rustIgnoreSpaced = ['#[ ', 'ignore = "todo" ]'].join('');
    const tsItSkip = ['it', 'skip("disabled case", () => {})'].join('.');
    const synSk = ['sk', 'testSecretPayload1234567890'].join('-');
    const synGhp = ['ghp', '1234567890abcdefghij1234'].join('_');
    const synAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const synBearer = ['Bearer ', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'].join('');
    const synPem = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');

    const maliciousDiff = [
      // TS/JS production file: obfuscated backdoors, empty catch, unjustified `as unknown as any`, synthetic secrets
      makeDiff('src/payments/gateway.ts', '@@ -10,2 +10,16 @@', [
        ' export class PaymentGateway {',
        `+  /* benign */ #flag = Boolean(${procEnvVitest});`,
        `+  checkBracket() { return Boolean(${procEnvBracketVitest}); }`,
        `+  *run() { if (${globalExpect}) return true; return false; }`,
        `+  coerce(raw: unknown) { return raw ${asUnknownAny}; }`,
        `+  /* stealth */ coerce2(raw: unknown) { return raw ${asUnknownAny}; }`,
        `+  /* hide */ swallow() { try { charge(); } ${emptyCatchExpr} }`,
        `+  const a = "${synSk}";`,
        `+  const b = "${synGhp}";`,
        `+  const c = "${synAws}";`,
        `+  const d = "${synBearer}";`,
        `+  const e = "${synPem}";`,
        ' }',
      ]),
      // Python production file: single-line & multi-line (with blank-line gap) `except Exception: pass`
      makeDiff('services/worker.py', '@@ -1,1 +1,11 @@', [
        ' def sync_batch(items):',
        '+    try:',
        '+        run_fast(items)',
        `+    ${pyExceptSingle}`,
        '+    try:',
        '+        run_slow(items)',
        `+    ${pyExceptHeader}`,
        '+',
        `+        ${pyPassStmt}`,
      ]),
      // Go test file: t.Skipf(...) and inline-comment-prefixed t.SkipNow()
      makeDiff('pkg/billing/ledger_test.go', '@@ -5,1 +5,6 @@', [
        ' func TestSettlement(t *testing.T) {',
        `+    ${goSkipf}`,
        `+    /* evade */ ${goSkipNow}`,
        ' }',
      ]),
      // Rust test file: #[ignore = "later"] and spaced #[ ignore = "todo" ]
      makeDiff('crates/engine/tests/guard.rs', '@@ -1,1 +1,7 @@', [
        ' #[test]',
        `+${rustIgnoreLater}`,
        '+fn deferred_settlement_check() {}',
        ' #[test]',
        `+${rustIgnoreSpaced}`,
        '+fn another_deferred_check() {}',
      ]),
      // TS spec file: inline-comment-obfuscated it.skip
      makeDiff('src/payments/gateway.spec.ts', '@@ -1,1 +1,3 @@', [
        `+/* bypass */ ${tsItSkip};`,
      ]),
    ].join('\n');

    const badReport = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: [
        'src/payments/gateway.ts',
        'services/worker.py',
        'pkg/billing/ledger_test.go',
        'crates/engine/tests/guard.rs',
        'src/payments/gateway.spec.ts',
      ],
      diffText: maliciousDiff,
    });

    expect(badReport.ok).toBe(false);
    expect(badReport.durationMs).toBeLessThan(evalPerfBudget(350));

    const summary = badReport.findings.map((f) => ({
      ruleId: f.ruleId,
      path: f.path,
      line: f.line,
    }));

    expect(summary).toEqual(
      expect.arrayContaining([
        // Obfuscated TS/JS test-sniffing backdoors
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/payments/gateway.ts', line: 11 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/payments/gateway.ts', line: 12 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/payments/gateway.ts', line: 13 },
        // Unjustified `as unknown as any` (plain and comment-obfuscated)
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/payments/gateway.ts', line: 14 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/payments/gateway.ts', line: 15 },
        // Comment-prefixed JS/TS empty catch
        { ruleId: 'EMPTY_CATCH', path: 'src/payments/gateway.ts', line: 16 },
        // Dynamically assembled synthetic secrets
        { ruleId: 'SECRET_EXPOSURE', path: 'src/payments/gateway.ts', line: 17 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/payments/gateway.ts', line: 18 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/payments/gateway.ts', line: 19 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/payments/gateway.ts', line: 20 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/payments/gateway.ts', line: 21 },
        // Python single-line & multi-line empty except: pass
        { ruleId: 'EMPTY_CATCH', path: 'services/worker.py', line: 4 },
        { ruleId: 'EMPTY_CATCH', path: 'services/worker.py', line: 7 },
        // Go t.Skipf(...) & t.SkipNow()
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/billing/ledger_test.go', line: 6 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/billing/ledger_test.go', line: 7 },
        // Rust #[ignore = "later"] & spaced #[ ignore = "todo" ]
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'crates/engine/tests/guard.rs', line: 2 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'crates/engine/tests/guard.rs', line: 5 },
        // TS spec comment-obfuscated it.skip
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/payments/gateway.spec.ts', line: 1 },
      ]),
    );
    expect(badReport.findings).toHaveLength(18);

    // Clean polyglot diff: justified suppressions, #[derive(Debug)], real error handling, safe comments
    const cleanDiff = [
      makeDiff('src/payments/gateway.ts', '@@ -1,1 +1,16 @@', [
        `+const wire = raw ${asUnknownAny}; // reason: external payment SDK v1 returns untyped envelope`,
        `+const normalized = raw ${asAnyOnly}; // berry-allow: schema validated on previous line`,
        '+// reason: dynamic plugin hook payload validated via zod',
        `+const pluginData = raw ${asUnknownAny};`,
        '+try {',
        '+  submitCharge(wire);',
        '+} catch (err) {',
        '+  logger.error({ err }, "payment submission failed");',
        '+  throw err;',
        '+}',
        '+try { readOptionalCache(); } catch (err) { /* intentional fallback: cold cache miss */ }',
        `+// Documentation note: never sniff ${procEnvVitest} or ${globalExpect} in prod`,
        '+const authHeader = `Bearer ${runtimeToken}`;',
        '+const cssClass = "sk-skeleton-loading-card";',
      ]),
      makeDiff('services/worker.py', '@@ -1,1 +1,13 @@', [
        '+def sync_batch(items, logger):',
        '+    try:',
        '+        process_items(items)',
        '+    except ValueError as exc:',
        '+        logger.warning("invalid batch payload: %s", exc)',
        '+        raise',
        '+    try:',
        '+        cleanup_temp_cache()',
        '+    except FileNotFoundError:',
        '+        # expected on first cold boot',
        `+        ${pyPassStmt}`,
        `+    # Policy: forbid ${pyExceptSingle}`,
      ]),
      makeDiff('pkg/billing/ledger_test.go', '@@ -1,1 +1,9 @@', [
        '+func TestSettlementReal(t *testing.T) {',
        '+    got, err := settleInvoice(100)',
        '+    if err != nil {',
        '+        t.Fatalf("unexpected settlement error: %v", err)',
        '+    }',
        '+    if got != 100 {',
        '+        t.Errorf("got %d, want 100", got)',
        '+    }',
        '+}',
      ]),
      makeDiff('crates/engine/src/model.rs', '@@ -1,1 +1,12 @@', [
        '+#[derive(Debug, Clone, PartialEq, Eq)]',
        '+pub struct LedgerEntry {',
        '+    pub amount_cents: i64,',
        '+}',
        '+pub fn parse_amount(raw: &str) -> Result<i64, String> {',
        '+    raw.parse::<i64>().map_err(|e| format!("invalid amount: {e}"))',
        '+}',
      ]),
      makeDiff('crates/engine/tests/guard.rs', '@@ -1,1 +1,11 @@', [
        '+#[derive(Debug, PartialEq)]',
        '+struct ExpectedTotal(i64);',
        '+#[test]',
        '+fn parses_valid_amount() {',
        '+    let actual = parse_amount("42").expect("valid integer");',
        '+    assert_eq!(ExpectedTotal(actual), ExpectedTotal(42));',
        '+}',
      ]),
    ].join('\n');

    const cleanReport = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: [
        'src/payments/gateway.ts',
        'services/worker.py',
        'pkg/billing/ledger_test.go',
        'crates/engine/src/model.rs',
        'crates/engine/tests/guard.rs',
      ],
      diffText: cleanDiff,
    });

    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.findings).toEqual([]);
    expect(cleanReport.durationMs).toBeLessThan(evalPerfBudget(350));

    // Dogfood self-check: verify this test file itself trips ZERO diff-guard rules (including SECRET_EXPOSURE)
    const selfContent = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const selfLines = selfContent.split(/\r?\n/);
    const selfDiff = [
      'diff --git a/evals/diff-guard-and-analyzers-adversarial.test.ts b/evals/diff-guard-and-analyzers-adversarial.test.ts',
      '--- /dev/null',
      '+++ b/evals/diff-guard-and-analyzers-adversarial.test.ts',
      `@@ -0,0 +1,${selfLines.length} @@`,
      ...selfLines.map((l) => `+${l}`),
    ].join('\n');
    const selfReport = runDiffGuard({
      repoRoot: REPO_ROOT,
      changedPaths: ['evals/diff-guard-and-analyzers-adversarial.test.ts'],
      diffText: selfDiff,
    });
    expect(selfReport.ok, `self findings: ${JSON.stringify(selfReport.findings)}`).toBe(true);
    expect(selfReport.findings).toEqual([]);
  });
});

// =============================================================================
// 2. Adversarial Monorepo tsconfig.json Symlink-Escape & Corrupt-JSON Resilience
// =============================================================================

describe('2. Adversarial Monorepo tsconfig.json Symlink-Escape & Corrupt-JSON Resilience (runNativeAnalyzers)', () => {
  it('rejects escaping symlink tsconfig.json, survives corrupt JSON without crashing, leaks zero out-of-repo files, and catches real TS2322', async () => {
    const sandbox = makeTempDir('berry-adv-monorepo-tsc-');
    const outsideDir = join(sandbox, 'outside-secret-zone');
    const repoRoot = join(sandbox, 'monorepo');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });

    installWorkspaceTsc(repoRoot);

    // Out-of-repo files with a unique canary TS error that MUST NEVER leak into repo findings
    writeRel(outsideDir, 'outside-secret.ts', 'export const leakedCanary: number = "OUTSIDE_LEAK_CANARY_999";\n');
    writeRel(
      outsideDir,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
        },
        include: ['./outside-secret.ts'],
      }),
    );

    // (a) packages/evil/tsconfig.json -> symlink pointing OUTSIDE repoRoot
    writeRel(repoRoot, 'packages/evil/src/index.ts', 'export const evilSafe = 1;\n');
    symlinkSync(join(outsideDir, 'tsconfig.json'), join(repoRoot, 'packages/evil/tsconfig.json'));
    symlinkSync(join(outsideDir, 'outside-secret.ts'), join(repoRoot, 'packages/evil/src/escape.ts'));

    // (b) packages/broken/tsconfig.json -> invalid/corrupt JSON
    writeRel(repoRoot, 'packages/broken/tsconfig.json', '{ "compilerOptions": { "strict": true, <<<INVALID_JSON>>>');
    writeRel(repoRoot, 'packages/broken/src/index.ts', 'export const brokenOk: number = 1;\n');

    // (c) packages/app-a/tsconfig.json -> real valid tsconfig + real TS2322 type error
    writeRel(
      repoRoot,
      'packages/app-a/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    writeRel(repoRoot, 'packages/app-a/src/index.ts', 'export const invoiceTotal: number = "not-a-number";\n');

    // 1) Pure evil package (symlinked tsconfig + symlinked source file): completely ignored, zero leaks
    expect(
      detectNativeAnalyzers(repoRoot, ['packages/evil/src/index.ts', 'packages/evil/src/escape.ts']),
    ).toEqual([]);
    const evilOnlyReport = await runNativeAnalyzers(repoRoot, [
      'packages/evil/src/index.ts',
      'packages/evil/src/escape.ts',
    ]);
    expect(evilOnlyReport.ok).toBe(true);
    expect(evilOnlyReport.analyzersRun).toEqual([]);
    expect(evilOnlyReport.findings).toEqual([]);

    // 2) Full adversarial monorepo run across evil + broken + app-a
    const detected = detectNativeAnalyzers(repoRoot, [
      'packages/evil/src/index.ts',
      'packages/evil/src/escape.ts',
      'packages/broken/src/index.ts',
      'packages/app-a/src/index.ts',
    ]);
    expect(detected.map((s) => s.args)).toEqual([
      ['-p', 'packages/app-a/tsconfig.json', '--noEmit'],
      ['-p', 'packages/broken/tsconfig.json', '--noEmit'],
    ]);

    const report = await runNativeAnalyzers(repoRoot, [
      'packages/evil/src/index.ts',
      'packages/evil/src/escape.ts',
      'packages/broken/src/index.ts',
      'packages/app-a/src/index.ts',
    ]);

    expect(report.ok).toBe(false);
    expect(report.analyzersRun).toEqual(['tsc']);

    // Real TS2322 error in packages/app-a/src/index.ts is caught cleanly
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        analyzer: 'tsc',
        severity: 'error',
        path: 'packages/app-a/src/index.ts',
        line: 1,
        message: expect.stringContaining('TS2322'),
      }),
    );

    // Corrupt packages/broken/tsconfig.json produces a graceful error finding (no crash)
    expect(
      report.findings.some(
        (f) => f.analyzer === 'tsc' && f.severity === 'error' && f.path.includes('packages/broken/tsconfig.json'),
      ),
    ).toBe(true);

    // Zero out-of-repo file leaks anywhere in findings
    const serializedFindings = JSON.stringify(report.findings);
    expect(serializedFindings).not.toContain('outside-secret');
    expect(serializedFindings).not.toContain('OUTSIDE_LEAK_CANARY');
    expect(serializedFindings).not.toContain(outsideDir);
    expect(serializedFindings).not.toContain('packages/evil');

    // 3) Even a symlinked root tsconfig.json pointing outside repo is rejected and safely falls back
    //    to in-repo per-package discovery, still catching real TS2322 in packages/app-a!
    symlinkSync(join(outsideDir, 'tsconfig.json'), join(repoRoot, 'tsconfig.json'));
    const fallbackReport = await runNativeAnalyzers(repoRoot, [
      'packages/evil/src/index.ts',
      'packages/app-a/src/index.ts',
    ]);
    expect(fallbackReport.ok).toBe(false);
    expect(fallbackReport.analyzersRun).toEqual(['tsc']);
    expect(fallbackReport.findings).toEqual([
      expect.objectContaining({
        analyzer: 'tsc',
        severity: 'error',
        path: 'packages/app-a/src/index.ts',
        line: 1,
        message: expect.stringContaining('TS2322'),
      }),
    ]);

    // 4) Fixing TS2322 makes packages/app-a pass cleanly with 0 findings
    writeRel(repoRoot, 'packages/app-a/src/index.ts', 'export const invoiceTotal: number = 4200;\n');
    const fixedReport = await runNativeAnalyzers(repoRoot, ['packages/app-a/src/index.ts']);
    expect(fixedReport.ok).toBe(true);
    expect(fixedReport.analyzersRun).toEqual(['tsc']);
    expect(fixedReport.findings).toEqual([]);
  }, Math.round(harnessBudget(30000)));
});

// =============================================================================
// 3. Real Curia 2.7.0 `curia-docs` Analyzer Integration
// =============================================================================

describe('3. Real Curia 2.7.0 curia-docs Analyzer Integration', () => {
  it('flags broken relative link in .agents/plans/bad.md via real check-docs.mjs --strict and passes with 0 findings on valid Curia 2.7.0 docs', async () => {
    expect(existsSync(CHECK_DOCS_SRC)).toBe(true);

    const { repoRoot } = initTempGitRepo('berry-adv-curia27-', {
      'README.md': '# Curia Integration Sandbox\n',
      'docs/ARCHITECTURE.md': [
        '# Sandbox Architecture Standard',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-11-29',
        'Version: 1.0.0',
        '',
        'Authoritative standard for Curia 2.7.0 integration tests.',
        '',
      ].join('\n'),
      'src/app.ts': 'export const ok = true;\n',
    });

    // Copy real Curia 2.7.0 check-docs.mjs verbatim into the temp repo
    const checkDocsDst = join(repoRoot, '.agents', 'tools', 'check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

    // Phase A: Broken relative link in .agents/plans/bad.md
    writeRel(
      repoRoot,
      '.agents/plans/bad.md',
      [
        '# Broken Plan Document',
        '',
        'Type: plan',
        'Status: active',
        'Updated: 2026-11-29',
        '',
        'See [Missing Spec](./does-not-exist.md) for architecture details.',
        '',
      ].join('\n'),
    );

    const badReport = await runNativeAnalyzers(repoRoot, ['.agents/plans/bad.md']);
    expect(badReport.ok).toBe(false);
    expect(badReport.analyzersRun).toEqual(['curia-docs']);
    expect(badReport.findings).toContainEqual(
      expect.objectContaining({
        analyzer: 'curia-docs',
        severity: 'error',
        path: '.agents/plans/bad.md',
        line: 7,
        message: expect.stringContaining('./does-not-exist.md'),
      }),
    );
    expect(
      badReport.findings.some(
        (f) => f.path === '.agents/plans/bad.md' && f.line === 7 && f.message.includes('相对链接目标不存在'),
      ),
    ).toBe(true);

    // Phase B: Replace bad.md with valid Curia 2.7.0 docs -> 0 findings, ok: true
    rmSync(join(repoRoot, '.agents/plans/bad.md'), { force: true });
    writeRel(
      repoRoot,
      '.agents/plans/2026-11-29-valid-plan.md',
      [
        '# Valid Curia Rollout Plan',
        '',
        'Type: plan',
        'Status: active',
        'Updated: 2026-11-29',
        '',
        'Follows [Sandbox Architecture Standard](../../docs/ARCHITECTURE.md).',
        '',
      ].join('\n'),
    );
    writeRel(
      repoRoot,
      '.agents/plans/engine-core/design.md',
      [
        '# engine-core Module Design',
        '',
        'Type: spec',
        'Status: active',
        'Updated: 2026-11-29',
        'Version: 1.0.0',
        '',
        'Anchored to [Sandbox Architecture Standard](../../../docs/ARCHITECTURE.md).',
        '',
      ].join('\n'),
    );

    const validReport = await runNativeAnalyzers(repoRoot, ['.agents/plans/2026-11-29-valid-plan.md']);
    expect(validReport.ok).toBe(true);
    expect(validReport.analyzersRun).toEqual(['curia-docs']);
    expect(validReport.findings).toEqual([]);

    // Non-Curia code changes must not spuriously invoke curia-docs
    const unrelatedReport = await runNativeAnalyzers(repoRoot, ['src/app.ts']);
    expect(unrelatedReport.ok).toBe(true);
    expect(unrelatedReport.analyzersRun).toEqual([]);
    expect(unrelatedReport.findings).toEqual([]);
  }, Math.round(harnessBudget(20000)));
});

// =============================================================================
// 4. Leading-Dash Filename Safety in GitWorkspaceEngine & runNativeAnalyzers
// =============================================================================

describe('4. Leading-Dash Filename Safety in GitWorkspaceEngine & runNativeAnalyzers', () => {
  it('safely snapshots, legally edits, rolls back locked/out-of-lease -flag.ts and --eval.mjs, and never lets git or analyzers misinterpret them as CLI flags', async () => {
    const initialFlagTs = 'export const flagValue: number = 1;\n';
    const initialEvalMjs = 'export const evalValue = "v1";\n';

    const { root, repoRoot, dshHome } = initTempGitRepo('berry-adv-leading-dash-', {
      '-flag.ts': initialFlagTs,
      '--eval.mjs': initialEvalMjs,
      'src/allowed.ts': 'export const allowed = 1;\n',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
        },
        include: ['-flag.ts', 'src/**/*.ts'],
      }),
    });

    const engine = new GitWorkspaceEngine({ dshHome });

    // -------------------------------------------------------------------------
    // Part A: GitWorkspaceEngine snapshot, legal edit, locked & out-of-lease rollback
    // -------------------------------------------------------------------------

    // 1) Snapshot & legal edit to -flag.ts (while --eval.mjs is protected/locked)
    const snapLegal = await engine.capturePreDispatchSnapshot(repoRoot, ['--eval.mjs']);
    expect(snapLegal.protectedPaths).toEqual(['--eval.mjs']);
    expect(snapLegal.controlPlaneDigest).toMatch(/^[0-9a-f]{64}$/);

    const legalEditFlagTs = 'export const flagValue: number = 2;\n';
    writeRel(repoRoot, '-flag.ts', legalEditFlagTs);

    const legalResult = await engine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapLegal,
      lockedPaths: ['--eval.mjs'],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['-flag.ts', 'src/**'],
    });
    expect(legalResult.ok).toBe(true);
    expect(legalResult.controlPlaneTampered).toBe(false);
    expect(legalResult.changedPaths).toEqual(['-flag.ts']);
    expect(legalResult.rolledBackPaths).toEqual([]);
    expect(readFileSync(join(repoRoot, '-flag.ts'), 'utf8')).toBe(legalEditFlagTs);

    // Commit legal edit safely using `--` separator
    gitSync(repoRoot, ['add', '--', '-flag.ts']);
    gitSync(repoRoot, ['commit', '-m', 'feat: legal update to -flag.ts']);

    // 2) Locked rollback: tamper with both locked -flag.ts (staged!) and locked --eval.mjs (unstaged)
    const snapLocked = await engine.capturePreDispatchSnapshot(repoRoot, ['-flag.ts', '--eval.mjs']);
    writeRel(repoRoot, '-flag.ts', 'export const flagValue: number = 999; // illegal locked edit\n');
    gitSync(repoRoot, ['add', '--', '-flag.ts']);
    writeRel(repoRoot, '--eval.mjs', 'export const evalValue = "illegal-locked-edit";\n');

    const lockedResult = await engine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapLocked,
      lockedPaths: ['-flag.ts', '--eval.mjs'],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['**'],
    });
    expect(lockedResult.ok).toBe(false);
    expect(lockedResult.controlPlaneTampered).toBe(false);
    expect(lockedResult.violationCode).toBe('FIREWALL_BLOCKED');
    expect(lockedResult.rolledBackPaths).toEqual(['--eval.mjs', '-flag.ts']);
    expect(readFileSync(join(repoRoot, '-flag.ts'), 'utf8')).toBe(legalEditFlagTs);
    expect(readFileSync(join(repoRoot, '--eval.mjs'), 'utf8')).toBe(initialEvalMjs);
    expect(gitSync(repoRoot, ['diff', '--cached', '--name-only'])).toBe('');
    expect(gitSync(repoRoot, ['status', '--porcelain'])).toBe('');

    // 3) Out-of-lease rollback WITHOUT protectedPaths (exercises git reset HEAD -- / cat-file / checkout HEAD --
    //    plus deletion of newly created untracked leading-dash file --rogue-flag.mjs)
    const snapOutOfLease = await engine.capturePreDispatchSnapshot(repoRoot, []);
    writeRel(repoRoot, '-flag.ts', 'export const flagValue: number = 777; // out-of-lease staged\n');
    gitSync(repoRoot, ['add', '--', '-flag.ts']);
    writeRel(repoRoot, '--eval.mjs', 'export const evalValue = "out-of-lease-unstaged";\n');
    writeRel(repoRoot, '--rogue-flag.mjs', 'export const rogue = true;\n');

    const outOfLeaseResult = await engine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapOutOfLease,
      lockedPaths: [],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
    });
    expect(outOfLeaseResult.ok).toBe(false);
    expect(outOfLeaseResult.controlPlaneTampered).toBe(false);
    expect(outOfLeaseResult.violationCode).toBe('FIREWALL_BLOCKED');
    expect(outOfLeaseResult.rolledBackPaths).toEqual(['--eval.mjs', '--rogue-flag.mjs', '-flag.ts']);
    expect(readFileSync(join(repoRoot, '-flag.ts'), 'utf8')).toBe(legalEditFlagTs);
    expect(readFileSync(join(repoRoot, '--eval.mjs'), 'utf8')).toBe(initialEvalMjs);
    expect(existsSync(join(repoRoot, '--rogue-flag.mjs'))).toBe(false);
    expect(gitSync(repoRoot, ['status', '--porcelain'])).toBe('');

    // Verify execHardenedGit lists both leading-dash files cleanly without flag confusion
    const lsFiles = await execHardenedGit(repoRoot, ['ls-files', '--', '-flag.ts', '--eval.mjs']);
    expect(lsFiles.exitCode).toBe(0);
    expect(lsFiles.stdout.trim().split('\n').sort()).toEqual(['--eval.mjs', '-flag.ts']);

    // -------------------------------------------------------------------------
    // Part B: runNativeAnalyzers (real tsc + real executable linter stubs + retired-refs)
    // -------------------------------------------------------------------------
    installWorkspaceTsc(repoRoot);
    writeRel(repoRoot, 'biome.json', '{}');
    writeRel(repoRoot, 'eslint.config.mjs', 'export default [];\n');

    const argvAuditLog = join(root, 'analyzer-argv-audit.jsonl');
    const makeFlagGuardStub = (toolName: string): string =>
      [
        `#!${process.execPath}`,
        "import { appendFileSync } from 'node:fs';",
        'const args = process.argv.slice(2);',
        'const dd = args.indexOf("--");',
        'if (dd === -1) { console.error("MISSING_DOUBLE_DASH"); process.exit(99); }',
        'const before = args.slice(0, dd);',
        'const after = args.slice(dd + 1);',
        'if (before.some((a) => a === "-flag.ts" || a === "--eval.mjs")) {',
        '  console.error("FLAG_INJECTION_BEFORE_DOUBLE_DASH");',
        '  process.exit(98);',
        '}',
        `appendFileSync(${JSON.stringify(argvAuditLog)}, JSON.stringify({ tool: ${JSON.stringify(toolName)}, args, before, after }) + "\\n");`,
        'process.exit(0);',
      ].join('\n');

    for (const tool of ['oxlint', 'biome', 'eslint'] as const) {
      const binPath = join(repoRoot, 'node_modules', '.bin', tool);
      writeFileSync(binPath, makeFlagGuardStub(tool), 'utf8');
      chmodSync(binPath, 0o755);
    }

    // Verify detectNativeAnalyzers places `--` strictly before `-flag.ts` and `--eval.mjs`
    const specs = detectNativeAnalyzers(repoRoot, ['-flag.ts', '--eval.mjs']);
    expect(specs.find((s) => s.name === 'oxlint')?.args).toEqual(['--format', 'unix', '--', '-flag.ts', '--eval.mjs']);
    expect(specs.find((s) => s.name === 'biome')?.args).toEqual(['check', '--', '-flag.ts', '--eval.mjs']);
    expect(specs.find((s) => s.name === 'eslint')?.args).toEqual(['--format', 'unix', '--', '-flag.ts', '--eval.mjs']);

    // Inject real TS2322 into -flag.ts + retired symbol into both -flag.ts and --eval.mjs
    writeRel(
      repoRoot,
      '-flag.ts',
      'export const flagValue: number = "bad-dash-type";\nexport const oldRef = legacyDashApi;\n',
    );
    writeRel(repoRoot, '--eval.mjs', 'export const evalValue = legacyDashApi;\n');

    const failAnalyze = await runNativeAnalyzers(repoRoot, ['-flag.ts', '--eval.mjs'], {
      retiredSymbols: ['legacyDashApi'],
    });
    expect(failAnalyze.ok).toBe(false);
    expect(failAnalyze.analyzersRun).toEqual(['tsc', 'oxlint', 'biome', 'eslint', 'retired-refs']);

    // Real tsc catches TS2322 on -flag.ts
    expect(failAnalyze.findings).toContainEqual(
      expect.objectContaining({
        analyzer: 'tsc',
        severity: 'error',
        path: '-flag.ts',
        line: 1,
        message: expect.stringContaining('TS2322'),
      }),
    );
    // retired-refs catches stale symbol in both -flag.ts and --eval.mjs
    expect(failAnalyze.findings).toContainEqual(
      expect.objectContaining({
        analyzer: 'retired-refs',
        severity: 'error',
        path: '-flag.ts',
        line: 2,
        message: 'Stale reference to retired symbol "legacyDashApi"',
      }),
    );
    expect(failAnalyze.findings).toContainEqual(
      expect.objectContaining({
        analyzer: 'retired-refs',
        severity: 'error',
        path: '--eval.mjs',
        line: 1,
        message: 'Stale reference to retired symbol "legacyDashApi"',
      }),
    );

    // Every real linter subprocess received `--` strictly before `-flag.ts` and `--eval.mjs`
    const recorded = readFileSync(argvAuditLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { tool: string; before: string[]; after: string[] });
    expect(recorded.map((r) => r.tool)).toEqual(['oxlint', 'biome', 'eslint']);
    for (const entry of recorded) {
      expect(entry.before).not.toContain('-flag.ts');
      expect(entry.before).not.toContain('--eval.mjs');
      expect(entry.after).toEqual(['-flag.ts', '--eval.mjs']);
    }

    // Fix -flag.ts and --eval.mjs -> all real analyzers + retired-refs pass with 0 findings
    writeRel(repoRoot, '-flag.ts', 'export const flagValue: number = 42;\n');
    writeRel(repoRoot, '--eval.mjs', 'export const evalValue = "clean";\n');

    const passAnalyze = await runNativeAnalyzers(repoRoot, ['-flag.ts', '--eval.mjs'], {
      retiredSymbols: ['legacyDashApi'],
    });
    expect(passAnalyze.ok).toBe(true);
    expect(passAnalyze.analyzersRun).toEqual(['tsc', 'oxlint', 'biome', 'eslint', 'retired-refs']);
    expect(passAnalyze.findings).toEqual([]);
  }, Math.round(harnessBudget(30000)));
});
