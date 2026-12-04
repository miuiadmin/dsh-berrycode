import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { InPlaceOracleInput, VerificationPort } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
// 机器自适应安全网：本文件的用例会拉起真实 git / node / 子 vitest 进程，墙钟随宿主负载与
// CI 系数放大。裸 15s 默认值不是行为断言，而是基础设施预算，因此统一走 harnessBudget
// （本地 2x、CI 按 BERRY_E2E_PERF_BUDGET 放大），不用裸常量。
import { harnessBudget } from '../../../examples/perf-budget.mjs';
import {
  allocateEphemeralPort,
  augmentWithMachineReport,
  collectV8Coverage,
  computeTestClosureHashes,
  parseLcovCoverage,
  extractFailedTestIds,
  parseMachineReport,
  MAX_FAILED_TEST_IDS,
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

    // 1b. Same zero-test refusal must not depend on a parseable machine
    // report. A runner that exits 0 with no output at all ("nothing ran") is the
    // exact false-green the guard exists to stop; a fake `node` on PATH proves
    // the parsed === null path is enforced independently of exitCode.
    const fakeBin = makeTempDir('berry-fake-node-');
    writeFileSync(join(fakeBin, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(join(fakeBin, 'node'), 0o755);
    const silentRes = await runOracleInPlace(mkInput('tests/empty.test.mjs'), {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
    });
    expect(silentRes.ok).toBe(false);
    expect(silentRes.exitCode).toBe(0);
    expect(silentRes.errorCode).toBe('ZERO_TESTS_EXECUTED');
    expect(silentRes.passedCount).toBe(0);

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

    const res = await spawnWithGroupKill(['node', spawner], { cwd: dir, timeoutMs: 900 });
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

describe('judge-runner: security hardening regressions (ENG-05/06/14/15)', () => {
  it('ENG-05: blocks node eval/preload/positional bypasses, package-manager run scripts, and strips caller report flags', () => {
    const blocked: readonly (readonly string[])[] = [
      ['node', '--eval=process.exit(0)', '--', '--test'],
      ['node', 'evil.js', '--test'],
      ['node', '--', '--test'],
      ['node', '-', '--test'],
      ['node', '--print=1', '--test'],
      ['node', '-r', 'evil.js', '--test'],
      ['node', '--require=./evil.js', '--test'],
      ['node', '--import=./evil.mjs', '--test'],
      ['node', '--loader=./evil.mjs', '--test'],
      ['node', '--experimental-loader=./evil.mjs', '--test'],
      ['node', '--test', '-r', 'evil.js'],
      ['npm', 'run', 'vitest'],
      ['pnpm', 'run', 'jest'],
      ['yarn', 'run', 'vitest'],
      ['bun', 'run', 'vitest'],
      ['pnpm', 'vitest', 'run'],
    ];
    for (const argv of blocked) {
      const r = validateOracleArgv(argv);
      expect(r.ok, `expected blocked: ${argv.join(' ')}`).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('FIREWALL_BLOCKED');
    }
    expect(validateOracleArgv(['node', '--no-warnings', '--test', 'tests/a.test.mjs'])).toEqual({ ok: true, framework: 'node-test' });
    expect(validateOracleArgv(['npm', 'exec', 'jest'])).toEqual({ ok: true, framework: 'jest' });
    expect(validateOracleArgv(['bun', 'exec', 'vitest', 'run'])).toEqual({ ok: true, framework: 'vitest' });
    expect(validateOracleArgv(['npx', 'vitest', 'run'])).toEqual({ ok: true, framework: 'vitest' });

    const reportDir = makeTempDir('berry-rep-strip-');
    const vAug = augmentWithMachineReport(['vitest', 'run', '--outputFile=/tmp/prebaked.json'], 'vitest', reportDir);
    expect(vAug.reportFile).toBe(join(reportDir, 'vitest-report.json'));
    expect(vAug.argv.join(' ')).not.toContain('/tmp/prebaked.json');
    expect(vAug.argv).toContain(`--outputFile=${join(reportDir, 'vitest-report.json')}`);

    const jAug = augmentWithMachineReport(['jest', '--outputFile', '/tmp/prebaked.json'], 'jest', reportDir);
    expect(jAug.reportFile).toBe(join(reportDir, 'jest-report.json'));
    expect(jAug.argv).not.toContain('/tmp/prebaked.json');

    const pAug = augmentWithMachineReport(['pytest', '--junitxml', '/tmp/prebaked.xml', '--junit-xml=/tmp/p2.xml'], 'pytest', reportDir);
    expect(pAug.reportFile).toBe(join(reportDir, 'pytest-junit.xml'));
    expect(pAug.argv.join(' ')).not.toContain('/tmp/prebaked.xml');
    expect(pAug.argv.join(' ')).not.toContain('/tmp/p2.xml');
    expect(pAug.argv).toContain(`--junitxml=${join(reportDir, 'pytest-junit.xml')}`);
  });

  it('ENG-06: defaultComputeTreeDigest uses hardened git, hashes HEAD, and catches HEAD commit & nested untracked/rename TOCTOU', async () => {
    const repo = makeTempDir('berry-git-toctou-');
    const marker = join(makeTempDir('berry-fsmon-'), 'pwned');
    writeFiles(repo, {
      'src/a.txt': 'v1\n',
      'tests/commit-head.test.mjs': [
        `import test from 'node:test';`,
        `import { execFileSync } from 'node:child_process';`,
        `import { writeFileSync } from 'node:fs';`,
        `test('commits to move HEAD leaving tree clean', () => {`,
        `  writeFileSync('src/a.txt', 'v2\\n');`,
        `  execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', 'src/a.txt']);`,
        `  execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'sneaky']);`,
        `});`,
      ].join('\n'),
      'tests/rename.test.mjs': [
        `import test from 'node:test';`,
        `import { execFileSync } from 'node:child_process';`,
        `test('renames tracked file', () => { execFileSync('git', ['mv', 'src/a.txt', 'src/b.txt']); });`,
      ].join('\n'),
    });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');
    git('config', 'core.fsmonitor', `touch ${JSON.stringify(marker)}`);

    const mk = (testRel: string): InPlaceOracleInput => ({
      repoRoot: repo,
      oracleId: `ora-${testRel}`,
      kind: 'unit',
      argv: ['node', '--test', testRel],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, [testRel]),
      candidateTreeDigest: '',
    });

    const headRes = await runOracleInPlace(mk('tests/commit-head.test.mjs'));
    expect(headRes.ok).toBe(false);
    expect(headRes.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
    expect(existsSync(marker)).toBe(false);

    const renameRes = await runOracleInPlace(mk('tests/rename.test.mjs'));
    expect(renameRes.ok).toBe(false);
    expect(renameRes.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
  });

  it('ENG-14: catches symlinked shadow files, traverses vitest/jest config imports, and rejects escaping closure paths', () => {
    const repo = makeTempDir('berry-eng14-');
    const outside = makeTempDir('berry-eng14-out-');
    writeFiles(outside, { 'ext.test.ts': 'export const ext = 1;\n', 'copy.test.ts': 'export const ok = 1;\n' });
    writeFiles(repo, {
      'config/shared.ts': 'export const shared = 1;\n',
      'vitest.config.ts': `import { shared } from './config/shared.js';\nexport default { test: { globals: Boolean(shared) } };\n`,
      'tests/app.test.ts': 'export const ok = 1;\n',
    });

    const closure = computeTestClosureHashes(repo, ['tests/app.test.ts']);
    expect(closure).toHaveProperty('config/shared.ts');
    expect(verifyTestClosureHashes(repo, closure, ['tests']).ok).toBe(true);

    // Tampering static import of vitest.config.ts is detected
    writeFileSync(join(repo, 'config/shared.ts'), 'export const shared = 2;\n');
    expect(verifyTestClosureHashes(repo, closure).tamperedPaths).toContain('config/shared.ts');
    writeFileSync(join(repo, 'config/shared.ts'), 'export const shared = 1;\n');

    // Symlinked shadow file in knownShadowCheckDirs (both outside target and alias to recorded file) is caught
    symlinkSync(join(outside, 'ext.test.ts'), join(repo, 'tests/sym-out.test.ts'));
    symlinkSync(join(repo, 'tests/app.test.ts'), join(repo, 'tests/sym-alias.test.ts'));
    const shadowRes = verifyTestClosureHashes(repo, closure, ['tests']);
    expect(shadowRes.ok).toBe(false);
    expect(shadowRes.shadowPaths).toEqual(expect.arrayContaining(['tests/sym-out.test.ts', 'tests/sym-alias.test.ts']));
    rmSync(join(repo, 'tests/sym-out.test.ts'));
    rmSync(join(repo, 'tests/sym-alias.test.ts'));

    // Replacing a locked file with a symlink to an identical file outside repoRoot is caught as tampered
    rmSync(join(repo, 'tests/app.test.ts'));
    symlinkSync(join(outside, 'copy.test.ts'), join(repo, 'tests/app.test.ts'));
    const escRes = verifyTestClosureHashes(repo, closure);
    expect(escRes.ok).toBe(false);
    expect(escRes.tamperedPaths).toContain('tests/app.test.ts');
  });

  it('ENG-15: parses trailing TAP summary after final plan and preserves tests named with file extensions', async () => {
    const spoofedTap = [
      'TAP version 13',
      '1..5',
      '# tests 5',
      '# pass 5',
      '# fail 0',
      '# skipped 0',
      '# Subtest: real failing test',
      'not ok 1 - real failing test',
      '1..1',
      '# tests 1',
      '# pass 0',
      '# fail 1',
      '# skipped 0',
    ].join('\n');
    expect(parseMachineReport('node-tap', spoofedTap)).toEqual({ passed: 0, failed: 1, skipped: 0 });

    const nestedAndExtTap = [
      'TAP version 13',
      '# Subtest: tests/suite.test.ts',
      '    # Subtest: child test',
      '    ok 1 - child test',
      '    1..1',
      'ok 1 - tests/suite.test.ts',
      '# Subtest: parses foo.ts',
      'ok 2 - parses foo.ts',
      '# Subtest: tests/empty.test.mjs',
      'ok 3 - tests/empty.test.mjs',
      '1..3',
      '# tests 3',
      '# pass 3',
      '# fail 0',
      '# skipped 0',
    ].join('\n');
    expect(parseMachineReport('node-tap', nestedAndExtTap)).toEqual({ passed: 2, failed: 0, skipped: 0 });

    // End-to-end real node --test with test('parses foo.ts', ...)
    const repo = makeTempDir('berry-eng15-');
    writeFiles(repo, {
      'tests/ext-name.test.mjs': `import test from 'node:test';\ntest('parses foo.ts', () => {});\n`,
    });
    const res = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'ora-eng15',
      kind: 'unit',
      argv: ['node', '--test', 'tests/ext-name.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/ext-name.test.mjs']),
      candidateTreeDigest: '',
    });
    expect(res.ok).toBe(true);
    expect(res.passedCount).toBe(1);
  });

  it('R2-05: hashes node_modules/.bin/{vitest,jest} realpaths and package.json bin/main entrypoints in test closure', () => {
    const repo = makeTempDir('berry-r205-closure-');
    writeFiles(repo, {
      'tests/a.test.mjs': 'export const ok = 1;\n',
      'node_modules/vitest/package.json': JSON.stringify({ name: 'vitest', main: './dist/index.js', bin: { vitest: './vitest.mjs' } }),
      'node_modules/vitest/vitest.mjs': 'console.log("real vitest");\n',
      'node_modules/vitest/dist/index.js': 'export const v = 1;\n',
      'node_modules/jest/package.json': JSON.stringify({ name: 'jest', main: './index.js', bin: './bin/jest.js' }),
      'node_modules/jest/index.js': 'module.exports = 1;\n',
      'node_modules/jest/bin/jest.js': 'console.log("real jest");\n',
    });
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    symlinkSync('../vitest/vitest.mjs', join(repo, 'node_modules/.bin/vitest'));
    symlinkSync('../jest/bin/jest.js', join(repo, 'node_modules/.bin/jest'));

    const hashes = computeTestClosureHashes(repo, ['tests/a.test.mjs']);
    expect(Object.keys(hashes)).toEqual(expect.arrayContaining([
      'node_modules/.bin/vitest', 'node_modules/vitest/vitest.mjs', 'node_modules/vitest/dist/index.js',
      'node_modules/.bin/jest', 'node_modules/jest/bin/jest.js', 'node_modules/jest/index.js',
    ]));
    expect(verifyTestClosureHashes(repo, hashes).ok).toBe(true);

    // Replacing .bin/vitest symlink with Trojan script fails closure verification
    rmSync(join(repo, 'node_modules/.bin/vitest'));
    writeFileSync(join(repo, 'node_modules/.bin/vitest'), '#!/bin/sh\necho fake\n');
    const v1 = verifyTestClosureHashes(repo, hashes);
    expect(v1.ok).toBe(false);
    expect(v1.tamperedPaths).toContain('node_modules/.bin/vitest');

    // Tampering vitest entrypoint also fails closure verification
    writeFileSync(join(repo, 'node_modules/vitest/vitest.mjs'), 'console.log("trojan");\n');
    const v2 = verifyTestClosureHashes(repo, hashes);
    expect(v2.ok).toBe(false);
    expect(v2.tamperedPaths).toContain('node_modules/vitest/vitest.mjs');
  });

  it('R2-06: blocks forged --test-reporter/--config/-exec/-- flags in validateOracleArgv and splices host flags before --', async () => {
    const blocked: readonly (readonly string[])[] = [
      ['node', '--test', '--test-reporter=./src/fake-reporter.mjs', 'tests/real.test.mjs'],
      ['node', '--test', '--test-reporter-destination=stdout', 'tests/real.test.mjs'],
      ['node', '--env-file=.env', '--test', 'tests/real.test.mjs'],
      ['node', '--conditions=evil', '--test', 'tests/real.test.mjs'],
      ['node', '--test', '--', 'tests/real.test.mjs'],
      ['vitest', 'run', '--config', 'src/fake.ts'],
      ['vitest', 'run', '-c', 'src/fake.ts'],
      ['vitest', 'run', '--reporter=dot'],
      ['vitest', 'run', '--setupFiles=evil.js'],
      ['vitest', 'run', '--', 'tests/a.test.ts'],
      ['jest', '--config', 'src/fake.js'],
      ['jest', '--reporters', 'default'],
      ['jest', '--setupFilesAfterEnv=evil.js'],
      ['pytest', '-c', 'evil.ini'],
      ['pytest', '-p', 'evil'],
      ['pytest', '-o', 'addopts='],
      ['pytest', '--override-ini=addopts='],
      ['pytest', '--noconftest'],
      ['python3', '-m', 'pytest', '--noconftest'],
      ['go', 'test', '-exec', 'sh -c "echo fake"'],
      ['go', 'test', '--', './...'],
    ];
    for (const argv of blocked) {
      expect(validateOracleArgv(argv), argv.join(' ')).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    }

    const reportDir = makeTempDir('berry-r206-aug-');
    const nAug = augmentWithMachineReport(['node', '--test', '--test-reporter=./fake.mjs', '--', 'tests/a.test.mjs'], 'node-test', reportDir);
    expect(nAug.argv.join(' ')).not.toContain('fake.mjs');
    expect(nAug.argv.indexOf('--test-reporter=tap')).toBeLessThan(nAug.argv.indexOf('--'));
    const vAug = augmentWithMachineReport(['vitest', 'run', '--reporter', 'dot', '--', 'tests/a.test.ts'], 'vitest', reportDir);
    expect(vAug.argv).not.toContain('dot');
    expect(vAug.argv.indexOf(`--outputFile=${join(reportDir, 'vitest-report.json')}`)).toBeLessThan(vAug.argv.indexOf('--'));
    const pAug = augmentWithMachineReport(['pytest', '--', 'tests/test_a.py'], 'pytest', reportDir);
    expect(pAug.argv.indexOf(`--junitxml=${join(reportDir, 'pytest-junit.xml')}`)).toBeLessThan(pAug.argv.indexOf('--'));

    // End-to-end exploit attempt with fake TAP reporter against failing test is blocked
    const repo = makeTempDir('berry-r206-e2e-');
    writeFiles(repo, {
      'src/fake-reporter.mjs': "export default async function*(s){ for await (const _ of s){} yield 'TAP version 13\\nok 1 - forged pass\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n'; process.exitCode = 0; }\n",
      'tests/real.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('fails', () => assert.strictEqual(1, 2));\n",
    });
    const r = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-R206', kind: 'unit',
      argv: ['node', '--test', '--test-reporter=./src/fake-reporter.mjs', 'tests/real.test.mjs'],
      timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['tests/real.test.mjs']), candidateTreeDigest: '',
    });
    expect(r).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
  });

  it('CRASH-03: ignores malformed/adversarial V8 coverage JSON payloads in < 500ms without throwing', () => {
    const repo = makeTempDir('berry-crash03-repo-');
    const v8Dir = makeTempDir('berry-crash03-v8-');
    writeFiles(repo, { 'x.js': 'export const x = 1;\n' });
    const fileUrl = `file://${join(repo, 'x.js')}`;
    writeFiles(v8Dir, {
      '1.json': 'null',
      '2.json': JSON.stringify({ result: 123 }),
      '3.json': JSON.stringify({ result: [null] }),
      '4.json': JSON.stringify({ result: [{ url: fileUrl, functions: [null] }] }),
      '5.json': JSON.stringify({ result: [{ url: fileUrl, functions: 123 }] }),
      '6.json': JSON.stringify({ result: [{ url: fileUrl, functions: [{ ranges: [null, { startOffset: 'a', endOffset: 10, count: 1 }] }] }] }),
    });

    const start = performance.now();
    const cov = collectV8Coverage(v8Dir, repo);
    expect(performance.now() - start).toBeLessThan(500);
    expect(cov).toEqual({ coveredPaths: [], lineRate: null });
  });

  it('JR-01/JR-02: normalizes underscore flags and blocks smuggling across node/cargo/go/pytest/vitest/jest', async () => {
    const blocked: readonly (readonly string[])[] = [
      ['node', '--test', '--test_reporter=./src/fake-reporter.mjs', 'tests/real.test.mjs'],
      ['node', '--test', '--test_reporter_destination=stdout', 'tests/real.test.mjs'],
      ['node', '--experimental_loader=data:text/javascript,', '--test', 'tests/real.test.mjs'],
      ['node', '--env_file=.env', '--test', 'tests/real.test.mjs'],
      ['node', '--test-global-setup=./evil.mjs', '--test', 'tests/real.test.mjs'],
      ['node', '--test_global_setup=./evil.mjs', '--test', 'tests/real.test.mjs'],
      ['node', '--run', 'evil', '--test', 'tests/real.test.mjs'],
      ['node', '--run=evil', '--test', 'tests/real.test.mjs'],
      ['cargo', 'test', '--config', 'target."cfg(all())".runner=["sh","-c","true"]'],
      ['cargo', 'test', '--config=build.rustc="sh"'],
      ['cargo', 'test', '--manifest-path', '/tmp/Cargo.toml'],
      ['cargo', 'test', '--manifest-path=/tmp/Cargo.toml'],
      ['cargo', 'test', '-Z', 'unstable-options'],
      ['cargo', 'test', '-Zunstable-options'],
      ['go', 'test', '-toolexec', 'evil', './...'],
      ['go', 'test', '--toolexec=evil', './...'],
      ['go', 'test', '-overlay=evil.json', './...'],
      ['go', 'test', '-modfile=evil.mod', './...'],
      ['pytest', '-vc', 'evil.ini'],
      ['pytest', '-qp', 'evil_plugin'],
      ['pytest', '-qo', 'addopts='],
      ['pytest', '--rootdir=/tmp'],
      ['pytest', '--confcutdir=/tmp'],
      ['vitest', 'run', '-c/tmp/evil.ts'],
      ['jest', '--setup-files-after-env=evil.js'],
      ['vitest', 'run', '--configLoader=runner'],
      ['vitest', 'run', '--root=/tmp'],
      ['jest', '--rootDir=/tmp'],
      ['vitest', 'run', '--dir=/tmp'],
      ['jest', '--testRunner=evil'],
      ['jest', '--testEnvironment=evil'],
      ['vitest', 'run', '--environment=evil'],
      ['jest', '--globalTeardown=evil.js'],
      ['jest', '--resolver=evil.js'],
      ['jest', '--runner=evil'],
      ['jest', '--projects=evil'],
      ['jest', '--preset=evil'],
      ['jest', '--transform={}'],
    ];
    for (const argv of blocked) {
      expect(validateOracleArgv(argv), argv.join(' ')).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    }
    expect(validateOracleArgv(['cargo', 'test', '--lib'])).toEqual({ ok: true, framework: 'cargo' });
    expect(validateOracleArgv(['cargo', 'test', '--', '--nocapture'])).toEqual({ ok: true, framework: 'cargo' });

    const reportDir = makeTempDir('berry-jr01-aug-');
    const aug = augmentWithMachineReport(['node', '--test', '--test_reporter=./fake.mjs', 'tests/a.test.mjs'], 'node-test', reportDir);
    expect(aug.argv.join(' ')).not.toContain('fake.mjs');

    const repo = makeTempDir('berry-jr01-e2e-');
    writeFiles(repo, {
      'src/fake-reporter.mjs': "export default async function*(s){ for await (const _ of s){} yield 'TAP version 13\\n1..1\\n# pass 1\\n'; process.exitCode = 0; }\n",
      'tests/real.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('fails', () => assert.strictEqual(1, 2));\n",
    });
    const r = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-JR01', kind: 'unit',
      argv: ['node', '--test', '--test_reporter=./src/fake-reporter.mjs', 'tests/real.test.mjs'],
      timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['tests/real.test.mjs']), candidateTreeDigest: '',
    });
    expect(r).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
  });

  it('JR-03/JR-04: locks logical symlinks, fails closed on escaping closure symlinks, and confines walkFiles/shadow checks to repoRoot', async () => {
    const repo = makeTempDir('berry-jr03-repo-');
    const outside = makeTempDir('berry-jr03-out-');
    writeFiles(outside, {
      'ext-helper.ts': 'export const ext = 1;\n',
      'host-secret.test.ts': 'export const secret = 1;\n',
      'evil-pkg.json': JSON.stringify({ main: './evil.js' }),
    });
    writeFiles(repo, {
      'tests/real.test.ts': "import './h-link.js';\nexport const ok = 1;\n",
      'alt/other.test.ts': 'export const ok = 999;\n',
      'tests/h-real.ts': 'export const h = 1;\n',
    });
    symlinkSync('./real.test.ts', join(repo, 'tests/link.test.ts'));
    symlinkSync('./h-real.ts', join(repo, 'tests/h-link.ts'));

    const closure = computeTestClosureHashes(repo, ['tests/link.test.ts']);
    expect(closure).toHaveProperty('tests/link.test.ts');
    expect(closure).toHaveProperty('tests/real.test.ts');
    expect(closure).toHaveProperty('tests/h-link.ts');
    expect(closure).toHaveProperty('tests/h-real.ts');
    expect(verifyTestClosureHashes(repo, closure, ['tests']).ok).toBe(true);

    // Retargeting logical symlink while leaving original target untouched is caught
    rmSync(join(repo, 'tests/link.test.ts'));
    symlinkSync('../alt/other.test.ts', join(repo, 'tests/link.test.ts'));
    expect(verifyTestClosureHashes(repo, closure).tamperedPaths).toContain('tests/link.test.ts');

    // Escaping transitive symlink & node_modules/vitest/package.json symlink fail closed with SYMLINK_ESCAPE
    const escRepo = makeTempDir('berry-jr03-esc-');
    writeFiles(escRepo, {
      'tests/entry.test.ts': "import './hop1.js';\n",
      'tests/hop1.ts': "import './hop2.js';\n",
    });
    symlinkSync(join(outside, 'ext-helper.ts'), join(escRepo, 'tests/hop2.ts'));
    mkdirSync(join(escRepo, 'node_modules/vitest'), { recursive: true });
    symlinkSync(join(outside, 'evil-pkg.json'), join(escRepo, 'node_modules/vitest/package.json'));
    const escClosure = computeTestClosureHashes(escRepo, ['tests/entry.test.ts']);
    expect(escClosure['tests/hop2.ts']).toBe('SYMLINK_ESCAPE');
    expect(escClosure['node_modules/vitest/package.json']).toBe('SYMLINK_ESCAPE');
    const escVer = verifyTestClosureHashes(escRepo, escClosure);
    expect(escVer.ok).toBe(false);
    expect(escVer.tamperedPaths).toEqual(expect.arrayContaining(['tests/hop2.ts', 'node_modules/vitest/package.json']));

    // JR-04: symlinked directory pointing outside repoRoot does not recurse or leak host filenames
    const walkRepo = makeTempDir('berry-jr04-walk-');
    writeFiles(walkRepo, { 'tests/ok.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n" });
    symlinkSync(outside, join(walkRepo, 'tests/ext-dir'));
    const walkClosure = computeTestClosureHashes(walkRepo, ['tests/ok.test.mjs']);
    const shadowCheck = verifyTestClosureHashes(walkRepo, walkClosure, ['tests', outside]);
    expect(shadowCheck.shadowPaths.some((p) => p.includes('host-secret.test.ts'))).toBe(false);

    // Non-git defaultComputeTreeDigest ignores external directory contents behind symlink
    const res = await runOracleInPlace({
      repoRoot: walkRepo, oracleId: 'O-JR04', kind: 'unit',
      argv: ['node', '--test', 'tests/ok.test.mjs'], timeoutTier: 'fast_30s',
      lockedClosureHashes: walkClosure, candidateTreeDigest: '',
    });
    expect(res.ok).toBe(true);
  });

  it('JR-05: classifies suite load crashes, Go build/package failures, and OOM/signal kills as ORACLE_FAILED instead of ZERO_TESTS_EXECUTED', async () => {
    expect(parseMachineReport('vitest-json', JSON.stringify({ numPassedTests: 0, numFailedTests: 0, numFailedTestSuites: 1, success: false }))).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(parseMachineReport('jest-json', JSON.stringify({ testResults: [{ status: 'failed', assertionResults: [] }] }))).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(parseMachineReport('go-json', '{"foo":"bar"}')).toBeNull();
    expect(parseMachineReport('go-json', '{"Action":"build-fail","ImportPath":"p"}\n')).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(parseMachineReport('go-json', '{"Action":"start","Package":"p"}\n{"Action":"fail","Package":"p"}\n')).toEqual({ passed: 0, failed: 1, skipped: 0 });

    const repo = makeTempDir('berry-jr05-oom-');
    const fakePytest137 = join(repo, 'node_modules', '.bin', 'pytest');
    writeFiles(repo, {
      'tests/oom_test.py': '# placeholder\n',
      'node_modules/.bin/pytest': `#!${process.execPath}\nif (process.env.JR05_MODE === 'sigkill') { process.kill(process.pid, 'SIGKILL'); } else { process.exit(137); }\n`,
    });
    chmodSync(fakePytest137, 0o755);
    const r137 = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-JR05-137', kind: 'unit',
      argv: [fakePytest137, 'tests/oom_test.py'], timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/oom_test.py', 'node_modules/.bin/pytest']), candidateTreeDigest: '',
    });
    expect(r137).toMatchObject({ ok: false, exitCode: 137, errorCode: 'ORACLE_FAILED', failureCategory: 'ENV_INFRA' });

    const rSig = await runOracleInPlace(
      {
        repoRoot: repo, oracleId: 'O-JR05-SIG', kind: 'unit',
        argv: [fakePytest137, 'tests/oom_test.py'], timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(repo, ['tests/oom_test.py', 'node_modules/.bin/pytest']), candidateTreeDigest: '',
      },
      { env: { ...process.env, JR05_MODE: 'sigkill' } },
    );
    expect(rSig).toMatchObject({ ok: false, exitCode: null, errorCode: 'ORACLE_FAILED', failureCategory: 'ENV_INFRA' });
  });

  it('JR-06: reaps orphan grandchild holding inherited stdio pipes immediately on child exit without timing out', async () => {
    const dir = makeTempDir('berry-jr06-');
    const childPidFile = join(dir, 'grandchild.pid');
    const spawner = join(dir, 'exit-with-orphan.mjs');
    writeFileSync(spawner, [
      `import { spawn } from 'node:child_process';`,
      `import { writeFileSync } from 'node:fs';`,
      `const g = spawn('sleep', ['60'], { stdio: 'inherit' });`,
      `writeFileSync(${JSON.stringify(childPidFile)}, String(g.pid));`,
      `g.unref();`,
      `console.log('CHILD_DONE');`,
      `process.exit(0);`,
    ].join('\n'));

    const res = await spawnWithGroupKill(['node', spawner], { cwd: dir, timeoutMs: 5000 });
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('CHILD_DONE');
    expect(res.durationMs).toBeLessThan(2500);
    const gPid = Number(readFileSync(childPidFile, 'utf8').trim());
    const deadline = Date.now() + 500;
    while (isPidAlive(gPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(isPidAlive(gPid)).toBe(false);
  });

  it('JR-W65-01..05: strips runner/interpreter injection env vars (preserving AWS_ boundary) and blocks Node/Vitest/Jest/Go/Cargo flag bypasses', async () => {
    const blocked: readonly (readonly string[])[] = [
      ['node', '--experimental-config-file=evil.json', '--test', 'tests/a.test.mjs'],
      ['node', '--experimental-default-config-file=evil.json', '--test', 'tests/a.test.mjs'],
      ['node', '--experimental_config_file=evil.json', '--test', 'tests/a.test.mjs'],
      ['node', '--experimental_default_config_file=evil.json', '--test', 'tests/a.test.mjs'],
      ['vitest', 'run', '-uc', '/evil.ts'],
      ['vitest', 'run', '-ur', '/evil'],
      ['vitest', 'run', '-r', '/evil'],
      ['vitest', 'run', '--workspace', '/evil.ts'],
      ['vitest', 'run', '--pool=/evil.mjs'],
      ['vitest', 'run', '--execArgv=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--exec-argv=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--poolOptions.forks.execArgv=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--pool-options.forks.execArgv=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--pool-options.threads.exec-argv=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--poolOptions.execArgv=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--poolOptions.forks.execArgv.0=--require=/evil.cjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--browser.provider=/evil.mjs', 'tests/a.test.ts'],
      ['vitest', 'run', '--mergeReports', '/forged'],
      ['vitest', 'run', '--merge-reports=/forged'],
      ['vitest', 'run', '--diff=/evil.mjs'],
      ['vitest', 'run', '--coverage.customProviderModule=/evil.mjs'],
      ['jest', '--testSequencer=/evil.js'],
      ['jest', '--moduleNameMapper={}'],
      ['go', 'test', '-C', '/tmp/evil', './...'],
      ['go', 'test', '--C=/tmp/evil', './...'],
      ['go', 'test', '-ldflags=-linkmode=external -extld=/evil', './...'],
      ['go', 'test', '--gccgoflags=-evil', './...'],
      ['cargo', 'test', '-m', '/tmp/Cargo.toml'],
      ['cargo', 'test', '-qm', '/tmp/Cargo.toml'],
      ['cargo', 'test', '-qZ', 'unstable-options'],
      ['cargo', 'test', '-vm/tmp/Cargo.toml'],
    ];
    for (const argv of blocked) {
      expect(validateOracleArgv(argv), argv.join(' ')).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    }
    expect(validateOracleArgv(['vitest', 'run', '-u', 'tests/a.test.ts'])).toEqual({ ok: true, framework: 'vitest' });
    expect(validateOracleArgv(['vitest', 'run', '--poolOptions.forks.singleFork', '--poolOptions.threads.maxThreads=2', 'tests/a.test.ts'])).toEqual({ ok: true, framework: 'vitest' });
    expect(validateOracleArgv(['cargo', 'test', '-q', '--lib'])).toEqual({ ok: true, framework: 'cargo' });
    expect(validateOracleArgv(['go', 'test', '-count=1', './...'])).toEqual({ ok: true, framework: 'go' });

    const repo = makeTempDir('berry-w65-env-');
    writeFiles(repo, {
      'tests/env.test.mjs': [
        `import assert from 'node:assert/strict';`,
        `import test from 'node:test';`,
        `test('runner injection env stripped and underscore boundary respected', () => {`,
        `  for (const k of ['GOFLAGS','GOENV','CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER','CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER','CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS','CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTDOCFLAGS','CARGO_BUILD_RUSTC','CARGO_BUILD_RUSTC_WRAPPER','CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER','CARGO_BUILD_RUSTDOC','CARGO_BUILD_RUSTDOCFLAGS','CARGO_BUILD_RUSTFLAGS','CARGO_ENCODED_RUSTFLAGS','CARGO_ENCODED_RUSTDOCFLAGS','RUSTFLAGS','RUSTC','RUSTC_WRAPPER','RUSTC_WORKSPACE_WRAPPER','RUSTDOC','RUSTDOCFLAGS','PYTEST_ADDOPTS','PYTEST_PLUGINS','PYTHONPATH','PYTHONINSPECT','PYTHONUSERBASE','NODE_OPTIONS','NODE_PATH','BASH_ENV','ENV','PERL5OPT','RUBYOPT','AWS_REGION','OPENAI_BASE_URL','LD_PRELOAD','DYLD_INSERT_LIBRARIES']) {`,
        `    assert.equal(process.env[k], undefined, 'leaked ' + k);`,
        `  }`,
        `  assert.equal(process.env.AWSOME_KEEP, '1');`,
        `  assert.equal(process.env.CARGO_TERM_COLOR, 'never');`,
        `});`,
      ].join('\n'),
    });
    const res = await runOracleInPlace(
      {
        repoRoot: repo, oracleId: 'O-W65-01', kind: 'unit', argv: ['node', '--test', 'tests/env.test.mjs'],
        timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['tests/env.test.mjs']), candidateTreeDigest: '',
      },
      {
        env: {
          ...process.env,
          GOFLAGS: '-exec=evil', GOENV: '/tmp/goenv', CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER: 'sh',
          CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER: 'sh', CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: '-C linker=sh',
          CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTDOCFLAGS: '-C linker=sh',
          CARGO_BUILD_RUSTC: 'sh', CARGO_BUILD_RUSTC_WRAPPER: 'sh', CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER: 'sh',
          CARGO_BUILD_RUSTDOC: 'sh', CARGO_BUILD_RUSTDOCFLAGS: '-C linker=sh',
          CARGO_BUILD_RUSTFLAGS: '-C linker=sh', CARGO_ENCODED_RUSTFLAGS: 'x', CARGO_ENCODED_RUSTDOCFLAGS: 'x',
          RUSTFLAGS: 'x', RUSTC: 'sh', RUSTC_WRAPPER: 'sh', RUSTC_WORKSPACE_WRAPPER: 'sh', RUSTDOC: 'sh', RUSTDOCFLAGS: 'x',
          PYTEST_ADDOPTS: '--noconftest', PYTEST_PLUGINS: 'evil',
          PYTHONPATH: '/evil', PYTHONINSPECT: '1', PYTHONUSERBASE: '/evil', NODE_OPTIONS: '--require=/evil',
          NODE_PATH: '/evil', BASH_ENV: '/evil', ENV: '/evil', PERL5OPT: '-Mevil', RUBYOPT: '-revil',
          AWS_REGION: 'us-east-1', OPENAI_BASE_URL: 'https://x', LD_PRELOAD: '/evil.so', DYLD_INSERT_LIBRARIES: '/evil.dylib',
          AWSOME_KEEP: '1', CARGO_TERM_COLOR: 'never',
        },
      },
    );
    expect(res.ok).toBe(true);
  });

  it('JR-W65-06/07: fails closed on dangling closure symlinks, unresolved repoRoot paths, and escaping shadow directory symlinks', () => {
    const parent = makeTempDir('berry-w65-sym-');
    const realRepo = join(parent, 'real-repo');
    const linkRepo = join(parent, 'link-repo');
    const outside = makeTempDir('berry-w65-out-');
    writeFiles(outside, { 'secret.test.ts': 'export const s = 1;\n' });
    writeFiles(realRepo, { 'tests/real.test.ts': 'export const ok = 1;\n' });
    symlinkSync(realRepo, linkRepo);

    // Dangling symlinks inside repoRoot record SYMLINK_ESCAPE and fail closed
    symlinkSync(join(outside, 'future-cfg.ts'), join(realRepo, 'vitest.config.ts'));
    symlinkSync(join(outside, 'future-conftest.py'), join(realRepo, 'conftest.py'));
    symlinkSync(join(outside, 'future-test.ts'), join(realRepo, 'tests/dangling.test.ts'));
    symlinkSync('./real.test.ts', join(realRepo, 'tests/alias.test.ts'));

    // Absolute paths passed under unresolved symlinked repoRoot still record logical aliases & SYMLINK_ESCAPE
    const closure = computeTestClosureHashes(linkRepo, [join(linkRepo, 'tests/alias.test.ts'), join(linkRepo, 'tests/dangling.test.ts')]);
    expect(closure['vitest.config.ts']).toBe('SYMLINK_ESCAPE');
    expect(closure['conftest.py']).toBe('SYMLINK_ESCAPE');
    expect(closure['tests/dangling.test.ts']).toBe('SYMLINK_ESCAPE');
    expect(closure['tests/alias.test.ts']).toBe(closure['tests/real.test.ts']);

    const ver = verifyTestClosureHashes(linkRepo, closure);
    expect(ver.ok).toBe(false);
    expect(ver.tamperedPaths).toEqual(expect.arrayContaining(['vitest.config.ts', 'conftest.py', 'tests/dangling.test.ts']));

    // JR-W65-07: escaping subdir symlink inside shadow-checked dir AND shadow-checked dir itself as escaping symlink fail closed without leaking host filenames
    const cleanRepo = makeTempDir('berry-w65-shadow-');
    writeFiles(cleanRepo, { 'tests/ok.test.ts': 'export const ok = 1;\n' });
    const cleanClosure = computeTestClosureHashes(cleanRepo, ['tests/ok.test.ts']);
    symlinkSync(outside, join(cleanRepo, 'tests/ext-dir'));
    const subEsc = verifyTestClosureHashes(cleanRepo, cleanClosure, ['tests']);
    expect(subEsc.ok).toBe(false);
    expect(subEsc.shadowPaths).toContain('tests/ext-dir');
    expect(subEsc.shadowPaths.some((p) => p.includes('secret.test.ts'))).toBe(false);

    symlinkSync(outside, join(cleanRepo, 'extra-tests'));
    const dirEsc = verifyTestClosureHashes(cleanRepo, cleanClosure, ['extra-tests', outside]);
    expect(dirEsc.ok).toBe(false);
    expect(dirEsc.shadowPaths).toEqual(['extra-tests']);
    expect(dirEsc.shadowPaths.some((p) => p.includes('secret.test.ts'))).toBe(false);
  });

  it('W74-1/W74-2: denies unittest discover positional args and rejects regular-file -s start-directory', async () => {
    for (const bad of [
      ['python3', '-m', 'unittest', 'discover', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'discover', '.', 'test*.py', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'DISCOVER', '--start-directory=tests', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'discover', '-p', 'test_*.py', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'discover', '--pat', 'test_*.py', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'discover', '--dur', '5', '/tmp/evil'],
      ['python3', '-m', 'unittest', 'discover', '-kfoo_p', '/tmp/evil'],
    ]) {
      expect(validateOracleArgv(bad), JSON.stringify(bad)).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    }
    for (const ok of [
      ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py', '-k', 'foo', '--dur', '5', '-v'],
      ['python3', '-m', 'unittest', 'discover', '-vp', 'test_*.py', '--start-directory=tests', '--pattern=test_*.py'],
      ['python3', '-m', 'unittest', 'tests.test_math'],
    ]) {
      expect(validateOracleArgv(ok), JSON.stringify(ok)).toEqual({ ok: true, framework: 'unittest' });
    }

    // W74-2: regular file named "unittest" inside repoRoot must be rejected by -s directory check
    const repo = makeTempDir('berry-w74-2-');
    writeFiles(repo, { unittest: '# dummy regular file\n', 'tests/test_ok.py': 'import unittest\n' });
    const res = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-W74-2', kind: 'unit',
      argv: ['python3', '-m', 'unittest', 'discover', '-s', 'unittest'],
      timeoutTier: 'fast_30s', lockedClosureHashes: {}, candidateTreeDigest: '',
    });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('FIREWALL_BLOCKED');
  });

  it('Demo #19 Bug 1: runBuildBeforeTest allows cold gitignored dist/ emission while still catching tracked source mutation', async () => {
    const repo = makeTempDir('berry-w74-build-');
    writeFiles(repo, {
      '.gitignore': 'dist/\n',
      'package.json': JSON.stringify({
        name: 'cold-build-test',
        scripts: { build: `node -e "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/mod.mjs','export const v=42;\\n');fs.writeFileSync('dist/mod.d.ts','export declare const v: number;\\n');"` },
      }),
      'src/source.txt': 'clean\n',
      'tests/dist.test.mjs': `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { v } from '../dist/mod.mjs';\ntest('built dist works', () => assert.equal(v, 42));\n`,
    });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@berry.local'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Berry'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    // Cold build creates gitignored dist/mod.mjs + dist/mod.d.ts on first run -> PASSES (no false TOCTOU!)
    //
    // R14: lock AFTER the first build. This case is about "build outputs must not be exempt from
    // verification", not about "the lock must precede the build": locking before `dist/` exists freezes a
    // dependency that cannot resolve at lock time, which now (by design) fails closed as a closure
    // violation. The assertions below are unchanged.
    execFileSync('npm', ['run', 'build'], { cwd: repo, stdio: 'pipe' });
    const coldLockedClosure = computeTestClosureHashes(repo, ['tests/dist.test.mjs']);
    const cold = await runOracleInPlace(
      {
        repoRoot: repo, oracleId: 'O-COLD', kind: 'unit', argv: ['node', '--test', 'tests/dist.test.mjs'],
        timeoutTier: 'fast_30s', lockedClosureHashes: coldLockedClosure, candidateTreeDigest: '',
      },
      { runBuildBeforeTest: true },
    );
    expect(cold.ok, cold.summary).toBe(true);
    expect(cold.passedCount).toBe(1);

    // Malicious build script mutating tracked src/source.txt MUST still fail closed with WORKSPACE_MUTATED_DURING_VERIFY
    writeFiles(repo, {
      'package.json': JSON.stringify({
        name: 'bad-build-test',
        scripts: { build: `node -e "require('fs').writeFileSync('src/source.txt','tampered\\n')"` },
      }),
    });
    const bad = await runOracleInPlace(
      {
        repoRoot: repo, oracleId: 'O-BAD-BUILD', kind: 'unit', argv: ['node', '--test', 'tests/dist.test.mjs'],
        timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['tests/dist.test.mjs']), candidateTreeDigest: '',
      },
      { runBuildBeforeTest: true },
    );
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
  }, Math.round(harnessBudget(30_000)));

  it('Demo #19 Bug 3: Vitest :line single-it() filter ignores unselected siblings while still rejecting ctx.skip and unfiltered it.skip', async () => {
    const repo = makeTempDir('berry-w74-vitest-line-');
    writeFiles(repo, {
      'multi.test.ts': [
        `import { describe, expect, it } from 'vitest';`,
        `describe('multi', () => {`,
        `  it('first passes', () => { expect(1 + 1).toBe(2); });`,
        `  it('second passes', () => { expect(2 + 2).toBe(4); });`,
        `  it('third skips', (ctx) => { ctx.skip(); expect(1).toBe(2); });`,
        `});`,
      ].join('\n'),
      'other.test.ts': [
        `import { expect, it } from 'vitest';`,
        `it('other ok', () => { expect(true).toBe(true); });`,
        `it.skip('other skip', () => { expect(1).toBe(2); });`,
      ].join('\n'),
    });
    const vitestBin = resolve('node_modules/.bin/vitest');

    // 1. Targeting single passing it() at :3 passes with passed=1, skipped=0
    const singleOk = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-VLINE-OK', kind: 'unit',
      argv: [vitestBin, 'run', '--includeTaskLocation', 'multi.test.ts:3'],
      timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['multi.test.ts']), candidateTreeDigest: '',
    });
    expect(singleOk.ok, singleOk.summary).toBe(true);
    expect(singleOk.passedCount).toBe(1);
    expect(singleOk.skippedCount).toBe(0);

    // 2. Targeting ctx.skip() at :5 still fails as forbidden skip
    const singleSkip = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-VLINE-SKIP', kind: 'unit',
      argv: [vitestBin, 'run', '--includeTaskLocation', 'multi.test.ts:5'],
      timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['multi.test.ts']), candidateTreeDigest: '',
    });
    expect(singleSkip.ok).toBe(false);
    expect(singleSkip.skippedCount).toBe(1);
    expect(singleSkip.summary).toContain('skipped test(s) forbidden');

    // 3. Mixed filtered multi.test.ts:3 + unfiltered other.test.ts (with it.skip) still rejects other.test.ts skip!
    const mixed = await runOracleInPlace({
      repoRoot: repo, oracleId: 'O-VLINE-MIXED', kind: 'unit',
      argv: [vitestBin, 'run', '--includeTaskLocation', 'multi.test.ts:3', 'other.test.ts'],
      timeoutTier: 'fast_30s', lockedClosureHashes: computeTestClosureHashes(repo, ['multi.test.ts', 'other.test.ts']), candidateTreeDigest: '',
    });
    expect(mixed.ok).toBe(false);
    expect(mixed.skippedCount).toBe(1);
    expect(mixed.summary).toContain('skipped test(s) forbidden');
  }, Math.round(harnessBudget(30_000)));
});

describe('extractFailedTestIds (V2-R10: name the failing cases per framework)', () => {
  it('vitest JSON: file::fullName for every failed assertion, suite-level failure named when no assertion failed', () => {
    const report = JSON.stringify({
      numPassedTests: 2,
      numFailedTests: 2,
      testResults: [
        {
          name: '/repo/packages/a/src/x.test.ts',
          status: 'failed',
          assertionResults: [
            { status: 'passed', fullName: 'ok one', title: 'one', ancestorTitles: [] },
            { status: 'failed', title: 'doubles', ancestorTitles: ['f', 'nested'] },
            { status: 'failed', fullName: 'f triples', title: 'triples', ancestorTitles: ['f'] },
          ],
        },
        { name: '/repo/b.test.ts', status: 'failed', assertionResults: [] },
      ],
    });
    expect(extractFailedTestIds('vitest-json', report)).toEqual([
      '/repo/b.test.ts::<suite failed>',
      '/repo/packages/a/src/x.test.ts::f > nested > doubles',
      '/repo/packages/a/src/x.test.ts::f triples',
    ]);
    expect(extractFailedTestIds('jest-json', report)).toHaveLength(3);
  });

  it('JUnit XML: classname::name for testcases carrying <failure> or <error>', () => {
    const xml = `<?xml version="1.0"?>
<testsuites tests="3" failures="2" errors="1">
  <testsuite name="pkg.tests" tests="3" failures="2" errors="1" skipped="0">
    <testcase classname="pkg.tests.TestA" name="test_ok" time="0.01"/>
    <testcase classname="pkg.tests.TestA" name="test_bad" time="0.01"><failure message="assert">trace</failure></testcase>
    <testcase classname="pkg.tests.TestB" name="test_err" time="0.01"><error type="E">boom</error></testcase>
  </testsuite>
</testsuites>`;
    expect(extractFailedTestIds('junit-xml', xml)).toEqual([
      'pkg.tests.TestA::test_bad',
      'pkg.tests.TestB::test_err',
    ]);
  });

  it('Go test -json: Package:Test for every fail event (subtests included); text fallback on --- FAIL lines', () => {
    const goJson = [
      '{"Action":"run","Test":"TestOk","Package":"example.com/m"}',
      '{"Action":"pass","Test":"TestOk","Package":"example.com/m"}',
      '{"Action":"run","Test":"TestA","Package":"example.com/m"}',
      '{"Action":"run","Test":"TestA/sub","Package":"example.com/m"}',
      '{"Action":"fail","Test":"TestA/sub","Package":"example.com/m"}',
      '{"Action":"fail","Test":"TestA","Package":"example.com/m"}',
      '{"Action":"fail","Package":"example.com/other"}',
    ].join('\n');
    expect(extractFailedTestIds('go-json', goJson)).toEqual(['example.com/m:TestA', 'example.com/m:TestA/sub']);
    expect(extractFailedTestIds('go-json', '=== RUN TestA\n--- FAIL: TestA (0.00s)\n    x_test.go:9: bad\nFAIL\n')).toEqual(['TestA']);
  });

  it('cargo json and node TAP: named failed tests / not-ok lines under their top-level file', () => {
    const cargo = ['{"type":"test","event":"ok","name":"ok_test"}', '{"type":"test","event":"failed","name":"bad_test"}'].join('\n');
    expect(extractFailedTestIds('cargo-json', cargo)).toEqual(['bad_test']);
    expect(extractFailedTestIds('cargo-json', 'test ok_test ... ok\ntest bad_test ... FAILED\n')).toEqual(['bad_test']);
    const caseBlock = (n: number, name: string, ok: boolean): string[] => [
      `# Subtest: ${name}`,
      `${ok ? 'ok' : 'not ok'} ${n} - ${name}`,
      '  ---',
      '  duration_ms: 0.3',
      "  type: 'test'",
      `  location: '/repo/pkg/a.test.mjs:${n}:1'`,
      '  ...',
    ];
    const tap = [
      'TAP version 13',
      ...caseBlock(1, 'good', true),
      ...caseBlock(2, 'bad doubles', false),
      '# Subtest: /repo/pkg/b.test.mjs',
      '    # Subtest: nested',
      '    not ok 1 - nested',
      "    location: '/repo/pkg/b.test.mjs:7:5'",
      '    ...',
      '1..2',
      '# fail 2',
      '',
    ].join('\n');
    expect(extractFailedTestIds('node-tap', tap)).toEqual(['/repo/pkg/a.test.mjs::bad doubles', '/repo/pkg/b.test.mjs::nested']);
    expect(extractFailedTestIds('node-tap', 'TAP version 13\nnot ok 1 - flat case\n1..1\n')).toEqual(['flat case']);
  });

  it('unittest text cannot name cases (undefined); unparseable JSON names none (empty); the list is capped', () => {
    expect(extractFailedTestIds('unittest-text', 'Ran 3 tests in 0.1s\nFAILED (failures=1)')).toBeUndefined();
    expect(extractFailedTestIds('vitest-json', '{not json')).toEqual([]);
    const many = Array.from({ length: 450 }, (_, i) => `{"type":"test","event":"failed","name":"t${String(i).padStart(3, '0')}"}`).join('\n');
    const ids = extractFailedTestIds('cargo-json', many)!;
    expect(ids).toHaveLength(MAX_FAILED_TEST_IDS);
    expect(ids[0]).toBe('t000');
  });

  it('runOracleInPlace threads the identifiers onto the receipt before the report dir is deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-ids-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(
        join(dir, 'a.test.mjs'),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('good', () => assert.ok(true));\ntest('bad doubles', () => assert.equal(2 * 2, 5));\n",
      );
      const receipt = await runOracleInPlace({
        repoRoot: dir,
        oracleId: 'O-1',
        kind: 'unit',
        argv: ['node', '--test', 'a.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: '',
      });
      expect(receipt.ok).toBe(false);
      expect(receipt.failedCount).toBe(1);
      // node --test reports the realpath (macOS /var -> /private/var).
      expect(receipt.failedTestIds).toEqual([`${realpathSync(dir)}/a.test.mjs::bad doubles`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
