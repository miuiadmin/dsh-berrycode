/**
 * R8 — `--basetemp` at the host `parseOracles` gate and at the engines runtime argv validation (`validateOracleArgv`):
 * the lock-time rule (core `describeBehaviouralArgvGap`) and the runtime rule (`PYTEST_BAD_RE`) must both refuse it, so a
 * locked oracle can never move its test base directory outside the hashed closure.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { validateOracleArgv } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { parseOracles } from '../src/plan-handlers.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const PY_TEST = 'def test_adds():\n    assert 1 + 1 == 2\n';

function makeRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r8-basetemp-'));
  tempDirs.push(root);
  for (const [rel, text] of [['src/prod.py', 'x = 1\n'], ['tests/test_a.py', PY_TEST], ['pytest.ini', '[pytest]\n']] as const) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const lock = (argv: string[], lockedTestPaths = ['tests/test_a.py'], kind = 'unit'): string | null => {
  try {
    parseOracles([{ oracleId: 'O-1', reqIds: ['REQ-1'], kind, argv, lockedTestPaths }], makeRepo(), 'run-r8', 0, ['src/**']);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
};

describe('R8 --basetemp at lock_plan (parseOracles)', () => {
  it('accepts pytest naming the locked file', () => {
    expect(lock(['python3', '-m', 'pytest', 'tests/test_a.py'])).toBeNull();
  });

  for (const argv of [
    ['python3', '-m', 'pytest', '--basetemp', '.bench-tmp', 'tests/test_a.py'],
    ['python3', '-m', 'pytest', '--basetemp=/tmp/elsewhere', 'tests/test_a.py'],
    ['python3', '-m', 'pytest', 'tests/test_a.py', '--basetemp', 'tests'],
  ]) {
    it(`refuses ${argv.slice(3).join(' ')} for a behavioural oracle`, () => {
      const msg = lock(argv);
      expect(msg).toMatch(/re-roots/);
      expect(msg).toMatch(/basetemp/);
    });
  }

  it('PIN: --rootdir was already refused (R6)', () => {
    expect(lock(['python3', '-m', 'pytest', '--rootdir', '.', 'tests/test_a.py'])).toMatch(/re-roots/);
  });

  it('non-behavioural oracles are not subject to the argv rule (as before)', () => {
    expect(lock(['python3', '-m', 'pytest', '--basetemp', '.bench-tmp', 'tests/test_a.py'], [], 'static')).toBeNull();
  });
});

describe('R8 --basetemp at runtime (validateOracleArgv)', () => {
  it('refuses --basetemp / --basetemp= for pytest with FIREWALL_BLOCKED', () => {
    for (const argv of [
      ['pytest', '--basetemp', '/tmp/x', 'tests/test_a.py'],
      ['pytest', '--basetemp=/tmp/x', 'tests/test_a.py'],
      ['python3', '-m', 'pytest', 'tests/test_a.py', '--basetemp', '/tmp/x'],
    ]) {
      const v = validateOracleArgv(argv);
      expect(v.ok, argv.join(' ')).toBe(false);
      if (!v.ok) {
        expect(v.errorCode).toBe('FIREWALL_BLOCKED');
        expect(v.reason).toMatch(/Forbidden pytest/);
      }
    }
  });

  it('PIN: --rootdir / -p / -o were already refused; a plain pytest argv passes', () => {
    expect(validateOracleArgv(['pytest', '--rootdir=/tmp', 'tests/test_a.py']).ok).toBe(false);
    expect(validateOracleArgv(['pytest', '-o', 'rootdir=/tmp', 'tests/test_a.py']).ok).toBe(false);
    expect(validateOracleArgv(['pytest', '-p', 'no:cache', 'tests/test_a.py']).ok).toBe(false);
    expect(validateOracleArgv(['pytest', '-rA', 'tests/test_a.py']).ok).toBe(true);
  });
});
