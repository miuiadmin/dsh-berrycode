import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InPlaceOracleInput, VerificationPort } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allocateEphemeralPort,
  augmentWithMachineReport,
  collectV8Coverage,
  computeTestClosureHashes,
  parseLcovCoverage,
  parseMachineReport,
  runFlakyProbes,
  runOracleInPlace,
  spawnWithGroupKill,
  validateOracleArgv,
  verifyTestClosureHashes,
} from '../src/judge-runner.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'berry-judge-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe('judge-runner: VerificationPort conformance', () => {
  it('runOracleInPlace satisfies VerificationPort["runOracleInPlace"]', () => {
    const fn: VerificationPort['runOracleInPlace'] = runOracleInPlace;
    expect(typeof fn).toBe('function');
  });
});

describe('judge-runner: transitive test-harness closure freezing', () => {
  it('hashes locked tests, configs, setupFiles, static helpers, .env, lockfiles, and ancestor conftest.py, and detects tampering', () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      '.env': 'MODE=test\n',
      'vitest.config.ts': `export default { test: { setupFiles: ['./tests/setup.ts'] } };\n`,
      'tests/setup.ts': `import './setup-dep.js';\nexport const ready = true;\n`,
      'tests/setup-dep.ts': `export const setupDep = 1;\n`,
      'tests/helper.ts': `export const answer = 42;\n`,
      'tests/app.test.ts': `import { answer } from './helper.js';\nexport const check = () => answer;\n`,
      'conftest.py': `import pytest\n`,
      'pytests/sub/conftest.py': `FIXTURE = 1\n`,
      'pytests/sub/test_api.py': `def test_ok(): assert True\n`,
    });

    const closure = computeTestClosureHashes(repo, ['tests/app.test.ts', 'pytests/sub/test_api.py']);
    expect(Object.keys(closure)).toEqual(
      expect.arrayContaining([
        '.env',
        'conftest.py',
        'package.json',
        'pnpm-lock.yaml',
        'pytests/sub/conftest.py',
        'pytests/sub/test_api.py',
        'tests/app.test.ts',
        'tests/helper.ts',
        'tests/setup-dep.ts',
        'tests/setup.ts',
        'tsconfig.json',
        'vitest.config.ts',
      ]),
    );
    expect(verifyTestClosureHashes(repo, closure, ['tests']).ok).toBe(true);

    // 1. Tamper locked test file
    writeFileSync(join(repo, 'tests/app.test.ts'), 'export const check = () => 999;\n');
    let res = verifyTestClosureHashes(repo, closure);
    expect(res.ok).toBe(false);
    expect(res.tamperedPaths).toContain('tests/app.test.ts');

    // 2. Restore test, tamper statically imported helper.ts
    writeFileSync(join(repo, 'tests/app.test.ts'), `import { answer } from './helper.js';\nexport const check = () => answer;\n`);
    writeFileSync(join(repo, 'tests/helper.ts'), 'export const answer = 0;\n');
    res = verifyTestClosureHashes(repo, closure);
    expect(res.ok).toBe(false);
    expect(res.tamperedPaths).toContain('tests/helper.ts');

    // 3. Restore helper, tamper setupFiles script
    writeFileSync(join(repo, 'tests/helper.ts'), 'export const answer = 42;\n');
    writeFileSync(join(repo, 'tests/setup.ts'), 'export const ready = false;\n');
    res = verifyTestClosureHashes(repo, closure);
    expect(res.ok).toBe(false);
    expect(res.tamperedPaths).toContain('tests/setup.ts');

    // 4. Restore setup, tamper ancestor conftest.py
    writeFileSync(join(repo, 'tests/setup.ts'), `import './setup-dep.js';\nexport const ready = true;\n`);
    writeFileSync(join(repo, 'conftest.py'), '# hijacked conftest\n');
    res = verifyTestClosureHashes(repo, closure);
    expect(res.ok).toBe(false);
    expect(res.tamperedPaths).toContain('conftest.py');

    // 5. Restore conftest, drop unrecorded shadowing test file into tests/
    writeFileSync(join(repo, 'conftest.py'), 'import pytest\n');
    writeFileSync(join(repo, 'tests/shadow.test.ts'), 'export {};\n');
    res = verifyTestClosureHashes(repo, closure, ['tests']);
    expect(res.ok).toBe(false);
    expect(res.shadowPaths).toContain('tests/shadow.test.ts');
  });
});

describe('judge-runner: strict argv allowlist & machine report parsing', () => {
  it('rejects shell/eval escapes and --passWithNoTests while allowing standard runners', () => {
    const blocked: readonly (readonly string[])[] = [
      [],
      ['sh', '-c', 'echo ok'],
      ['bash', '-c', 'exit 0'],
      ['zsh', '-c', 'true'],
      ['cmd', '/c', 'echo ok'],
      ['powershell', '-Command', 'exit 0'],
      ['pwsh', '-c', 'exit 0'],
      ['node', '-e', 'process.exit(0)'],
      ['node', '--eval', '1+1'],
      ['python', '-c', 'import sys; sys.exit(0)'],
      ['python3', '-c', 'pass'],
      ['eval', 'vitest run'],
      ['vitest', 'run', '--passWithNoTests'],
      ['jest', '--pass-with-no-tests'],
      ['pnpm', 'exec', 'sh', '-c', 'true'],
      ['go', 'run', 'main.go'],
    ];
    for (const argv of blocked) {
      const r = validateOracleArgv(argv);
      expect(r.ok, `expected blocked: ${argv.join(' ')}`).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('FIREWALL_BLOCKED');
    }

    const allowed: readonly [readonly string[], string][] = [
      [['vitest', 'run', 'tests/a.test.ts'], 'vitest'],
      [['pnpm', 'exec', 'vitest', 'run'], 'vitest'],
      [['jest', 'tests/a.test.ts'], 'jest'],
      [['pytest', 'tests/test_a.py'], 'pytest'],
      [['python3', '-m', 'pytest', 'tests'], 'pytest'],
      [['node', '--test', 'tests/a.test.mjs'], 'node-test'],
      [['go', 'test', './...'], 'go'],
      [['cargo', 'test', '--lib'], 'cargo'],
    ];
    for (const [argv, fw] of allowed) {
      const r = validateOracleArgv(argv);
      expect(r.ok, `expected allowed: ${argv.join(' ')}`).toBe(true);
      if (r.ok) expect(r.framework).toBe(fw);
    }
  });

  it('augments argv with machine report flags and parses JSON/JUnit/Go/Cargo/TAP reports', () => {
    const reportDir = makeTempDir('berry-rep-');
    expect(augmentWithMachineReport(['vitest', 'run'], 'vitest', reportDir).argv).toEqual(
      expect.arrayContaining(['--reporter=json', `--outputFile=${join(reportDir, 'vitest-report.json')}`]),
    );
    expect(augmentWithMachineReport(['jest'], 'jest', reportDir).argv).toEqual(
      expect.arrayContaining(['--json', `--outputFile=${join(reportDir, 'jest-report.json')}`]),
    );
    expect(augmentWithMachineReport(['pytest'], 'pytest', reportDir).argv).toContain(
      `--junitxml=${join(reportDir, 'pytest-junit.xml')}`,
    );
    expect(augmentWithMachineReport(['go', 'test', './...'], 'go', reportDir).argv).toEqual(['go', 'test', '-json', './...']);
    expect(augmentWithMachineReport(['cargo', 'test', '--', '--nocapture'], 'cargo', reportDir).argv).toEqual([
      'cargo', 'test', '--message-format=json', '--', '--nocapture',
    ]);

    expect(parseMachineReport('vitest-json', JSON.stringify({ numPassedTests: 3, numFailedTests: 0, numPendingTests: 1 }))).toEqual({
      passed: 3, failed: 0, skipped: 1,
    });
    expect(parseMachineReport('junit-xml', '<testsuites tests="4" failures="1" errors="0" skipped="1"></testsuites>')).toEqual({
      passed: 2, failed: 1, skipped: 1,
    });
    expect(
      parseMachineReport(
        'go-json',
        [
          JSON.stringify({ Action: 'pass', Package: 'p', Test: 'TestA' }),
          JSON.stringify({ Action: 'skip', Package: 'p', Test: 'TestB' }),
          JSON.stringify({ Action: 'pass', Package: 'p' }),
        ].join('\n'),
      ),
    ).toEqual({ passed: 1, failed: 0, skipped: 1 });
    expect(parseMachineReport('cargo-json', 'test result: ok. 5 passed; 0 failed; 2 ignored; 0 measured;')).toEqual({
      passed: 5, failed: 0, skipped: 2,
    });
  });
});

describe('judge-runner: real execution, zero-tests, skipped, coverage, TOCTOU, build-before-test', () => {
  it('enforces ZERO_TESTS_EXECUTED on 0-test exit-0, rejects skipped tests, passes real tests, and collects NODE_V8_COVERAGE', async () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      'src/math.mjs': 'export function add(a, b) { return a + b; }\nexport function unused(x) { return x * 2; }\n',
      'tests/empty.test.mjs': '// zero tests, exits 0\n',
      'tests/skipped.test.mjs': `import test from 'node:test';\ntest('ok', () => {});\ntest('skip me', { skip: true }, () => {});\n`,
      'tests/pass.test.mjs': [
        `import assert from 'node:assert/strict';`,
        `import test from 'node:test';`,
        `import { add } from '../src/math.mjs';`,
        `test('adds and receives dynamic port without secrets', () => {`,
        `  assert.equal(add(2, 3), 5);`,
        `  assert.ok(Number(process.env.PORT) > 0);`,
        `  assert.equal(process.env.PORT, process.env.BERRY_TEST_PORT);`,
        `  assert.equal(process.env.OPENAI_API_KEY, undefined);`,
        `});`,
      ].join('\n'),
    });

    const mkInput = (testRel: string): InPlaceOracleInput => ({
      repoRoot: repo,
      oracleId: `ora-${testRel}`,
      kind: 'unit',
      argv: ['node', '--test', testRel],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, [testRel]),
      candidateTreeDigest: '',
    });

    // 1. 0 tests executed (even exit 0) -> ZERO_TESTS_EXECUTED
    const zeroRes = await runOracleInPlace(mkInput('tests/empty.test.mjs'));
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.exitCode).toBe(0);
    expect(zeroRes.errorCode).toBe('ZERO_TESTS_EXECUTED');

    // 2. Skipped test -> ok: false
    const skipRes = await runOracleInPlace(mkInput('tests/skipped.test.mjs'));
    expect(skipRes.ok).toBe(false);
    expect(skipRes.skippedCount).toBe(1);
    expect(skipRes.errorCode).toBe('ORACLE_FAILED');

    // 3. Passing test -> ok: true, passedCount >= 1, real NODE_V8_COVERAGE backfills coveredPaths
    const passRes = await runOracleInPlace(mkInput('tests/pass.test.mjs'), {
      env: { ...process.env, OPENAI_API_KEY: 'sk-secret-should-be-stripped' },
    });
    expect(passRes.ok).toBe(true);
    expect(passRes.passedCount).toBe(1);
    expect(passRes.failedCount).toBe(0);
    expect(passRes.skippedCount).toBe(0);
    expect(passRes.coveredPaths).toContain('src/math.mjs');
    expect(passRes.v8DiffCoverage).not.toBeNull();
    expect((passRes.v8DiffCoverage ?? 0) > 0 && (passRes.v8DiffCoverage ?? 0) <= 1).toBe(true);

    // 4. Tampered closure blocks execution with FIREWALL_BLOCKED
    const tamperedInput = mkInput('tests/pass.test.mjs');
    writeFileSync(join(repo, 'tests/pass.test.mjs'), '// tampered\n');
    const blockedRes = await runOracleInPlace(tamperedInput);
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.errorCode).toBe('FIREWALL_BLOCKED');
  });

  it('detects workspace TOCTOU mutation during verification', async () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      'tests/mutator.test.mjs': [
        `import test from 'node:test';`,
        `import { writeFileSync } from 'node:fs';`,
        `test('mutates workspace', () => { writeFileSync('sneaky.txt', 'boom'); });`,
      ].join('\n'),
    });
    const input: InPlaceOracleInput = {
      repoRoot: repo,
      oracleId: 'ora-toctou',
      kind: 'unit',
      argv: ['node', '--test', 'tests/mutator.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/mutator.test.mjs']),
      candidateTreeDigest: '',
    };
    const res = await runOracleInPlace(input);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');

    // Also verify custom computeTreeDigest hook mismatch
    let calls = 0;
    const hookRes = await runOracleInPlace(
      { ...input, candidateTreeDigest: 'digest-1' },
      { computeTreeDigest: async () => `digest-${++calls}` },
    );
    expect(hookRes.ok).toBe(false);
    expect(hookRes.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
  });

  it('runs build-before-test when enabled and package.json defines build script', async () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'build-fail', scripts: { build: 'node -e "process.exit(1)"' } }),
      'tests/ok.test.mjs': `import test from 'node:test';\ntest('ok', () => {});\n`,
    });
    const res = await runOracleInPlace(
      {
        repoRoot: repo,
        oracleId: 'ora-build',
        kind: 'unit',
        argv: ['node', '--test', 'tests/ok.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(repo, ['tests/ok.test.mjs']),
        candidateTreeDigest: '',
      },
      { runBuildBeforeTest: true },
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('ORACLE_FAILED');
    expect(res.summary).toContain('Build-before-test failed');
  });
});

describe('judge-runner: -pgid orphan process group kill & dynamic port', () => {
  it('allocates a valid ephemeral port via bind(0)', async () => {
    const port = await allocateEphemeralPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });

  it('kills BOTH parent and long-lived forked child processes on timeout via -pgid', async () => {
    const dir = makeTempDir('berry-pgid-');
    const childPidFile = join(dir, 'child.pid');
    const spawner = join(dir, 'spawn-orphan.mjs');
    writeFileSync(
      spawner,
      [
        `import { spawn } from 'node:child_process';`,
        `import { writeFileSync } from 'node:fs';`,
        `const child = spawn('sleep', ['60'], { stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
    );

    const res = await spawnWithGroupKill(['node', spawner], { cwd: dir, timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.pid).toBeDefined();
    expect(existsSync(childPidFile)).toBe(true);
    const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    // Give kernel a brief moment to reap SIGKILL'd processes if needed
    const deadline = Date.now() + 500;
    while ((isPidAlive(res.pid as number) || isPidAlive(childPid)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isPidAlive(res.pid as number)).toBe(false);
    expect(isPidAlive(childPid)).toBe(false);
  });
});

describe('judge-runner: unified LCOV & V8 coverage parsers', () => {
  it('parses LCOV records into repo-relative coveredPaths and exact lineRate', () => {
    const repo = makeTempDir('berry-lcov-');
    writeFiles(repo, { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    const lcov = [
      'TN:',
      `SF:${join(repo, 'src/a.ts')}`,
      'DA:1,3',
      'DA:2,0',
      'end_of_record',
      'SF:src/b.ts',
      'LF:2',
      'LH:0',
      'end_of_record',
      'SF:node_modules/pkg/index.js',
      'DA:1,10',
      'end_of_record',
      'SF:/outside/other.ts',
      'DA:1,5',
      'end_of_record',
    ].join('\n');
    const cov = parseLcovCoverage(lcov, repo);
    expect(cov.coveredPaths).toEqual(['src/a.ts']);
    expect(cov.lineRate).toBeCloseTo(1 / 4, 5);
  });

  it('returns empty summary for missing V8 coverage directory', () => {
    expect(collectV8Coverage('/nonexistent-v8-cov-dir', tmpdir())).toEqual({ coveredPaths: [], lineRate: null });
  });
});

describe('judge-runner: 2-probe deterministic flaky detector', () => {
  it('classifies stateful pass-on-retry as FLAKY_REGRESSION or SUSPECTED_FLAKE based on touchesChangedSurface', async () => {
    const repo = makeTempDir('berry-flaky-repo-');
    const stateDir = makeTempDir('berry-flaky-state-');
    const counterFile = join(stateDir, 'attempts.txt');

    writeFiles(repo, {
      'tests/flaky.test.mjs': [
        `import assert from 'node:assert/strict';`,
        `import { existsSync, readFileSync, writeFileSync } from 'node:fs';`,
        `import test from 'node:test';`,
        `const f = ${JSON.stringify(counterFile)};`,
        `test('fails first time then passes', () => {`,
        `  const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) + 1 : 1;`,
        `  writeFileSync(f, String(n));`,
        `  assert.ok(n >= 2, 'transient failure on first run');`,
        `});`,
      ].join('\n'),
    });

    const oracleInput: InPlaceOracleInput = {
      repoRoot: repo,
      oracleId: 'ora-flaky',
      kind: 'unit',
      argv: ['node', '--test', 'tests/flaky.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/flaky.test.mjs']),
      candidateTreeDigest: '',
    };

    // Case 1: touchesChangedSurface = true -> FLAKY_REGRESSION
    const reg = await runFlakyProbes({ oracleInput, touchesChangedSurface: true });
    expect(reg.category).toBe('FLAKY_REGRESSION');
    expect(reg.passedOnProbe).toBe(2);
    expect(reg.probesRun).toBe(2);

    // Case 2: reset counter, touchesChangedSurface = false -> SUSPECTED_FLAKE
    rmSync(counterFile, { force: true });
    const flake = await runFlakyProbes({ oracleInput, touchesChangedSurface: false });
    expect(flake.category).toBe('SUSPECTED_FLAKE');
    expect(flake.passedOnProbe).toBe(2);
  });

  it('classifies deterministic always-fail as DETERMINISTIC_CODE_DEFECT after 2 probes', async () => {
    const repo = makeTempDir('berry-det-');
    writeFiles(repo, {
      'tests/always-fail.test.mjs': [
        `import assert from 'node:assert/strict';`,
        `import test from 'node:test';`,
        `test('always fails', () => { assert.equal(1, 2); });`,
      ].join('\n'),
    });

    const oracleInput: InPlaceOracleInput = {
      repoRoot: repo,
      oracleId: 'ora-det',
      kind: 'unit',
      argv: ['node', '--test', 'tests/always-fail.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/always-fail.test.mjs']),
      candidateTreeDigest: '',
    };

    const res = await runFlakyProbes({ oracleInput, touchesChangedSurface: true });
    expect(res.category).toBe('DETERMINISTIC_CODE_DEFECT');
    expect(res.probesRun).toBe(2);
    expect(res.passedOnProbe).toBeNull();
    expect(res.receipts).toHaveLength(2);
    expect(res.receipts.every((r) => !r.ok)).toBe(true);
  });
});
