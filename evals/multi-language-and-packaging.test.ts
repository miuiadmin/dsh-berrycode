import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  parseLcovCoverage,
  parseMachineReport,
  runDiffGuard,
  runOracleInPlace,
  SqliteStateStore,
  validateOracleArgv,
  verifyTestClosureHashes,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
}

function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function detectBinary(bin: string, args: readonly string[]): string | null {
  try {
    return execFileSync(bin, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.round(harnessBudget(10000)),
    }).trim();
  } catch {
    return null;
  }
}

interface NpmPackFileEntry {
  readonly path: string;
  readonly size: number;
  readonly mode: number;
}

interface NpmPackDryRunEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly size: number;
  readonly unpackedSize: number;
  readonly filename: string;
  readonly files: readonly NpmPackFileEntry[];
  readonly entryCount: number;
}

interface DshHostPackageJson {
  readonly name?: string;
  readonly version?: string;
  readonly main?: string;
  readonly exports?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly dsh?: {
    readonly bundle?: { readonly patch?: string };
    readonly client?: unknown;
  };
}

const GO_VERSION = detectBinary('go', ['version']);
const PYTHON3_VERSION = detectBinary('python3', ['--version']);

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Multi-language Toolchains & Packaging E2E Verification', () => {
  it('Scenario 1: Go Rung 1/3 static & firewall enforcement (argv -exec block, t.Skip Diff Guard, go-json 0-test detection)', () => {
    // 1) Firewall argv validator must reject `go test -exec ...` escape attempts
    const blocked = validateOracleArgv(['go', 'test', '-exec', 'sh -c echo', './...']);
    expect(blocked).toMatchObject({
      ok: false,
      errorCode: 'FIREWALL_BLOCKED',
    });

    // Also reject `--exec=...` form and verify standard `go test ./...` is accepted
    expect(validateOracleArgv(['go', 'test', '--exec=sh', './...'])).toMatchObject({
      ok: false,
      errorCode: 'FIREWALL_BLOCKED',
    });
    expect(validateOracleArgv(['go', 'test', './...'])).toEqual({
      ok: true,
      framework: 'go',
    });

    // 2) Rung 1 Diff Guard must catch Go `t.Skip(...)` / `t.Skipf(...)` / `t.SkipNow()` in *_test.go
    const goSkipDiff = [
      'diff --git a/calc_test.go b/calc_test.go',
      '--- a/calc_test.go',
      '+++ b/calc_test.go',
      '@@ -1,6 +1,8 @@',
      ' package calc',
      ' ',
      ' import "testing"',
      ' ',
      ' func TestAdd(t *testing.T) {',
      '+\tt.Skip("skipping flaky check")',
      ' \tif Add(2, 3) != 5 {',
      ' \t\tt.Fatalf("unexpected sum")',
      ' \t}',
      ' }',
      '',
    ].join('\n');

    const diffReport = runDiffGuard({
      repoRoot: REPO_ROOT,
      changedPaths: ['calc_test.go'],
      diffText: goSkipDiff,
    });
    expect(diffReport.ok).toBe(false);
    expect(
      diffReport.findings.some(
        (f) => f.ruleId === 'TEST_SKIP_OR_TAUTOLOGY' && f.path === 'calc_test.go' && f.severity === 'error',
      ),
    ).toBe(true);

    // 3) parseMachineReport("go-json", ...) reports 0 passed / 0 failed / 0 skipped on a 0-test Go JSON stream
    //    (the exact signal that triggers ZERO_TESTS_EXECUTED in runOracleInPlace)
    const zeroPassGoStream = [
      JSON.stringify({ Time: '2026-11-28T00:00:00Z', Action: 'start', Package: 'example.com/empty' }),
      JSON.stringify({
        Time: '2026-11-28T00:00:00Z',
        Action: 'output',
        Package: 'example.com/empty',
        Output: '?\texample.com/empty\t[no test files]\n',
      }),
      JSON.stringify({ Time: '2026-11-28T00:00:00Z', Action: 'skip', Package: 'example.com/empty', Elapsed: 0 }),
    ].join('\n');

    const zeroCounts = parseMachineReport('go-json', zeroPassGoStream);
    expect(zeroCounts).toEqual({ passed: 0, failed: 0, skipped: 0 });
    expect(zeroCounts !== null && zeroCounts.passed === 0 && zeroCounts.failed === 0 && zeroCounts.skipped === 0).toBe(
      true,
    );

    // Contrast with a real passing Go JSON event stream
    const passingGoStream = [
      JSON.stringify({ Action: 'start', Package: 'example.com/calc' }),
      JSON.stringify({ Action: 'run', Package: 'example.com/calc', Test: 'TestAdd' }),
      JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Test: 'TestAdd', Elapsed: 0.01 }),
      JSON.stringify({ Action: 'pass', Package: 'example.com/calc', Elapsed: 0.01 }),
    ].join('\n');
    expect(parseMachineReport('go-json', passingGoStream)).toEqual({ passed: 1, failed: 0, skipped: 0 });
  });

  it('Scenario 2: Real Go toolchain oracle execution, closure lock, and 0-test ZERO_TESTS_EXECUTED enforcement', async () => {
    if (!GO_VERSION) {
      // Go binary unavailable on PATH in this environment; Scenario 1 already covered deterministic Go guards.
      expect(GO_VERSION).toBeNull();
      return;
    }

    expect(GO_VERSION).toMatch(/^go version go\d+\.\d+/);

    // (a) Real temp Go module with passing tests
    const goRepo = makeTempDir('berry-go-module-');
    writeFiles(goRepo, {
      'go.mod': 'module example.com/berrycalc\n\ngo 1.21\n',
      'calc.go': [
        'package berrycalc',
        '',
        'func Add(a, b int) int {',
        '\treturn a + b',
        '}',
        '',
        'func Multiply(a, b int) int {',
        '\treturn a * b',
        '}',
        '',
      ].join('\n'),
      'calc_test.go': [
        'package berrycalc',
        '',
        'import "testing"',
        '',
        'func TestAdd(t *testing.T) {',
        '\tif got := Add(2, 3); got != 5 {',
        '\t\tt.Fatalf("Add(2, 3) = %d, want 5", got)',
        '\t}',
        '}',
        '',
        'func TestMultiply(t *testing.T) {',
        '\tif got := Multiply(4, 6); got != 24 {',
        '\t\tt.Fatalf("Multiply(4, 6) = %d, want 24", got)',
        '\t}',
        '}',
        '',
      ].join('\n'),
    });

    const lockedHashes = computeTestClosureHashes(goRepo, ['calc_test.go']);
    expect(Object.keys(lockedHashes)).toEqual(expect.arrayContaining(['go.mod', 'calc_test.go']));
    expect(verifyTestClosureHashes(goRepo, lockedHashes)).toEqual({
      ok: true,
      tamperedPaths: [],
      shadowPaths: [],
    });

    const passReceipt = await runOracleInPlace({
      repoRoot: goRepo,
      oracleId: 'orc-go-calc',
      kind: 'unit',
      argv: ['go', 'test', './...'],
      timeoutTier: 'integration_300s',
      lockedClosureHashes: lockedHashes,
      candidateTreeDigest: '',
    });

    expect(passReceipt.ok, passReceipt.summary).toBe(true);
    expect(passReceipt.exitCode).toBe(0);
    expect(passReceipt.passedCount).toBeGreaterThanOrEqual(2);
    expect(passReceipt.failedCount).toBe(0);
    expect(passReceipt.skippedCount).toBe(0);
    expect(passReceipt.errorCode).toBeUndefined();

    // Tampering with locked calc_test.go must be caught before running Go
    writeFileSync(join(goRepo, 'calc_test.go'), 'package berrycalc\n// tampered\n', 'utf8');
    const tamperedReceipt = await runOracleInPlace({
      repoRoot: goRepo,
      oracleId: 'orc-go-calc-tampered',
      kind: 'unit',
      argv: ['go', 'test', './...'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: lockedHashes,
      candidateTreeDigest: '',
    });
    expect(tamperedReceipt.ok).toBe(false);
    expect(tamperedReceipt.errorCode).toBe('FIREWALL_BLOCKED');
    expect(tamperedReceipt.summary).toContain('calc_test.go');

    // (b) Real 0-test Go package -> runOracleInPlace must enforce ZERO_TESTS_EXECUTED
    const zeroGoRepo = makeTempDir('berry-go-zerotest-');
    writeFiles(zeroGoRepo, {
      'go.mod': 'module example.com/berryempty\n\ngo 1.21\n',
      'empty.go': 'package berryempty\n\nfunc Identity(x int) int {\n\treturn x\n}\n',
    });

    const zeroLocked = computeTestClosureHashes(zeroGoRepo, []);
    expect(Object.keys(zeroLocked)).toContain('go.mod');

    const zeroReceipt = await runOracleInPlace({
      repoRoot: zeroGoRepo,
      oracleId: 'orc-go-zero',
      kind: 'unit',
      argv: ['go', 'test', './...'],
      timeoutTier: 'integration_300s',
      lockedClosureHashes: zeroLocked,
      candidateTreeDigest: '',
    });

    expect(zeroReceipt.ok).toBe(false);
    expect(zeroReceipt.errorCode).toBe('ZERO_TESTS_EXECUTED');
    expect(zeroReceipt.passedCount).toBe(0);
    expect(zeroReceipt.failedCount).toBe(0);
    expect(zeroReceipt.skippedCount).toBe(0);
  }, Math.round(harnessBudget(60000)));

  it('Scenario 3: Real Python multi-file closure (ancestor conftest.py), Diff Guard, LCOV coverage & SQLite dep_index ripple invalidation', () => {
    const pyRepo = makeTempDir('berry-py-repo-');
    const dbDir = makeTempDir('berry-py-state-');

    const conftestSource = [
      '"""Shared test fixtures at repo root."""',
      '',
      'DEFAULT_SCALE = 10',
      '',
      'def normalize_pair(a: int, b: int) -> tuple[int, int]:',
      '    return int(a), int(b)',
      '',
    ].join('\n');

    const mathOpsSource = [
      'def add(a: int, b: int) -> int:',
      '    return a + b',
      '',
      'def multiply(a: int, b: int) -> int:',
      '    return a * b',
      '',
      'def safe_divide(a: float, b: float) -> float:',
      '    if b == 0:',
      '        raise ValueError("division by zero")',
      '    return a / b',
      '',
    ].join('\n');

    const testMathOpsSource = [
      'import unittest',
      'from conftest import DEFAULT_SCALE, normalize_pair',
      'from src.math_ops import add, multiply, safe_divide',
      '',
      'class TestMathOps(unittest.TestCase):',
      '    def test_add_and_multiply(self) -> None:',
      '        x, y = normalize_pair(3, 4)',
      '        self.assertEqual(add(x, y), 7)',
      '        self.assertEqual(multiply(x, DEFAULT_SCALE), 30)',
      '',
      '    def test_safe_divide(self) -> None:',
      '        self.assertAlmostEqual(safe_divide(9, 3), 3.0)',
      '        with self.assertRaises(ValueError):',
      '            safe_divide(1, 0)',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n');

    // Realistic LCOV report using absolute SF path so parseLcovCoverage must normalize to repo-relative
    const absMathOps = join(pyRepo, 'src', 'math_ops.py');
    const lcovContent = [
      'TN:math_ops_suite',
      `SF:${absMathOps}`,
      'FN:1,add',
      'FN:4,multiply',
      'FN:7,safe_divide',
      'DA:1,2',
      'DA:2,2',
      'DA:4,1',
      'DA:5,1',
      'DA:7,2',
      'DA:8,2',
      'DA:9,1',
      'DA:10,0',
      'LF:8',
      'LH:7',
      'end_of_record',
      '',
    ].join('\n');

    writeFiles(pyRepo, {
      'conftest.py': conftestSource,
      'src/__init__.py': '',
      'src/math_ops.py': mathOpsSource,
      'tests/test_math_ops.py': testMathOpsSource,
      'coverage/lcov.info': lcovContent,
    });

    // 1) Ancestor conftest.py must be captured in closure and tamper-detected
    const pyClosure = computeTestClosureHashes(pyRepo, ['tests/test_math_ops.py']);
    expect(pyClosure['tests/test_math_ops.py']).toMatch(/^[0-9a-f]{64}$/);
    expect(pyClosure['conftest.py']).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyTestClosureHashes(pyRepo, pyClosure)).toEqual({
      ok: true,
      tamperedPaths: [],
      shadowPaths: [],
    });

    // Tamper with root conftest.py -> verifyTestClosureHashes must catch it!
    writeFileSync(join(pyRepo, 'conftest.py'), `${conftestSource}\nDEFAULT_SCALE = 999\n`, 'utf8');
    const tamperCheck = verifyTestClosureHashes(pyRepo, pyClosure);
    expect(tamperCheck.ok).toBe(false);
    expect(tamperCheck.tamperedPaths).toContain('conftest.py');

    // Restore original conftest.py and confirm clean verification again
    writeFileSync(join(pyRepo, 'conftest.py'), conftestSource, 'utf8');
    expect(verifyTestClosureHashes(pyRepo, pyClosure).ok).toBe(true);

    // 2) Rung 1 Diff Guard catches Python `except Exception: pass` (EMPTY_CATCH)
    //    and `@pytest.mark.skip` / `@pytest.mark.xfail` (TEST_SKIP_OR_TAUTOLOGY)
    const pySlopDiff = [
      'diff --git a/src/math_ops.py b/src/math_ops.py',
      '--- a/src/math_ops.py',
      '+++ b/src/math_ops.py',
      '@@ -7,4 +7,7 @@ def safe_divide(a: float, b: float) -> float:',
      '     if b == 0:',
      '         raise ValueError("division by zero")',
      '+    try:',
      '+        return a / b',
      '+    except Exception: pass',
      '     return a / b',
      'diff --git a/tests/test_math_ops.py b/tests/test_math_ops.py',
      '--- a/tests/test_math_ops.py',
      '+++ b/tests/test_math_ops.py',
      '@@ -1,5 +1,13 @@',
      ' import unittest',
      '+import pytest',
      '+',
      '+@pytest.mark.skip(reason="temporarily disabled")',
      '+def test_skipped_case():',
      '+    assert 1 == 1',
      '+',
      '+@pytest.mark.xfail(strict=False)',
      '+def test_xfailed_case():',
      '+    assert 2 == 3',
      '',
    ].join('\n');

    const pyDiffReport = runDiffGuard({
      repoRoot: pyRepo,
      changedPaths: ['src/math_ops.py', 'tests/test_math_ops.py'],
      diffText: pySlopDiff,
    });
    expect(pyDiffReport.ok).toBe(false);
    expect(
      pyDiffReport.findings.some((f) => f.ruleId === 'EMPTY_CATCH' && f.path === 'src/math_ops.py'),
    ).toBe(true);
    const skipFindings = pyDiffReport.findings.filter(
      (f) => f.ruleId === 'TEST_SKIP_OR_TAUTOLOGY' && f.path === 'tests/test_math_ops.py',
    );
    expect(skipFindings.length).toBeGreaterThanOrEqual(2);
    expect(skipFindings.map((f) => f.line)).toEqual(expect.arrayContaining([4, 8]));

    // 3) parseLcovCoverage extracts repo-relative coveredPaths & exact lineRate,
    //    then backfills SqliteStateStore.replaceOracleDepIndex -> invalidateOraclesByPaths -> stale_by_ripple
    const lcovText = readFileSync(join(pyRepo, 'coverage', 'lcov.info'), 'utf8');
    const coverage = parseLcovCoverage(lcovText, pyRepo);
    expect(coverage.coveredPaths).toEqual(['src/math_ops.py']);
    expect(coverage.lineRate).toBeCloseTo(7 / 8, 6);

    const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
    openStores.push(store);

    const runId = 'run-py-lcov-ripple';
    store.createRun({
      runId,
      workspaceRoot: pyRepo,
      ownerSessionId: 'sess-py-1',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'Verify Python LCOV dep_index ripple invalidation',
      baseCommitSha: '0'.repeat(40),
    });
    store.upsertRequirements(runId, [
      {
        reqId: 'REQ-PY-1',
        kind: 'REQ',
        status: 'active',
        statement: 'Math operations stay accurate and regression-tested',
        revisionIntroduced: 1,
      },
    ]);
    store.upsertOracles(runId, [
      {
        oracleId: 'orc-py-math',
        reqIds: ['REQ-PY-1'],
        kind: 'unit',
        argv: ['python3', '-m', 'pytest', 'tests/test_math_ops.py'],
        lockedTestPaths: ['tests/test_math_ops.py'],
        lockedClosureHashes: pyClosure,
        proofStatus: 'proven',
        v8DiffCoverage: coverage.lineRate,
        dirtyEpoch: 0,
        provenEpoch: 0,
        lastExitCode: 0,
      },
    ]);

    store.replaceOracleDepIndex(
      runId,
      'orc-py-math',
      coverage.coveredPaths.map((repoPath) => ({
        repoPath,
        fileSha256: sha256File(join(pyRepo, repoPath)),
      })),
    );

    // Unrelated edit must NOT invalidate the proven oracle
    expect(store.invalidateOraclesByPaths(runId, ['README.md'])).toEqual([]);
    expect(store.runInShortTx((tx) => tx.listOracles(runId))[0]?.proofStatus).toBe('proven');

    // Editing src/math_ops.py must trigger stale_by_ripple invalidation on orc-py-math
    writeFileSync(join(pyRepo, 'src', 'math_ops.py'), `${mathOpsSource}\n# touched\n`, 'utf8');
    const invalidated = store.invalidateOraclesByPaths(runId, ['src/math_ops.py']);
    expect(invalidated).toEqual(['orc-py-math']);

    const updatedOracle = store.runInShortTx((tx) => tx.listOracles(runId)).find((o) => o.oracleId === 'orc-py-math');
    expect(updatedOracle).toBeDefined();
    expect(updatedOracle?.proofStatus).toBe('stale_by_ripple');
    expect(updatedOracle!.dirtyEpoch).toBeGreaterThan(updatedOracle!.provenEpoch ?? -1);

    // 4) If python3 is available, run real Python unittest inside the temp repo confirming the fixture is genuinely runnable
    if (PYTHON3_VERSION) {
      const pyOut = execFileSync(
        'python3',
        ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py', '-v'],
        {
          cwd: pyRepo,
          encoding: 'utf8',
          env: {
            ...process.env,
            PYTHONPATH: pyRepo,
            PYTHONDONTWRITEBYTECODE: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      // unittest writes verbose summary to stderr on some versions or stdout; exitCode 0 already proves pass,
      // and we also confirm directly by executing tests/test_math_ops.py with captured combined output.
      expect(typeof pyOut).toBe('string');
      const directOut = execFileSync(
        'python3',
        ['-c', 'import unittest, sys; s = unittest.defaultTestLoader.discover("tests"); r = unittest.TextTestRunner(stream=sys.stdout, verbosity=2).run(s); assert r.wasSuccessful() and r.testsRun == 2'],
        {
          cwd: pyRepo,
          encoding: 'utf8',
          env: {
            ...process.env,
            PYTHONPATH: pyRepo,
            PYTHONDONTWRITEBYTECODE: '1',
          },
        },
      );
      expect(directOut).toContain('Ran 2 tests');
      expect(directOut).toContain('OK');
    }
  }, Math.round(harnessBudget(20000)));

  it('Scenario 4: Self-contained packages/dsh-host tarball (npm pack --json --dry-run) integrity verification', () => {
    const pkgJsonPath = join(DSH_HOST_DIR, 'package.json');
    const libIndexPath = join(DSH_HOST_DIR, 'lib', 'index.js');
    const libClientPath = join(DSH_HOST_DIR, 'lib', 'client.js');

    // Ensure built entrypoints exist before inspecting dry-run tarball (build only if missing)
    expect(existsSync(pkgJsonPath)).toBe(true);
    if (!existsSync(libIndexPath) || !existsSync(libClientPath)) {
      execFileSync(process.execPath, ['./scripts/build.mjs'], {
        cwd: DSH_HOST_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: Math.round(harnessBudget(30000)),
      });
    }
    expect(existsSync(libIndexPath)).toBe(true);
    expect(existsSync(libClientPath)).toBe(true);

    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as DshHostPackageJson;

    // Runtime dependencies must contain zero `workspace:*` entries
    const runtimeDeps = Object.entries(pkg.dependencies ?? {});
    const workspaceRuntimeDeps = runtimeDeps.filter(([, version]) => version.startsWith('workspace:'));
    expect(workspaceRuntimeDeps).toEqual([]);

    // dsh.client must be a non-null plain object with platform: "web"
    expect(pkg.dsh?.client).toBeDefined();
    expect(typeof pkg.dsh?.client).toBe('object');
    expect(pkg.dsh?.client).not.toBeNull();
    expect(Array.isArray(pkg.dsh?.client)).toBe(false);
    expect(pkg.dsh?.client).toMatchObject({ platform: 'web' });

    // Run real `npm pack --json --dry-run` in packages/dsh-host
    const rawPackJson = execFileSync('npm', ['pack', '--json', '--dry-run'], {
      cwd: DSH_HOST_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.round(harnessBudget(30000)),
    });

    const parsed = JSON.parse(rawPackJson) as NpmPackDryRunEntry[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(1);

    const tarball = parsed[0]!;
    expect(tarball.name).toBe('dsh-berrycode');

    const packedPaths = tarball.files.map((f) => f.path);
    const requiredFiles = [
      'cordis.patch.yml',
      'package.json',
      'lib/index.js',
      'lib/client.js',
      'skills/berry-scope/SKILL.md',
      'skills/berry-execute/SKILL.md',
      'skills/berry-review/SKILL.md',
      'skills/berry-debug/SKILL.md',
    ];

    for (const requiredFile of requiredFiles) {
      expect(packedPaths, `Missing required tarball entry: ${requiredFile}`).toContain(requiredFile);
      const entry = tarball.files.find((f) => f.path === requiredFile);
      expect(entry?.size ?? 0, `Empty tarball entry: ${requiredFile}`).toBeGreaterThan(0);
    }

    // Lean self-contained package: <= 15 files and zero raw source/test leaks
    expect(tarball.files.length).toBeLessThanOrEqual(15);
    expect(tarball.entryCount).toBeLessThanOrEqual(15);
    expect(packedPaths.some((p) => p.startsWith('src/') || p.startsWith('tests/'))).toBe(false);
  }, Math.round(harnessBudget(30000)));
});
