/**
 * R8 — `--basetemp` re-rooting (R6/R7 residual "other re-rooting surfaces"). pytest's `--basetemp <dir>` moves the test
 * base directory (and the rootdir inference with it) outside the locked tree; like `--root` / `--rootdir` it is refused for
 * behavioural oracles. `--rootdir` is pinned as already refused. Env-style re-rooting (`PYTEST_ADDOPTS`, `VITEST_ROOT`) is out
 * of scope (documented). Pure core rule + host `parseOracles` + runtime argv validation (`validateOracleArgv`).
 */
import { describe, expect, it } from 'vitest';
import { describeBehaviouralArgvGap } from '../src/v2-primitives.js';

const files = new Set(['tests/test_a.py', 'pytest.ini', 'tests/conftest.py']);
const facts = {
  cwd: undefined,
  resolveFile: (cand: string): string | null => (files.has(cand) ? cand : null),
  resolveDirectory: (cand: string): string | null => (cand === 'tests' ? 'tests' : null),
};
const gap = (argv: readonly string[]): string | null => describeBehaviouralArgvGap(argv, ['tests/test_a.py'], facts);

describe('R8 --basetemp re-rooting (core argv rule)', () => {
  it('accepts a plain pytest argv naming the locked file', () => {
    expect(gap(['pytest', 'tests/test_a.py'])).toBeNull();
  });

  for (const form of [
    ['pytest', '--basetemp', '.bench-tmp', 'tests/test_a.py'],
    ['pytest', '--basetemp=/tmp/elsewhere', 'tests/test_a.py'],
    ['pytest', 'tests/test_a.py', '--basetemp', 'tmp/'],
  ]) {
    it(`refuses ${form.join(' ')} as a re-rooting flag`, () => {
      expect(gap(form)).toMatch(/re-roots/);
      expect(gap(form)).toMatch(/basetemp/);
    });
  }

  it('refuses --basetemp even when the value is an in-repo directory (the flag itself re-roots, the value is irrelevant)', () => {
    expect(gap(['pytest', '--basetemp', 'tests', 'tests/test_a.py'])).toMatch(/re-roots/);
  });

  it('non-path tokens that merely contain the word are not re-rooting flags', () => {
    expect(gap(['pytest', 'tests/test_a.py', '-k', 'basetemp_handles_odd_dirs'])).toBeNull();
  });

  it('PIN: --root / --rootdir / --dir were already refused (R6)', () => {
    for (const argv of [
      ['pytest', '--rootdir', '.', 'tests/test_a.py'],
      ['pytest', '--rootdir=.', 'tests/test_a.py'],
      ['pytest', '--root', 'x', 'tests/test_a.py'],
      ['vitest', 'run', '--dir', 'elsewhere', 'tests/test_a.py'],
    ]) {
      expect(gap(argv), argv.join(' ')).toMatch(/re-roots/);
    }
  });

  it('PIN: a locked config file is still accepted and `-c` keeps its documented ambiguity (document-only residual)', () => {
    expect(describeBehaviouralArgvGap(['pytest', '-c', 'pytest.ini', 'tests/test_a.py'], ['tests/test_a.py', 'pytest.ini'], facts)).toBeNull();
    expect(gap(['pytest', '--basetemp', 'pytest.ini', 'tests/test_a.py'])).toMatch(/re-roots/);
  });
});
