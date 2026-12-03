import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeTestClosureHashes, runOracleInPlace, validateOracleArgv } from '../src/judge-runner.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('R11-2: --test-isolation=none block, no stdout fallback for reportFile, and id-less summary fail-closed', () => {
  it('blocks node --test --test-isolation=none (and underscore/split variants) in validateOracleArgv and at runtime', async () => {
    for (const argv of [
      ['node', '--test', '--test-isolation=none', 'tests/a.test.mjs'],
      ['node', '--test-isolation=none', '--test', 'tests/a.test.mjs'],
      ['node', '--test', '--test-isolation', 'none', 'tests/a.test.mjs'],
      ['node', '--test', '--test_isolation=none', 'tests/a.test.mjs'],
    ]) {
      expect(validateOracleArgv(argv), argv.join(' ')).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    }

    const repo = makeTempDir('berry-r11-iso-');
    const sentinel = join(repo, 'ran.txt');
    writeFiles(repo, {
      'tests/a.test.mjs': `import test from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('ok', () => writeFileSync(${JSON.stringify(sentinel)}, '1'));\n`,
    });
    const res = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-ISO',
      kind: 'unit',
      argv: ['node', '--test', '--test-isolation=none', 'tests/a.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/a.test.mjs']),
      candidateTreeDigest: '',
    });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('FIREWALL_BLOCKED');
    expect(existsSync(sentinel)).toBe(false);
  });

  it('fails closed when vitest/pytest does not write reportFile even if stdout prints valid-looking report', async () => {
    const repo = makeTempDir('berry-r11-nofile-');
    const fakeVitest = join(repo, 'node_modules', '.bin', 'vitest');
    const fakePytest = join(repo, 'node_modules', '.bin', 'pytest');
    writeFiles(repo, {
      'tests/a.test.ts': 'export const x = 1;\n',
      'tests/test_a.py': 'def test_ok(): pass\n',
      'node_modules/.bin/vitest': [
        `#!${process.execPath}`,
        `console.log(JSON.stringify({ numPassedTests: 1, numFailedTests: 0, success: true, testResults: [{ name: 'a', status: 'passed', assertionResults: [{ status: 'passed' }] }] }));`,
        `process.exit(0);`,
      ].join('\n'),
      'node_modules/.bin/pytest': [
        `#!${process.execPath}`,
        `console.log('<testsuite tests="1" failures="0" errors="0" skipped="0"><testcase name="test_ok"/></testsuite>');`,
        `process.exit(0);`,
      ].join('\n'),
    });
    chmodSync(fakeVitest, 0o755);
    chmodSync(fakePytest, 0o755);

    const vRes = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-NOFILE-V',
      kind: 'unit',
      argv: [fakeVitest, 'run', 'tests/a.test.ts'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/a.test.ts', 'node_modules/.bin/vitest']),
      candidateTreeDigest: '',
    });
    expect(vRes.ok).toBe(false);
    expect(vRes.passedCount).toBe(0);

    const pRes = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-NOFILE-P',
      kind: 'unit',
      argv: [fakePytest, 'tests/test_a.py'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/test_a.py', 'node_modules/.bin/pytest']),
      candidateTreeDigest: '',
    });
    expect(pRes.ok).toBe(false);
    expect(pRes.passedCount).toBe(0);
  });

  it('fails closed with ORACLE_NOT_EXECUTED when id-bearing formats report passed+failed > 0 with executedTestCount === 0', async () => {
    const repo = makeTempDir('berry-r11-noid-');
    const fakeBin = makeTempDir('berry-r11-bin-');
    const fakeNode = join(fakeBin, 'node');
    const fakeCargo = join(fakeBin, 'cargo');
    const fakeVitest = join(repo, 'node_modules', '.bin', 'vitest');
    const fakePytest = join(repo, 'node_modules', '.bin', 'pytest');

    writeFiles(repo, {
      'tests/a.test.mjs': 'import test from "node:test"; test("a", () => {});\n',
      'tests/a.test.ts': 'export const a = 1;\n',
      'tests/test_a.py': 'def test_a(): pass\n',
      'Cargo.toml': '[package]\nname = "x"\nversion = "0.1.0"\n',
      'node_modules/.bin/vitest': [
        `#!${process.execPath}`,
        `import { writeFileSync } from 'node:fs';`,
        `const out = process.argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);`,
        `if (out) writeFileSync(out, JSON.stringify({ numPassedTests: 2, numFailedTests: 0, success: true }));`,
      ].join('\n'),
      'node_modules/.bin/pytest': [
        `#!${process.execPath}`,
        `import { writeFileSync } from 'node:fs';`,
        `const out = process.argv.find((a) => a.startsWith('--junitxml='))?.slice('--junitxml='.length);`,
        `if (out) writeFileSync(out, '<testsuite tests="2" failures="0" errors="0" skipped="0"></testsuite>');`,
      ].join('\n'),
    });
    writeFileSync(
      fakeNode,
      [
        `#!${process.execPath}`,
        `console.log('TAP version 13');`,
        `console.log('1..2');`,
        `console.log('# tests 2');`,
        `console.log('# pass 2');`,
        `console.log('# fail 0');`,
      ].join('\n'),
    );
    writeFileSync(
      fakeCargo,
      `#!${process.execPath}\nconsole.log('test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured;');\n`,
    );
    for (const p of [fakeNode, fakeCargo, fakeVitest, fakePytest]) chmodSync(p, 0o755);

    const tapRes = await runOracleInPlace(
      {
        repoRoot: repo,
        oracleId: 'O-TAP-NOID',
        kind: 'unit',
        argv: ['node', '--test', 'tests/a.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(repo, ['tests/a.test.mjs']),
        candidateTreeDigest: '',
      },
      { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` } },
    );
    expect(tapRes.ok).toBe(false);
    expect(tapRes.errorCode).toBe('ORACLE_NOT_EXECUTED');

    const cargoRes = await runOracleInPlace(
      {
        repoRoot: repo,
        oracleId: 'O-CARGO-NOID',
        kind: 'unit',
        argv: ['cargo', 'test', '--quiet'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(repo, ['Cargo.toml']),
        candidateTreeDigest: '',
      },
      { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` } },
    );
    expect(cargoRes.ok).toBe(false);
    expect(cargoRes.errorCode).toBe('ORACLE_NOT_EXECUTED');

    const vitestRes = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-VITEST-NOID',
      kind: 'unit',
      argv: [fakeVitest, 'run', 'tests/a.test.ts'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/a.test.ts', 'node_modules/.bin/vitest']),
      candidateTreeDigest: '',
    });
    expect(vitestRes.ok).toBe(false);
    expect(vitestRes.errorCode).toBe('ORACLE_NOT_EXECUTED');

    const pytestRes = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-PYTEST-NOID',
      kind: 'unit',
      argv: [fakePytest, 'tests/test_a.py'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repo, ['tests/test_a.py', 'node_modules/.bin/pytest']),
      candidateTreeDigest: '',
    });
    expect(pytestRes.ok).toBe(false);
    expect(pytestRes.errorCode).toBe('ORACLE_NOT_EXECUTED');
  });
});
