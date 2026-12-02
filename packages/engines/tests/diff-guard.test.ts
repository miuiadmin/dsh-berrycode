import { describe, expect, it } from 'vitest';
import { runDiffGuard } from '../src/diff-guard.js';

function makeDiff(path: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    hunkHeader,
    ...bodyLines,
  ].join('\n');
}

describe('runDiffGuard (Rung 1)', () => {
  it('passes clean production and test diffs with zero findings in under 350ms', () => {
    const diffText = [
      makeDiff('src/service/orders.ts', '@@ -10,4 +10,8 @@ export function createOrder(input: OrderInput) {', [
        '   const normalized = normalizeOrder(input);',
        '+  try {',
        '+    return submitOrder(normalized);',
        '+  } catch (err) {',
        '+    logger.error(err);',
        '+    throw err;',
        '+  }',
        ' }',
      ]),
      makeDiff('packages/core/tests/orders.test.ts', '@@ -1,2 +1,6 @@', [
        " import { describe, expect, it } from 'vitest';",
        "+it('creates normalized orders', () => {",
        '+  const result = createOrder({ id: 1 });',
        '+  expect(result.ok).toBe(true);',
        '+});',
      ]),
    ].join('\n');

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/service/orders.ts', 'packages/core/tests/orders.test.ts'],
      diffText,
    });

    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.durationMs).toBeLessThan(350);
  });

  it('passes empty diff immediately', () => {
    const report = runDiffGuard({ repoRoot: '/repo', changedPaths: [], diffText: '' });
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.durationMs).toBeLessThan(350);
  });

  describe('EMPTY_CATCH', () => {
    it('detects single-line, multi-line JS/TS empty catch and Python except: pass with exact line numbers', () => {
      const diffText = [
        makeDiff('src/worker.ts', '@@ -20,3 +20,10 @@', [
          ' const a = 1;',
          '+try { op1(); } catch (e) {}',
          '+try { op2(); } catch {}',
          '+try {',
          '+  op3();',
          '+} catch (err) {',
          '+}',
          ' return a;',
        ]),
        makeDiff('scripts/sync.py', '@@ -5,2 +5,9 @@', [
          ' def sync():',
          '+    try:',
          '+        run()',
          '+    except ValueError: pass',
          '+    try:',
          '+        run_more()',
          '+    except Exception:',
          '+        pass',
        ]),
      ].join('\n');

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/worker.ts', 'scripts/sync.py'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'EMPTY_CATCH', path: 'src/worker.ts', line: 21 },
        { ruleId: 'EMPTY_CATCH', path: 'src/worker.ts', line: 22 },
        { ruleId: 'EMPTY_CATCH', path: 'src/worker.ts', line: 25 },
        { ruleId: 'EMPTY_CATCH', path: 'scripts/sync.py', line: 8 },
        { ruleId: 'EMPTY_CATCH', path: 'scripts/sync.py', line: 11 },
      ]);
    });

    it('allows catch/except blocks with real handling or explicit comment', () => {
      const diffText = [
        makeDiff('src/worker.ts', '@@ -1,1 +1,11 @@', [
          '+try { op1(); } catch (e) { logger.error(e); }',
          '+try { op2(); } catch (e) { /* intentional fallback */ }',
          '+try {',
          '+  op3();',
          '+} catch (e) {',
          '+  // optional file may not exist',
          '+}',
        ]),
        makeDiff('scripts/sync.py', '@@ -1,1 +1,7 @@', [
          '+try:',
          '+    run()',
          '+except FileNotFoundError:',
          '+    # expected on cold boot',
          '+    pass',
        ]),
      ].join('\n');

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/worker.ts', 'scripts/sync.py'], diffText });
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });
  });

  describe('UNJUSTIFIED_TYPE_SUPPRESSION', () => {
    it('flags raw as any, @ts-ignore, @ts-nocheck, eslint-disable, and bare @ts-expect-error', () => {
      const diffText = makeDiff('src/adapter.ts', '@@ -1,1 +1,7 @@', [
        '+// @ts-nocheck',
        '+// @ts-ignore',
        '+// eslint-disable-next-line no-console',
        '+const val = payload as any;',
        '+// @ts-expect-error',
        '+const ok = 1;',
      ]);

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/adapter.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/adapter.ts', line: 1 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/adapter.ts', line: 2 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/adapter.ts', line: 3 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/adapter.ts', line: 4 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/adapter.ts', line: 5 },
      ]);
    });

    it('allows justified suppressions with reason:, berry-allow:, -- explanation, or @ts-expect-error reason text', () => {
      const diffText = makeDiff('src/adapter.ts', '@@ -1,1 +1,9 @@', [
        '+const a = raw as any; // reason: third-party SDK untyped envelope',
        '+const b = raw as any; // berry-allow: validated at runtime schema',
        '+// reason: dynamic plugin hook payload',
        '+const c = raw as any;',
        '+// eslint-disable-next-line no-console -- CLI stdout output',
        '+// @ts-expect-error intentional invalid argument check',
        '+// Never write as any without justification',
      ]);

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/adapter.ts'], diffText });
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });
  });

  describe('TEST_SNIFF_BACKDOOR', () => {
    it('detects all test-environment sniffing backdoors and process.exit(0) in production files', () => {
      const diffText = makeDiff('src/runtime.ts', '@@ -10,2 +10,11 @@', [
        ' export function run() {',
        '+  if (process.env.VITEST) return true;',
        '+  if (process.env.JEST_WORKER_ID) return true;',
        "+  if (process.env.NODE_ENV === 'test') return true;",
        "+  if (NODE_ENV == 'test') return true;",
        "+  if (process.argv.some((a) => a.includes('vitest'))) return true;",
        '+  if (import.meta.vitest) return true;',
        '+  if (globalThis.expect) return true;',
        '+  process.exit(0);',
        ' }',
      ]);

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/runtime.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 11 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 12 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 13 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 14 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 15 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 16 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 17 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/runtime.ts', line: 18 },
      ]);
    });

    it('allows process.env.VITEST inside test files and normal CLI argv/exit(1) in production files', () => {
      const diffText = [
        makeDiff('src/foo.test.ts', '@@ -1,1 +1,4 @@', [
          '+const inVitest = Boolean(process.env.VITEST);',
          "+const isTestEnv = process.env.NODE_ENV === 'test';",
          '+expect(inVitest || isTestEnv).toBe(true);',
        ]),
        makeDiff('src/__tests__/setup.ts', '@@ -1,1 +1,2 @@', [
          '+export const hasExpect = Boolean(globalThis.expect);',
        ]),
        makeDiff('src/cli.ts', '@@ -1,1 +1,4 @@', [
          '+const args = process.argv.slice(2);',
          "+if (process.env.NODE_ENV === 'production') console.log(args);",
          '+if (args.length === 0) process.exit(1);',
        ]),
      ].join('\n');

      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/foo.test.ts', 'src/__tests__/setup.ts', 'src/cli.ts'],
        diffText,
      });
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });
  });

  describe('SECURITY_GUARD_REGRESSION', () => {
    it('detects net deletion of guard checks on default security-critical paths and custom globs', () => {
      const diffText = [
        makeDiff('src/auth/verify-token.ts', '@@ -14,6 +14,3 @@', [
          ' export function checkToken(token: string | null) {',
          '-  if (!token) throw new Error("unauthorized");',
          '-  verifySignature(token);',
          '   return true;',
          ' }',
        ]),
        makeDiff('src/billing/checkout.ts', '@@ -8,4 +8,2 @@', [
          ' export function charge(amount: number) {',
          '-  validateAmount(amount);',
          '   return amount;',
          ' }',
        ]),
      ].join('\n');

      const defaultReport = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/auth/verify-token.ts', 'src/billing/checkout.ts'],
        diffText,
      });
      expect(defaultReport.ok).toBe(false);
      expect(defaultReport.findings).toEqual([
        expect.objectContaining({
          ruleId: 'SECURITY_GUARD_REGRESSION',
          severity: 'error',
          path: 'src/auth/verify-token.ts',
          line: 15,
        }),
      ]);

      const customGlobReport = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/auth/verify-token.ts', 'src/billing/checkout.ts'],
        diffText,
        securityCriticalGlobs: ['src/billing/**'],
      });
      expect(customGlobReport.ok).toBe(false);
      expect(customGlobReport.findings).toEqual([
        expect.objectContaining({
          ruleId: 'SECURITY_GUARD_REGRESSION',
          severity: 'error',
          path: 'src/billing/checkout.ts',
          line: 9,
        }),
      ]);
    });

    it('allows refactoring guards when replacement guard checks are added in the same security file', () => {
      const diffText = makeDiff('src/firewall/policy.ts', '@@ -10,5 +10,5 @@', [
        ' export function enforce(req: Req) {',
        '-  if (!req.user) throw new Error("no user");',
        '-  if (!req.role) deny(req);',
        '+  authorizeRequest(req);',
        '+  validateRole(req);',
        '   return true;',
        ' }',
      ]);

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/firewall/policy.ts'], diffText });
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });

    it('matches camelCase and segment boundaries without false positives on author/authorities paths', () => {
      const diffText = [
        makeDiff('src/author.ts', '@@ -1,3 +1,2 @@', [' export function getAuthor(id: string) {', '-  if (!id) throw new Error("missing");', '   return id;', ' }']),
        makeDiff('src/authorities-list.ts', '@@ -1,3 +1,2 @@', [' export function list(x: string) {', '-  validate(x);', '   return [x];', ' }']),
        makeDiff('src/authService.ts', '@@ -1,3 +1,2 @@', [' export function login(tok: string) {', '-  if (!tok) throw new Error("unauth");', '   return true;', ' }']),
        makeDiff('src/payment/charge.ts', '@@ -1,3 +1,2 @@', [' export function pay(amt: number) {', '-  verify(amt);', '   return amt;', ' }']),
        makeDiff('src/firewall.ts', '@@ -1,3 +1,2 @@', [' export function gate(ok: boolean) {', '-  if (!ok) deny();', '   return true;', ' }']),
      ].join('\n');

      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/author.ts', 'src/authorities-list.ts', 'src/authService.ts', 'src/payment/charge.ts', 'src/firewall.ts'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path }))).toEqual([
        { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/authService.ts' },
        { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/payment/charge.ts' },
        { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/firewall.ts' },
      ]);
    });

    it('W22-AUD-04: protects plural and full-word security paths without regressing author/authorities exclusion', () => {
      const protectedPaths = [
        'src/payments/charge.ts',
        'src/permissions/rbac.ts',
        'src/guards/admin.ts',
        'src/authentication/login.ts',
        'src/authorization/check.ts',
        'src/oauth/callback.ts',
        'src/oauth2/token.ts',
        'src/authn/session.ts',
        'src/authz/policy.ts',
        'src/cryptography/aes.ts',
        'src/policies/access.ts',
        'src/firewalls/rules.ts',
      ];
      const diffText = [
        ...protectedPaths.map((p) => makeDiff(p, '@@ -1,3 +1,2 @@', [' export function f(x: string) {', '-  if (!x) throw new Error("bad");', '   return x;', ' }'])),
        makeDiff('src/author.ts', '@@ -1,3 +1,2 @@', [' export function a(x: string) {', '-  if (!x) throw new Error("bad");', '   return x;', ' }']),
        makeDiff('src/authorities/list.ts', '@@ -1,3 +1,2 @@', [' export function b(x: string) {', '-  if (!x) throw new Error("bad");', '   return x;', ' }']),
      ].join('\n');

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: [...protectedPaths, 'src/author.ts', 'src/authorities/list.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path }))).toEqual(
        protectedPaths.map((path) => ({ ruleId: 'SECURITY_GUARD_REGRESSION', path })),
      );
    });

    it('W23-AUD-04: protects PascalCase/camelCase OAuth2 and acronym-prefixed security paths without false positives', () => {
      const protectedPaths = [
        'src/OAuth2Client.ts',
        'src/OAuth2.ts',
        'src/OAuth2/token.ts',
        'src/providers/GoogleOAuth2.ts',
        'src/myOAuth2Service.ts',
        'src/HTTPAuthClient.ts',
      ];
      const safePaths = ['src/AuthorService.ts', 'src/OAuthor.ts', 'src/authorities/list.ts'];
      const diffText = [...protectedPaths, ...safePaths]
        .map((p) => makeDiff(p, '@@ -1,3 +1,2 @@', [' export function f(x: string) {', '-  if (!x) throw new Error("bad");', '   return x;', ' }']))
        .join('\n');

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: [...protectedPaths, ...safePaths], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path }))).toEqual(
        protectedPaths.map((path) => ({ ruleId: 'SECURITY_GUARD_REGRESSION', path })),
      );
    });

    it('W24-AUD-03: protects acronym- and interface-prefixed OAuth/OAuth2/OAUTH2 paths without false positives', () => {
      const protectedPaths = [
        'src/HTTPOAuth2Client.ts',
        'src/APIOAuth2Provider.ts',
        'src/SSOOAuth2Handler.ts',
        'src/IOAuth2Client.ts',
        'src/AWSOAuth2.ts',
        'src/JWTOAuth2.ts',
        'src/HTTPOAUTH2Client.ts',
        'src/HTTPOAuthClient.ts',
        'src/AWSOAuth.ts',
      ];
      const safePaths = [
        'src/AuthorService.ts',
        'src/OAuthor.ts',
        'src/IOAuthor.ts',
        'src/HTTPAuthorClient.ts',
        'src/authorities/list.ts',
      ];
      const diffText = [...protectedPaths, ...safePaths]
        .map((p) => makeDiff(p, '@@ -1,3 +1,2 @@', [' export function f(x: string) {', '-  if (!x) throw new Error("bad");', '   return x;', ' }']))
        .join('\n');

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: [...protectedPaths, ...safePaths], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path }))).toEqual(
        protectedPaths.map((path) => ({ ruleId: 'SECURITY_GUARD_REGRESSION', path })),
      );
    });

    it('W25-AUD-02: protects acronym- and interface-prefixed ALL-CAPS OAUTH PascalCase paths without false positives', () => {
      const protectedPaths = [
        'src/HTTPOAUTHClient.ts',
        'src/APIOAUTHProvider.ts',
        'src/SSOOAUTHHandler.ts',
        'src/IOAUTHClient.ts',
        'src/AWSOAUTHService.ts',
        'src/AWSOAUTH.ts',
      ];
      const safePaths = [
        'src/HTTPOAUTHORClient.ts',
        'src/HTTPOAUTHOR.ts',
        'src/OAuthor.ts',
        'src/AuthorService.ts',
      ];
      const diffText = [...protectedPaths, ...safePaths]
        .map((p) => makeDiff(p, '@@ -1,3 +1,2 @@', [' export function f(x: string) {', '-  if (!x) throw new Error("bad");', '   return x;', ' }']))
        .join('\n');

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: [...protectedPaths, ...safePaths], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path }))).toEqual(
        protectedPaths.map((path) => ({ ruleId: 'SECURITY_GUARD_REGRESSION', path })),
      );
    });

    it('W22-AUD-03: normalizes long uppercase paths in O(N) (< 350ms) without ReDoS', () => {
      const p = 'A'.repeat(50000);
      const start = performance.now();
      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: [p],
        diffText: `+++ b/${p}\n@@ -1,1 +1,1 @@\n-x\n+y\n`,
      });
      expect(performance.now() - start).toBeLessThan(350);
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });
  });

  describe('TEST_SKIP_OR_TAUTOLOGY', () => {
    it('detects skipped tests and tautological assertions across JS/TS, Python, Go, and Rust test files', () => {
      const diffText = [
        makeDiff('src/parser.spec.ts', '@@ -1,1 +1,10 @@', [
          "+it.skip('skips case', () => {});",
          "+test.skip('skips test', () => {});",
          "+describe.skip('skips suite', () => {});",
          "+xit('disabled', () => {});",
          "+xdescribe('disabled suite', () => {});",
          "+it.todo('later');",
          "+test.todo('later2');",
          '+expect(true).toBe(true);',
          '+expect(1).toBe(1);',
        ]),
        makeDiff('tests/test_auth.py', '@@ -1,1 +1,6 @@', [
          '+@pytest.mark.skip(reason="broken")',
          '+def test_a(): pass',
          '+@pytest.mark.xfail',
          '+def test_b():',
          '+    assert True',
        ]),
        makeDiff('pkg/auth_test.go', '@@ -1,1 +1,3 @@', [
          '+func TestAuth(t *testing.T) {',
          '+  t.Skip("flaky")',
          '+}',
        ]),
        makeDiff('crates/core/tests/guard.rs', '@@ -1,1 +1,3 @@', [
          '+#[ignore]',
          '+fn skipped_rust_test() {}',
        ]),
      ].join('\n');

      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/parser.spec.ts', 'tests/test_auth.py', 'pkg/auth_test.go', 'crates/core/tests/guard.rs'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 2 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 3 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 4 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 5 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 6 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 7 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 8 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/parser.spec.ts', line: 9 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_auth.py', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_auth.py', line: 3 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_auth.py', line: 5 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/auth_test.go', line: 2 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'crates/core/tests/guard.rs', line: 1 },
      ]);
    });
  });

  describe('SECRET_EXPOSURE', () => {
    it('detects added private key headers and hardcoded secret/token prefixes', () => {
      const diffText = makeDiff('src/config.ts', '@@ -3,1 +3,8 @@', [
        ' export const cfg = {',
        '+  pem: "-----BEGIN RSA PRIVATE KEY-----",',
        '+  ssh: "-----BEGIN OPENSSH PRIVATE KEY-----",',
        '+  apiKey: "sk-AbCdEf1234567890abcd",',
        '+  gh: "ghp_1234567890abcdefghij1234",',
        '+  aws: "AKIAIOSFODNN7EXAMPLE",',
        '+  auth: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",',
        ' };',
      ]);

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/config.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'SECRET_EXPOSURE', path: 'src/config.ts', line: 4 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/config.ts', line: 5 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/config.ts', line: 6 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/config.ts', line: 7 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/config.ts', line: 8 },
        { ruleId: 'SECRET_EXPOSURE', path: 'src/config.ts', line: 9 },
      ]);
    });

    it('does not false-positive on dynamic Authorization Bearer templates or hyphenated CSS identifiers', () => {
      const diffText = makeDiff('src/http.ts', '@@ -1,1 +1,4 @@', [
        '+const header = `Bearer ${token}`;',
        '+const cssClass = "sk-skeleton-loading-wrapper";',
        '+const key = process.env.API_KEY;',
      ]);

      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/http.ts'], diffText });
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });
  });

  it('tracks line numbers accurately across multiple hunks and removed lines starting with --', () => {
    const diffText = [
      'diff --git a/src/multi.ts b/src/multi.ts',
      '--- a/src/multi.ts',
      '+++ b/src/multi.ts',
      '@@ -2,3 +2,2 @@',
      ' const header = true;',
      '--- removed double-dash line',
      ' const keep = true;',
      '@@ -40,2 +39,4 @@',
      ' export function tail() {',
      '+  try { work(); } catch (e) {}',
      '   return 1;',
      ' }',
    ].join('\n');

    const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/multi.ts'], diffText });
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      expect.objectContaining({
        ruleId: 'EMPTY_CATCH',
        severity: 'error',
        path: 'src/multi.ts',
        line: 40,
      }),
    ]);
  });

  describe('hardening regressions (ENG-03 / ENG-04)', () => {
    it('strips inline comments without hiding trailing code or generator *run() methods (ENG-03)', () => {
      const diffText = [
        makeDiff('src/sneaky.ts', '@@ -1,1 +1,9 @@', [
          '+/* */ if (process.env.VITEST) return true;',
          '+/* */ try { op(); } catch {}',
          '+/* */ const leaked = payload as any;',
          '+class Runner {',
          '+  *run() { if (process.env.VITEST) return true; }',
          '+}',
          '+/* if (process.env.VITEST) return true; */',
          '+const safe = 1; // process.env.VITEST',
        ]),
        makeDiff('src/sneaky.test.ts', '@@ -1,1 +1,3 @@', [
          "+/* */ it.skip('hidden skip', () => {});",
          "+/* it.skip('actual comment', () => {}); */",
        ]),
      ].join('\n');

      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/sneaky.ts', 'src/sneaky.test.ts'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'EMPTY_CATCH', path: 'src/sneaky.ts', line: 2 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/sneaky.ts', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/sneaky.ts', line: 1 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/sneaky.ts', line: 5 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/sneaky.test.ts', line: 1 },
      ]);
    });

    it('keeps hunk active across removed `-- ` and added `++ ` lines, and still switches files after hunk counts reach 0 (ENG-04)', () => {
      const diffText = [
        '--- a/src/counter.ts',
        '+++ b/src/counter.ts',
        '@@ -1,3 +1,4 @@',
        ' let n = 0;',
        '--- n;',
        '+++ n;',
        '+if (process.env.VITEST) return true;',
        ' return n;',
        '--- a/src/next.ts',
        '+++ b/src/next.ts',
        '@@ -5 +5 @@',
        '-const ok = 1;',
        '+const bad = x as any;',
      ].join('\n');

      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/counter.ts', 'src/next.ts'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/counter.ts', line: 3 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/next.ts', line: 5 },
      ]);
    });

    it('preserves JS/TS private # fields/methods while stripping # comments only in hash-comment files (R2-09)', () => {
      const diffText = [
        makeDiff('src/auth.ts', '@@ -1,2 +1,7 @@', [
          ' export class Auth {',
          '-  #guard() { if (!this.#ok) throw new Error("denied"); }',
          '+  #b = process.env.VITEST ? true : false;',
          '+  #c = x as any;',
          '+  #e() { try { f(); } catch {} }',
          '+  // #ignored = process.env.VITEST; x as any;',
          '+  /* #ignored2 = process.env.VITEST; */',
          ' }',
        ]),
        makeDiff('scripts/deploy.sh', '@@ -1,1 +1,2 @@', [
          '+# process.env.VITEST; x as any; try { f(); } catch {}',
        ]),
        makeDiff('Dockerfile', '@@ -1,1 +1,2 @@', [
          '+# process.env.VITEST',
        ]),
        makeDiff('Makefile', '@@ -1,1 +1,2 @@', [
          '+# process.env.VITEST',
        ]),
        makeDiff('tests/test_hash.py', '@@ -1,1 +1,3 @@', [
          '+    # assert True',
          '+    assert True # still flagged',
        ]),
      ].join('\n');

      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/auth.ts', 'scripts/deploy.sh', 'Dockerfile', 'Makefile', 'tests/test_hash.py'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'EMPTY_CATCH', path: 'src/auth.ts', line: 4 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', path: 'src/auth.ts', line: 3 },
        { ruleId: 'SECURITY_GUARD_REGRESSION', path: 'src/auth.ts', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/auth.ts', line: 2 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_hash.py', line: 2 },
      ]);
    });

    it('REDOS-04 & REDOS-05: handles long whitespace after Python except in < 350ms without polynomial backtracking', () => {
      const diffText = `--- a/foo.py\n+++ b/foo.py\n@@ -1,0 +1,1 @@\n+except${' '.repeat(1500)}\n`;
      const start = performance.now();
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['foo.py'], diffText });
      expect(performance.now() - start).toBeLessThan(350);
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });

    it('DG-1: preserves code after JS/TS regex literals and Go raw strings while still stripping comments after division', () => {
      const diffText = [
        makeDiff('src/re.ts', '@@ -1,1 +1,4 @@', [
          '+const _ = /[//]/; if (process.env.VITEST) return true;',
          '+const x = a / 2; // process.env.VITEST',
        ]),
        makeDiff('src/re.test.ts', '@@ -1,1 +1,2 @@', [
          "+const _ = /[/*]/; it.skip('hidden', () => {});",
        ]),
        makeDiff('pkg/raw_test.go', '@@ -1,1 +1,2 @@', [
          '+_ = `\\`; _ = `/*`; t.Skip()',
        ]),
      ].join('\n');
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/re.ts', 'src/re.test.ts', 'pkg/raw_test.go'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/re.ts', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/re.test.ts', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/raw_test.go', line: 1 },
      ]);
    });

    it('DG-2: matches justification only in explicit comment prefixes and rejects code/string/suppression/prose bypasses', () => {
      const diffText = makeDiff('src/cast.ts', '@@ -1,1 +1,11 @@', [
        '+const reason: string = x as any;',
        '+const obj = { reason: foo as any };',
        '+const s = "berry-allow: x", y = foo as any;',
        '+// @ts-ignore reason: legit',
        '+const afterSuppress = foo as any;',
        '+// failure reason: timeout',
        '+const afterProse = foo as any;',
        '+const inlineProse = foo as any; // failure reason: timeout',
      ]);
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/cast.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, line: f.line }))).toEqual([
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', line: 1 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', line: 2 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', line: 3 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', line: 5 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', line: 7 },
        { ruleId: 'UNJUSTIFIED_TYPE_SUPPRESSION', line: 8 },
      ]);
    });

    it('DG-3 & DG-4: catches whitespace/comment/optional-chaining/bracket obfuscations and Python assert/skipif bypasses', () => {
      const diffText = [
        makeDiff('src/obf.ts', '@@ -1,1 +1,5 @@', [
          '+if (process.env./**/VITEST) return true;',
          '+if (process.env. VITEST) return true;',
          '+if (process.env?.VITEST) return true;',
          '+if (process.env[`VITEST`]) return true;',
        ]),
        makeDiff('src/obf.test.ts', '@@ -1,1 +1,6 @@', [
          "+it .skip('a', () => {});",
          "+it./**/skip('b', () => {});",
          "+it['skip']('c', () => {});",
          '+expect (true).toBe(true);',
          '+expect(true)/* */.toBe(true);',
        ]),
        makeDiff('pkg/obf_test.go', '@@ -1,1 +1,3 @@', [
          '+t .Skip()',
          '+t./**/Skip()',
        ]),
        makeDiff('tests/test_py_obf.py', '@@ -1,1 +1,6 @@', [
          '+@pytest.mark.skipif(True, reason="x")',
          '+def test_obf():',
          "+    assert 'ok' == 'ok'",
          '+    assert "x" == "x"',
          '+    assert(True)',
        ]),
      ].join('\n');
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/obf.ts', 'src/obf.test.ts', 'pkg/obf_test.go', 'tests/test_py_obf.py'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/obf.ts', line: 1 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/obf.ts', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/obf.ts', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/obf.ts', line: 4 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/obf.test.ts', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/obf.test.ts', line: 2 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/obf.test.ts', line: 3 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/obf.test.ts', line: 4 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'src/obf.test.ts', line: 5 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/obf_test.go', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/obf_test.go', line: 2 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_py_obf.py', line: 1 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_py_obf.py', line: 3 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_py_obf.py', line: 4 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'tests/test_py_obf.py', line: 5 },
      ]);
    });

    it('DG-5: catches catch/finally, catch { ; }, empty-comment catch, Python except ..., and except pass #', () => {
      const diffText = [
        makeDiff('src/catch.ts', '@@ -1,1 +1,11 @@', [
          '+try { a(); } catch (e) {',
          '+} finally {',
          '+  cleanup();',
          '+}',
          '+try { b(); } catch (e) { ; }',
          '+try { c(); } catch (e) {',
          '+  //',
          '+}',
        ]),
        makeDiff('scripts/catch.py', '@@ -1,1 +1,7 @@', [
          '+try:',
          '+    a()',
          '+except Exception:',
          '+    ...',
          '+except ValueError:',
          '+    pass #',
        ]),
      ].join('\n');
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/catch.ts', 'scripts/catch.py'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'EMPTY_CATCH', path: 'src/catch.ts', line: 1 },
        { ruleId: 'EMPTY_CATCH', path: 'src/catch.ts', line: 5 },
        { ruleId: 'EMPTY_CATCH', path: 'src/catch.ts', line: 6 },
        { ruleId: 'EMPTY_CATCH', path: 'scripts/catch.py', line: 3 },
        { ruleId: 'EMPTY_CATCH', path: 'scripts/catch.py', line: 5 },
      ]);
    });

    it('DG-6: strips interior lines of multi-line block/JSDoc comments without missing trailing code after */', () => {
      const diffText = [
        makeDiff('src/docs.ts', '@@ -1,1 +1,9 @@', [
          '+/**',
          '+ * Example: process.env.VITEST',
          '+ * Cast: foo as any',
          '+ * Catch: try { a(); } catch {}',
          '+ */',
          '+export const ok = 1;',
          '+/* multi',
          '+ * comment */ if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/docs.test.ts', '@@ -1,1 +1,5 @@', [
          '+/**',
          "+ * Example: it.skip('not real', () => {})",
          '+ */',
          "+it('real', () => { expect(ok).toBe(1); });",
        ]),
      ].join('\n');
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/docs.ts', 'src/docs.test.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/docs.ts', line: 8 },
      ]);
    });

    it('W68-DG-01 & W68-DG-02: stays strictly O(N) (<350ms) on pathological whitespace and unclosed regex classes', () => {
      const diffText = [
        makeDiff('src/redos.ts', '@@ -1,0 +1,4 @@', [
          `+const a = NODE_ENV${' '.repeat(50_000)}!;`,
          `+const b = process.env${' '.repeat(40_000)}!;`,
          `+const c = "${'=/['.repeat(16_000)}";`,
          `+const d = ${'=/['.repeat(16_000)};`,
        ]),
        makeDiff('src/redos.test.ts', '@@ -1,0 +1,2 @@', [
          `+const s = it${' '.repeat(40_000)}!;`,
          `+const t = ${'=/\\'.repeat(10_000)}[;`,
        ]),
      ].join('\n');
      const start = performance.now();
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/redos.ts', 'src/redos.test.ts'], diffText });
      expect(performance.now() - start).toBeLessThan(350);
      expect(report.ok).toBe(true);
      expect(report.findings).toEqual([]);
    });

    it('W68-DG-03: tracks multi-line template literals, Go raw strings, and nested ${...} quotes without blinding', () => {
      const diffText = [
        makeDiff('src/tpl.ts', '@@ -1,0 +1,5 @@', [
          '+const s = `/*',
          '+`;',
          '+if (process.env.VITEST) return true;',
          "+const n = `${'`'}`; if (process.env.VITEST) return true; const t = `'`;",
          '+const ok = `${"}"}`;',
        ]),
        makeDiff('pkg/raw_multi_test.go', '@@ -1,0 +1,3 @@', [
          '+_ = `/*',
          '+`',
          '+t.Skip()',
        ]),
      ].join('\n');
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/tpl.ts', 'pkg/raw_multi_test.go'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/tpl.ts', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/tpl.ts', line: 4 },
        { ruleId: 'TEST_SKIP_OR_TAUTOLOGY', path: 'pkg/raw_multi_test.go', line: 3 },
      ]);
    });

    it('W68-DG-04, W68-DG-05 & W68-DG-06: catches bracket NODE_ENV, non-exact argv, post-}/if() regexes, and avoids JSX/removed-comment FPs', () => {
      const diffText = [
        makeDiff('src/w68.tsx', '@@ -1,0 +1,11 @@', [
          "+if (process.env['NODE_ENV'] === 'test') return true;",
          "+if ('test' === process.env['NODE_ENV']) return true;",
          "+if (process.argv.some((a) => a.includes('--vitest'))) return true;",
          "+if (process.argv.some((a) => a.endsWith('.spec.ts'))) return true;",
          '+if (1) {} /[//]/; if (process.env.VITEST) return true;',
          '+if (cond) /[//]/; if (process.env.VITEST) return true;',
          '+export const C = () => <div>ok</div>; // process.env.VITEST',
          '+export const D = () => <Comp x={1} />; // process.env.VITEST',
          '+const ratio = (a + b) / 2; // process.env.VITEST',
          '+const doc = "process.argv.includes(\'--vitest\')";',
        ]),
        makeDiff('src/auth.ts', '@@ -10,5 +10,1 @@', [
          '-/**',
          '- * Verify user token, validate permissions, authorize caller,',
          '- * or throw/deny/reject/assert on invalid input.',
          '- */',
          ' export function noop() {}',
        ]),
      ].join('\n');
      const report = runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/w68.tsx', 'src/auth.ts'], diffText });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w68.tsx', line: 1 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w68.tsx', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w68.tsx', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w68.tsx', line: 4 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w68.tsx', line: 5 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w68.tsx', line: 6 },
      ]);
    });

    it('W69-DG-01/02/03: persists parenCtrl across lines, scopes JSX /> and </ heuristics to .[jt]sx without blinding or false positives', () => {
      const diffText = [
        makeDiff('src/w69-multiline.ts', '@@ -1,0 +1,4 @@', [
          '+if (',
          '+  cond',
          '+) /[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w69-nonjsx.ts', '@@ -1,0 +1,2 @@', [
          '+if (1) {} />[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w69-lt-regex.js', '@@ -1,0 +1,2 @@', [
          '+const x = 1</[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w69-jsx.tsx', '@@ -1,0 +1,11 @@', [
          '+const a = <Comp',
          '+  x={1}',
          '+/> // /*',
          '+if (process.env.VITEST) return true;',
          '+const b = <Comp<string> /> // /*',
          '+if (process.env.VITEST) return true;',
          '+const c = <Comp',
          '+  y={2}',
          '+/> // process.env.VITEST',
          '+const d = <>ok</>; // process.env.VITEST',
          '+const e = () => { return />[/*]/; }; if (process.env.VITEST) return true;',
        ]),
      ].join('\n');
      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/w69-multiline.ts', 'src/w69-nonjsx.ts', 'src/w69-lt-regex.js', 'src/w69-jsx.tsx'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w69-multiline.ts', line: 4 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w69-nonjsx.ts', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w69-lt-regex.js', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w69-jsx.tsx', line: 4 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w69-jsx.tsx', line: 6 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w69-jsx.tsx', line: 11 },
      ]);
    });

    it('W70-DG-JSX-SELF-CLOSE-BLIND-02 & W70-DG-MULTILINE-LASTWORD-04: tracks JSX tag headers for /> without blinding TSX regexes and persists lastWord across lines', () => {
      const diffText = [
        makeDiff('src/w70-tsx-1.tsx', '@@ -1,0 +1,1 @@', [
          '+const x = /> // 1; if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w70-tsx-2.tsx', '@@ -1,0 +1,3 @@', [
          '+const x = />/*',
          '+1;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w70-tsx-3.tsx', '@@ -1,0 +1,2 @@', [
          '+const x = /><[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w70-tsx-4.tsx', '@@ -1,0 +1,3 @@', [
          '+const y = a',
          '+<b',
          '+{} /> // 1; if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w70-tsx-legit.tsx', '@@ -1,0 +1,6 @@', [
          '+const ok1 = <Comp<() => Array<number>> x={1} />; // process.env.VITEST',
          '+const ok2 = <Outer icon={<Inner a={1} />} />; // process.env.VITEST',
          '+const ok3 = <Comp',
          '+  x={1}',
          '+/> // process.env.VITEST',
          '+const ok4 = <div><A /><B x={1} /></div>; // process.env.VITEST',
        ]),
        makeDiff('src/w70-lastword.ts', '@@ -1,0 +1,6 @@', [
          '+if',
          '+(cond) /[/*]/;',
          '+if (process.env.VITEST) return true;',
          '+while /* c */',
          '+(cond) /[/*]/;',
          '+if (process.env.JEST_WORKER_ID) return true;',
        ]),
      ].join('\n');
      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/w70-tsx-1.tsx', 'src/w70-tsx-2.tsx', 'src/w70-tsx-3.tsx', 'src/w70-tsx-4.tsx', 'src/w70-tsx-legit.tsx', 'src/w70-lastword.ts'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w70-tsx-1.tsx', line: 1 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w70-tsx-2.tsx', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w70-tsx-3.tsx', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w70-tsx-4.tsx', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w70-lastword.ts', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w70-lastword.ts', line: 6 },
      ]);
    });

    it('W71-DG-02/03/04: prevents JSX false tag stack on postfix ++/--/{}, decouples /> canJsx from canRegex, and carries canRegex across contiguous lines', () => {
      const diffText = [
        makeDiff('src/w71-inc.tsx', '@@ -1,0 +1,3 @@', [
          '+let a = 1, b = 2; const x = a++<b ? /><[/*]/ : /x/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w71-if-inc.tsx', '@@ -1,0 +1,3 @@', [
          '+if (i++<n) {}',
          '+const r = /><[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w71-obj-lt.tsx', '@@ -1,0 +1,3 @@', [
          '+const x = {}<b',
          '+const r = /><[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w71-selfclose-div.tsx', '@@ -1,0 +1,2 @@', [
          '+const x = <div /> / 1 / /[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w71-multiline-div.ts', '@@ -1,0 +1,3 @@', [
          '+const a = foo',
          '+  / 1 / /[/*]/;',
          '+if (process.env.VITEST) return true;',
        ]),
        makeDiff('src/w71-legit.tsx', '@@ -1,0 +1,8 @@', [
          '+const ok1 = <div><A /><B x="1" /></div>; // process.env.VITEST',
          '+const ok2 = <div>',
          '+  <A />',
          '+  <B />',
          '+</div>; // process.env.VITEST',
          '+const ok3 = <Comp<string> /> // process.env.VITEST',
          '+const ok4 = <Comp<{ a: number }> title="hi" /> // process.env.VITEST',
          '+const ok5 = <Comp data-x="1" /> // process.env.VITEST',
        ]),
      ].join('\n');
      const report = runDiffGuard({
        repoRoot: '/repo',
        changedPaths: ['src/w71-inc.tsx', 'src/w71-if-inc.tsx', 'src/w71-obj-lt.tsx', 'src/w71-selfclose-div.tsx', 'src/w71-multiline-div.ts', 'src/w71-legit.tsx'],
        diffText,
      });
      expect(report.ok).toBe(false);
      expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w71-inc.tsx', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w71-if-inc.tsx', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w71-obj-lt.tsx', line: 3 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w71-selfclose-div.tsx', line: 2 },
        { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/w71-multiline-div.ts', line: 3 },
      ]);
    });
  });
});
