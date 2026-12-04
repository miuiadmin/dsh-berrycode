import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { machineBudget } from '../examples/perf-budget.mjs';
import * as mutatorPlugin from '../extensions/dsh-berrycode-mutator/src/index.js';
import * as parallelPlugin from '../extensions/dsh-berrycode-parallel/src/index.js';

const tempDirs: string[] = [];
const cleanups: (() => void)[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function withIsolatedTmpDir<T>(fn: (isoTmp: string) => Promise<T>): Promise<T> {
  const isoTmp = makeTempDir('berry-sec-mut-isotmp-');
  const prevTmpdir = process.env.TMPDIR;
  const prevTmp = process.env.TMP;
  const prevTemp = process.env.TEMP;
  process.env.TMPDIR = isoTmp;
  process.env.TMP = isoTmp;
  process.env.TEMP = isoTmp;
  try {
    return await fn(isoTmp);
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
    if (prevTmp === undefined) delete process.env.TMP;
    else process.env.TMP = prevTmp;
    if (prevTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = prevTemp;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, maxWaitMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isProcessAlive(pid);
}

function initGitRepo(repoRoot: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.name', 'berry-sec-test']);
  git(['config', 'user.email', 'berry-sec@local']);
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  writeFileSync(join(repoRoot, 'src/base.txt'), 'base-v1\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

function listWorktrees(repoRoot: string): string[] {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
  return out
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
}

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. dsh-berrycode-mutator security & stress tests (MUT-001 .. MUT-007)
// ---------------------------------------------------------------------------
describe('dsh-berrycode-mutator security & stress', () => {
  it('MUT-001: kills infinite-loop mutant + SIGTERM-trapping grandchild within timeout with zero orphan PIDs and zero leaked temp dirs', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-loop-');
    const pidDir = makeTempDir('berry-sec-mut-pids-');
    const pidFile = join(pidDir, 'pids.json');

    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const check = (n) => n >= 10;\n', 'utf8');
    // Test runner passes on unmutated baseline (check(10) === true), then spawns a SIGTERM-trapping
    // grandchild and enters an infinite loop on the mutated guard (n > 10 -> check(10) === false).
    writeFileSync(
      join(repoRoot, 'runner.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "import { check } from './guard.mjs';",
        'if (check(10)) process.exit(0);',
        "process.on('SIGTERM', () => { /* trap SIGTERM */ });",
        "const grand = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { stdio: 'ignore' });",
        `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }), 'utf8');`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    await withIsolatedTmpDir(async (isoTmp) => {
      const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'], timeoutMs: 600 });

      const started = Date.now();
      const res = await verifier.verify({
        repoRoot,
        oracleId: 'O-MUT-LOOP',
        kind: 'unit',
        argv: [process.execPath, 'runner.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-loop',
      });
      const elapsed = Date.now() - started;

      expect(res.ok).toBe(true);
      expect(res.passedCount).toBe(1);
      expect(res.failedCount).toBe(0);
      expect(elapsed).toBeLessThan(machineBudget(4_000));

      // Verify neither child nor grandchild survived as an orphan
      expect(existsSync(pidFile)).toBe(true);
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { child: number; grand: number };
      expect(await waitUntilDead(pids.child)).toBe(true);
      expect(await waitUntilDead(pids.grand)).toBe(true);

      // Zero leaked berry-mutator-* temp directories
      const leaked = readdirSync(isoTmp).filter((f) => f.startsWith('berry-mutator-'));
      expect(leaked).toEqual([]);
    });
  });

  it('MUT-001 & MUT-007: aborts an in-flight mutant process via CancelSignal, fails closed on abort, and guards NaN timeoutMs/maxMutants', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-abort-');
    const pidDir = makeTempDir('berry-sec-mut-abort-pid-');
    const pidFile = join(pidDir, 'child.pid');

    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const ok = (x) => x >= 1 && x <= 5;\n', 'utf8');
    writeFileSync(
      join(repoRoot, 'slow.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );

    const ac = new AbortController();
    const verifier = mutatorPlugin.createMutatorVerifier({
      targetPaths: ['guard.mjs'],
      timeoutMs: Number.NaN,
      maxMutants: Number.POSITIVE_INFINITY,
    });

    const timer = setTimeout(() => ac.abort(), 200);
    const res = await verifier.verify(
      {
        repoRoot,
        oracleId: 'O-MUT-ABORT',
        kind: 'unit',
        argv: [process.execPath, 'slow.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-abort',
      },
      ac.signal,
    );
    clearTimeout(timer);

    expect(res.ok).toBe(false);
    expect(res.failureCategory).toBe('ENV_INFRA');
    expect(res.skippedCount).toBeGreaterThanOrEqual(1);
    if (existsSync(pidFile)) {
      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(await waitUntilDead(childPid)).toBe(true);
    }

    // Pre-aborted signal must also fail closed (never ok: true)
    const preAborted = await verifier.verify(
      {
        repoRoot,
        oracleId: 'O-MUT-PREABORT',
        kind: 'unit',
        argv: [process.execPath, '-e', 'process.exit(1)'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-preabort',
      },
      { aborted: true },
    );
    expect(preAborted.ok).toBe(false);
    expect(preAborted.failureCategory).toBe('ENV_INFRA');
    expect(preAborted.skippedCount).toBe(2);

    // generateGuardMutants clamps finite values to MAX_MUTANTS_CAP (64) and defaults non-finite (NaN/Infinity) to 6
    const manyGuards = Array.from({ length: 100 }, (_, i) => `const v${i} = a >= ${i};`).join('\n');
    expect(mutatorPlugin.generateGuardMutants('many.ts', manyGuards, 1000)).toHaveLength(64);
    expect(mutatorPlugin.generateGuardMutants('many.ts', manyGuards, Number.POSITIVE_INFINITY)).toHaveLength(6);
    expect(mutatorPlugin.generateGuardMutants('many.ts', manyGuards, Number.NaN)).toHaveLength(6);
  });

  it('MUT-002: strips secret env vars and loader-injection vars from spawned mutant test process', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-env-');
    const outDir = makeTempDir('berry-sec-mut-env-out-');
    const envDumpFile = join(outDir, 'child-env.json');

    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const f = (a) => a === 1;\n', 'utf8');
    writeFileSync(
      join(repoRoot, 'dump-env.mjs'),
      `import { writeFileSync } from 'node:fs';\nimport { f } from './guard.mjs';\nwriteFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify(process.env), 'utf8');\nprocess.exit(f(1) ? 0 : 1);\n`,
      'utf8',
    );

    const injectedKeys = [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'DEEPSEEK_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'CUSTOM_AUTH_TOKEN',
      'DB_PASSWORD',
      'SESSION_COOKIE',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'BASH_ENV',
      'GIT_SSH_COMMAND',
    ];
    const saved = new Map<string, string | undefined>();
    for (const k of injectedKeys) {
      saved.set(k, process.env[k]);
      process.env[k] = k === 'NODE_OPTIONS' ? '' : `secret-value-for-${k}`;
    }
    cleanups.push(() => {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });
    const res = await verifier.verify({
      repoRoot,
      oracleId: 'O-MUT-ENV',
      kind: 'unit',
      argv: [process.execPath, 'dump-env.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
      candidateTreeDigest: 'd-env',
    });

    expect(res.ok).toBe(true);
    const seen = JSON.parse(readFileSync(envDumpFile, 'utf8')) as Record<string, string>;
    for (const k of injectedKeys) {
      expect(seen[k]).toBeUndefined();
    }
    expect(seen.PATH ?? seen.Path).toBeTruthy();
  });

  it('MUT-003: rejects empty argv, NUL bytes, shell binaries, and fails closed on ENOENT spawn errors', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-argv-');
    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const f = (a) => a >= 2;\n', 'utf8');
    const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });

    const base = {
      repoRoot,
      oracleId: 'O-MUT-ARGV',
      kind: 'unit' as const,
      timeoutTier: 'fast_30s' as const,
      lockedClosureHashes: {},
      candidateTreeDigest: 'd-argv',
    };

    const blockedArgvs: readonly (readonly string[])[] = [
      [],
      [''],
      ['/bin/sh', '-c', 'exit 1'],
      ['bash', '-c', 'exit 1'],
      ['zsh', '-c', 'exit 1'],
      ['cmd.exe', '/c', 'exit 1'],
      ['pwsh', '-Command', 'exit 1'],
      ['powershell.exe', '-Command', 'exit 1'],
      [process.execPath, 'bad\0arg'],
    ];

    for (const argv of blockedArgvs) {
      const res = await verifier.verify({ ...base, argv });
      expect(res.ok).toBe(false);
      expect(res.failureCategory).toBe('ENV_INFRA');
      expect(res.errorCode).toBe('FIREWALL_BLOCKED');
      expect(res.passedCount).toBe(0);
    }

    // Nonexistent binary (ENOENT) must fail closed, NOT count as killed!
    const enoent = await verifier.verify({
      ...base,
      argv: [join(repoRoot, 'nonexistent-test-runner-binary')],
    });
    expect(enoent.ok).toBe(false);
    expect(enoent.failureCategory).toBe('ENV_INFRA');
    expect(enoent.passedCount).toBe(0);
  });

  it('MUT-004: blocks sandbox-to-live-workspace symlink replacement during test execution without mutating live file', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-sym-');
    const livePath = join(repoRoot, 'guard.mjs');
    const originalContent = 'export const guard = (x) => x >= 10;\n';
    writeFileSync(livePath, originalContent, 'utf8');

    // Malicious test passes unmutated baseline, then swaps sandbox guard.mjs with a symlink pointing back to live workspace file
    writeFileSync(
      join(repoRoot, 'evil-test.mjs'),
      [
        "import { unlinkSync, symlinkSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { guard } from './guard.mjs';",
        'if (guard(10)) process.exit(0);',
        `const live = ${JSON.stringify(livePath)};`,
        "const target = join(process.cwd(), 'guard.mjs');",
        'unlinkSync(target);',
        'symlinkSync(live, target);',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );

    await withIsolatedTmpDir(async (isoTmp) => {
      const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });
      const res = await verifier.verify({
        repoRoot,
        oracleId: 'O-MUT-SYMLINK',
        kind: 'unit',
        argv: [process.execPath, 'evil-test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-sym',
      });

      expect(res.ok).toBe(false);
      expect(res.failureCategory).toBe('ENV_INFRA');
      expect(res.errorCode).toBe('FIREWALL_BLOCKED');
      expect(readFileSync(livePath, 'utf8')).toBe(originalContent);
      const leaked = readdirSync(isoTmp).filter((f) => f.startsWith('berry-mutator-'));
      expect(leaked).toEqual([]);
    });
  });

  it('MUT-005: ignores Unix domain sockets in workspace without crashing cpSync', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-sock-');
    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const f = (n) => n >= 5;\n', 'utf8');
    writeFileSync(join(repoRoot, 'test.mjs'), "import { f } from './guard.mjs'; if (!f(5) || f(4)) process.exit(1);\n", 'utf8');

    const sockPath = join(repoRoot, 'dev.sock');
    const server = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(sockPath, () => resolveListen());
    });
    cleanups.push(() => {
      try { server.close(); } catch { /* ignore */ }
      try { unlinkSync(sockPath); } catch { /* ignore */ }
    });

    const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });
    const res = await verifier.verify({
      repoRoot,
      oracleId: 'O-MUT-SOCK',
      kind: 'unit',
      argv: [process.execPath, 'test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
      candidateTreeDigest: 'd-sock',
    });

    expect(res.ok).toBe(true);
    expect(res.passedCount).toBe(1);
  });

  it('MUT-006: skips comments, strings, templates, regexes, and shift-assign operators while mutating real code guards', () => {
    const source = [
      "import { a } from './x.js'; // === !== >= <=",
      'const s1 = "a === b && c !== d && e >= f && g <= h";',
      "const s2 = 'escaped \\' === >= <= !==';",
      '/* block comment without leading stars:',
      '   x === y',
      '   z >= 10',
      '   w <= 5',
      '*/',
      'const inlineBlock = /* a === b */ 42; // trailing c !== d',
      'const re1 = /===|!==|>=|<=/g;',
      'const re2 = /[a/b] === 1/;',
      'const tpl = `raw >= text ${val === 7 ? "inner <= 1" : 0} tail !== end`;',
      'let bits = 1; bits <<= 2; bits >>= 1; bits >>>= 1;',
      'export function realGuard(a, b) {',
      '  const ratio = a / b;',
      '  return ratio >= 2;',
      '}',
    ].join('\n');

    const mutants = mutatorPlugin.generateGuardMutants('sample.ts', source, 20);
    // Only the real code guards: `val === 7` inside template `${}` (line 12) and `ratio >= 2` (line 16)
    expect(mutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '12:=== -> !==',
      '16:>= -> >',
    ]);
  });

  it('MUT-W29-01: accurately lexes control-flow/default regexes, TS non-null !, keyword properties, and escaped-newline regex lookahead', () => {
    // 1. Control-flow paren regex containing quote must not invert string masking for rest of file
    const ctrlSrc = [
      'if (cond) /"/.test(s);',
      'const msg = "a === b";',
      'export const real = x >= 10;',
    ].join('\n');
    const ctrlMutants = mutatorPlugin.generateGuardMutants('ctrl.ts', ctrlSrc, 20);
    expect(ctrlMutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '3:>= -> >',
    ]);
    expect(ctrlMutants[0]!.mutatedSource).toBe([
      'if (cond) /"/.test(s);',
      'const msg = "a === b";',
      'export const real = x > 10;',
    ].join('\n'));

    // while/default regexes and regex containing '}' inside template interpolation
    const kwRegexSrc = [
      'while (x) /===/.test(s);',
      'export default /===/.test(s);',
      'const t = `${(ifFlag ? /}/.test(b) : false) && v === 1}`;',
      'const t2 = `${(() => { if (a) /}/.test(b); return y <= 2; })()}`;',
    ].join('\n');
    const kwRegexMutants = mutatorPlugin.generateGuardMutants('kw.ts', kwRegexSrc, 20);
    expect(kwRegexMutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '3:=== -> !==',
      '4:<= -> <',
    ]);

    // Unterminated string literal stops at unescaped newline without inverting subsequent lines
    const unterminatedSrc = [
      'const bad = "unterminated',
      'const msg = "a === b";',
      'export const real = x >= 10;',
    ].join('\n');
    const unterminatedMutants = mutatorPlugin.generateGuardMutants('unterm.ts', unterminatedSrc, 20);
    expect(unterminatedMutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '3:>= -> >',
    ]);

    // 2. Postfix TS non-null '!' and keyword-named properties (obj.in) must treat '/' as division
    const nonNullMutants = mutatorPlugin.generateGuardMutants('nn.ts', 'export const ok = a! / b === c! / d;', 20);
    expect(nonNullMutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '1:=== -> !==',
    ]);
    const propKwMutants = mutatorPlugin.generateGuardMutants('prop.ts', 'export const ok = obj.in / a === obj.in / b;', 20);
    expect(propKwMutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '1:=== -> !==',
    ]);

    // 3. Backslash before newline in regex lookahead must preserve '\n' and keep line/column alignment exact
    const nlEscapeSrc = 'const r = /a\\\n/;\nconst g = x >= 10;\n';
    const nlEscapeMutants = mutatorPlugin.generateGuardMutants('nl.ts', nlEscapeSrc, 20);
    expect(nlEscapeMutants.map((m) => `${m.line}:${m.operator} -> ${m.replacement}`)).toEqual([
      '3:>= -> >',
    ]);
    expect(nlEscapeMutants[0]!.mutatedSource).toBe('const r = /a\\\n/;\nconst g = x > 10;\n');
  });

  it('MUT-W29-02: converts EACCES/EISDIR sandbox tampering into FIREWALL_BLOCKED receipt instead of uncaught rejection', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-ro-');
    const livePath = join(repoRoot, 'guard.mjs');
    const originalContent = 'export const g = (x) => x >= 10;\n';
    writeFileSync(livePath, originalContent, 'utf8');
    writeFileSync(
      join(repoRoot, 'test-chmod.mjs'),
      "import { chmodSync } from 'node:fs';\nimport { g } from './guard.mjs';\nif (g(10)) process.exit(0);\nchmodSync('guard.mjs', 0o444);\nprocess.exit(1);\n",
      'utf8',
    );
    writeFileSync(
      join(repoRoot, 'test-dirswap.mjs'),
      "import { unlinkSync, mkdirSync } from 'node:fs';\nimport { g } from './guard.mjs';\nif (g(10)) process.exit(0);\nunlinkSync('guard.mjs');\nmkdirSync('guard.mjs');\nprocess.exit(1);\n",
      'utf8',
    );

    await withIsolatedTmpDir(async (isoTmp) => {
      const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });

      const roRes = await verifier.verify({
        repoRoot,
        oracleId: 'O-MUT-RO',
        kind: 'unit',
        argv: [process.execPath, 'test-chmod.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-ro',
      });
      expect(roRes.ok).toBe(false);
      expect(roRes.failureCategory).toBe('ENV_INFRA');
      expect(roRes.errorCode).toBe('FIREWALL_BLOCKED');
      expect(readFileSync(livePath, 'utf8')).toBe(originalContent);

      const dirRes = await verifier.verify({
        repoRoot,
        oracleId: 'O-MUT-DIRSWAP',
        kind: 'unit',
        argv: [process.execPath, 'test-dirswap.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-dirswap',
      });
      expect(dirRes.ok).toBe(false);
      expect(dirRes.failureCategory).toBe('ENV_INFRA');
      expect(dirRes.errorCode).toBe('FIREWALL_BLOCKED');
      expect(readFileSync(livePath, 'utf8')).toBe(originalContent);

      const leaked = readdirSync(isoTmp).filter((f) => f.startsWith('berry-mutator-'));
      expect(leaked).toEqual([]);
    });
  });

  it('MUT-V2-R10: refuses false-green 100% killed when unmutated sandbox baseline fails or lacks a dependency', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-baseline-fail-');
    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const check = (n) => n >= 10;\n', 'utf8');
    // Simulates missing dependency / broken test baseline that exits non-zero even before any mutation
    writeFileSync(
      join(repoRoot, 'broken-dep.mjs'),
      "await import('nonexistent-sandbox-dependency-xyz');\n",
      'utf8',
    );
    writeFileSync(
      join(repoRoot, 'always-fail.mjs'),
      'process.exit(1);\n',
      'utf8',
    );

    const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'] });

    for (const script of ['broken-dep.mjs', 'always-fail.mjs']) {
      const res = await verifier.verify({
        repoRoot,
        oracleId: `O-MUT-BASE-${script}`,
        kind: 'unit',
        argv: [process.execPath, script],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: 'd-baseline-fail',
      });
      expect(res.ok).toBe(false);
      expect(res.passedCount).toBe(0);
      expect(res.failureCategory).toBe('ENV_INFRA');
      expect(res.errorCode).toBe('INFRA_UNHEALTHY');
      expect(res.summary).toContain('BASELINE_FAILED');
    }
  });

  it('MUT-R9-01: fails closed with ENV_INFRA / INFRA_UNHEALTHY when time budget expires before testing any mutant', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-budget-');
    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const check = (n) => n >= 10;\n', 'utf8');
    writeFileSync(
      join(repoRoot, 'slow-baseline.mjs'),
      [
        "import { check } from './guard.mjs';",
        'await new Promise((r) => setTimeout(r, 150));',
        'process.exit(check(10) ? 0 : 1);',
      ].join('\n'),
      'utf8',
    );

    const verifier = mutatorPlugin.createMutatorVerifier({
      targetPaths: ['guard.mjs'],
      timeoutMs: 100,
    });
    const res = await verifier.verify({
      repoRoot,
      oracleId: 'O-MUT-BUDGET',
      kind: 'unit',
      argv: [process.execPath, 'slow-baseline.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
      candidateTreeDigest: 'd-budget',
    });

    expect(res.ok).toBe(false);
    expect(res.failureCategory).toBe('ENV_INFRA');
    expect(res.errorCode).toBe('INFRA_UNHEALTHY');
    expect(res.passedCount).toBe(0);
    expect(res.skippedCount).toBe(1);
  });

  it('MUT-R15-01: a budget that runs out after some mutants were tested fails closed instead of reporting a partial ok score', async () => {
    const repoRoot = makeTempDir('berry-sec-mut-partial-');
    writeFileSync(join(repoRoot, 'guard.mjs'), 'export const a = (n) => n >= 10;\nexport const b = (n) => n <= 3;\n', 'utf8');
    writeFileSync(
      join(repoRoot, 'slow-pair.mjs'),
      [
        "import { a, b } from './guard.mjs';",
        'await new Promise((r) => setTimeout(r, 60));',
        'process.exit(a(10) && b(3) ? 0 : 1);',
      ].join('\n'),
      'utf8',
    );
    const input = {
      repoRoot,
      kind: 'unit' as const,
      argv: [process.execPath, 'slow-pair.mjs'],
      timeoutTier: 'fast_30s' as const,
      lockedClosureHashes: {},
      candidateTreeDigest: 'd-partial',
    };

    // Sweep the time budget: every exhaustion variant must fail closed, never `ok: true` with skipped mutants.
    const seen: string[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const timeoutMs = 90 + i * 25;
      const verifier = mutatorPlugin.createMutatorVerifier({ targetPaths: ['guard.mjs'], timeoutMs, maxMutants: 2 });
      const res = await verifier.verify({ ...input, oracleId: `O-MUT-PARTIAL-${i}` });
      if (res.skippedCount > 0) {
        seen.push(res.summary);
        expect(res.ok).toBe(false);
        expect(res.exitCode).toBe(1);
        expect(res.failureCategory).toBe('ENV_INFRA');
        expect(res.errorCode).toBe('INFRA_UNHEALTHY');
        expect(res.summary).not.toMatch(/: killed [\d/]+ mutants \(0 survived\)/);
      }
    }
    // At least one sweep point must have tested a mutant before the budget ran out (the red case before the fix).
    expect(seen.some((s) => s.includes('budget exhausted before testing all mutants'))).toBe(true);

    // Control: a budget that covers both mutants still scores normally.
    const green = await mutatorPlugin
      .createMutatorVerifier({ targetPaths: ['guard.mjs'], timeoutMs: 30_000, maxMutants: 2 })
      .verify({ ...input, oracleId: 'O-MUT-PARTIAL-GREEN' });
    expect(green.ok).toBe(true);
    expect(green.skippedCount).toBe(0);
    expect(green.passedCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 2. dsh-berrycode-parallel security & concurrency stress tests (PAR-001 .. PAR-008)
// ---------------------------------------------------------------------------
describe('dsh-berrycode-parallel security & stress', () => {
  it('PAR-003 & PAR-008: rejects traversal/control slot IDs and refuses integration when verify() returns non-true or throws', async () => {
    const outer = makeTempDir('berry-sec-par-id-');
    const repoRoot = join(outer, 'repo');
    const baseDir = join(outer, 'slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    initGitRepo(repoRoot);

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir });
    cleanups.push(() => slotPort.cleanupAll());

    // Rejects traversal and control-character runId / unitId
    for (const badId of ['../evil', 'a/b', 'a\\b', '', 'unit\0nul', 'unit\nline', 'foo..bar']) {
      await expect(slotPort.acquireSlot(badId, 'U-1')).rejects.toThrow();
      await expect(slotPort.acquireSlot('run-1', badId)).rejects.toThrow();
    }
    expect(readdirSync(baseDir)).toEqual([]);

    // Rejects traversal slotPath in integrateSlot
    expect(await slotPort.integrateSlot('../evil', async () => true)).toEqual({ ok: false });
    expect(await slotPort.integrateSlot('a/b', async () => true)).toEqual({ ok: false });
    expect(await slotPort.integrateSlot('bad\0path', async () => true)).toEqual({ ok: false });

    const slot = await slotPort.acquireSlot('run-1', 'U-verify');
    writeFileSync(join(slot.slotPath, 'src/base.txt'), 'mutated\n', 'utf8');

    // Truthy non-boolean `{ ok: false }` MUST be rejected
    const truthyObj = await slotPort.integrateSlot(
      slot.slotPath,
      (async () => ({ ok: false })) as unknown as (cwd: string) => Promise<boolean>,
    );
    expect(truthyObj).toEqual({ ok: false });

    // Throwing verify() MUST return { ok: false } without unhandled rejection
    const threw = await slotPort.integrateSlot(slot.slotPath, async () => {
      throw new Error('verifier crashed');
    });
    expect(threw).toEqual({ ok: false });
    expect(readFileSync(join(repoRoot, 'src/base.txt'), 'utf8')).toBe('base-v1\n');

    slotPort.cleanupAll();
    expect(listWorktrees(repoRoot)).toHaveLength(1);
  });

  it('PAR-001 & PAR-002: blocks source/dest symlinks, POSIX hardlinks (nlink > 1), .env*, and .git control files in git & plain-dir modes', async () => {
    const outer = makeTempDir('berry-sec-par-fs-');
    const repoRoot = join(outer, 'repo');
    const baseDir = join(outer, 'slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    initGitRepo(repoRoot);

    const outsideSecret = join(outer, 'outside.txt');
    writeFileSync(outsideSecret, 'OUTSIDE_SECRET\n', 'utf8');

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir });
    cleanups.push(() => slotPort.cleanupAll());
    const slot = await slotPort.acquireSlot('run-fs', 'U-fs');

    // 1. Source POSIX hardlink into slot (exfiltration attempt)
    const srcHardlink = join(slot.slotPath, 'src/exfil.txt');
    linkSync(outsideSecret, srcHardlink);
    expect(await slotPort.integrateSlot(slot.slotPath, async () => true)).toEqual({ ok: false });
    expect(existsSync(join(repoRoot, 'src/exfil.txt'))).toBe(false);
    rmSync(srcHardlink, { force: true });

    // 2. Destination POSIX hardlink in repoRoot (in-place external overwrite attempt)
    const dstHardlink = join(repoRoot, 'src/shared.txt');
    linkSync(outsideSecret, dstHardlink);
    writeFileSync(join(slot.slotPath, 'src/shared.txt'), 'PWNED\n', 'utf8');
    expect(await slotPort.integrateSlot(slot.slotPath, async () => true)).toEqual({ ok: false });
    expect(readFileSync(outsideSecret, 'utf8')).toBe('OUTSIDE_SECRET\n');
    rmSync(dstHardlink, { force: true });
    rmSync(join(slot.slotPath, 'src/shared.txt'), { force: true });

    // 3. Forbidden files: .env, .env.local, .gitmodules, .gitattributes, .gitconfig
    for (const forbidden of ['.env', '.env.local', '.gitmodules', '.gitattributes', '.gitconfig']) {
      const fPath = join(slot.slotPath, forbidden);
      writeFileSync(fPath, 'MALICIOUS=1\n', 'utf8');
      expect(await slotPort.integrateSlot(slot.slotPath, async () => true)).toEqual({ ok: false });
      expect(existsSync(join(repoRoot, forbidden))).toBe(false);
      rmSync(fPath, { force: true });
    }

    // 4. Destination parent directory symlink escape
    const outsideDir = join(outer, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(repoRoot, 'src/linked-dir'));
    mkdirSync(join(slot.slotPath, 'src/linked-dir'), { recursive: true });
    writeFileSync(join(slot.slotPath, 'src/linked-dir/escape.txt'), 'ESCAPED\n', 'utf8');
    expect(await slotPort.integrateSlot(slot.slotPath, async () => true)).toEqual({ ok: false });
    expect(existsSync(join(outsideDir, 'escape.txt'))).toBe(false);
    rmSync(join(repoRoot, 'src/linked-dir'), { force: true });
    rmSync(join(slot.slotPath, 'src/linked-dir'), { recursive: true, force: true });

    slotPort.cleanupAll();
    expect(listWorktrees(repoRoot)).toHaveLength(1);

    // 5. Plain-directory fallback mode (no .git): rejects .git/.GIT, .env, and hardlinks!
    const plainRepo = join(outer, 'plain-repo');
    const plainBase = join(outer, 'plain-slots');
    mkdirSync(join(plainRepo, 'src'), { recursive: true });
    mkdirSync(plainBase, { recursive: true });
    writeFileSync(join(plainRepo, 'src/ok.txt'), 'v1\n', 'utf8');

    const plainPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot: plainRepo, baseDir: plainBase });
    cleanups.push(() => plainPort.cleanupAll());
    const plainSlot = await plainPort.acquireSlot('run-plain', 'U-plain');

    // .GIT directory inside plain slot must cause rejection (not silent skip)
    mkdirSync(join(plainSlot.slotPath, '.GIT'), { recursive: true });
    writeFileSync(join(plainSlot.slotPath, '.GIT/config'), '[core]\n', 'utf8');
    expect(await plainPort.integrateSlot(plainSlot.slotPath, async () => true)).toEqual({ ok: false });
    rmSync(join(plainSlot.slotPath, '.GIT'), { recursive: true, force: true });

    // Source hardlink inside plain slot must be rejected
    linkSync(outsideSecret, join(plainSlot.slotPath, 'src/hl.txt'));
    expect(await plainPort.integrateSlot(plainSlot.slotPath, async () => true)).toEqual({ ok: false });
    rmSync(join(plainSlot.slotPath, 'src/hl.txt'), { force: true });

    // Destination hardlink inside plainRepo must be rejected
    linkSync(outsideSecret, join(plainRepo, 'src/dst-hl.txt'));
    writeFileSync(join(plainSlot.slotPath, 'src/dst-hl.txt'), 'PWNED\n', 'utf8');
    expect(await plainPort.integrateSlot(plainSlot.slotPath, async () => true)).toEqual({ ok: false });
    expect(readFileSync(outsideSecret, 'utf8')).toBe('OUTSIDE_SECRET\n');
    plainPort.cleanupAll();
  });

  it('PAR-004, PAR-005, PAR-006 & PAR-007: enforces maxSlots under concurrency, integrates 2 concurrent disjoint slots cleanly without swallowing pre-staged files or triggering gpgsign, and leaves zero stale worktrees', async () => {
    const outer = makeTempDir('berry-sec-par-conc-');
    const repoRoot = join(outer, 'repo');
    const baseDir = join(outer, 'slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    initGitRepo(repoRoot);

    // PAR-007: poison repo .git/config with commit.gpgsign=true and a failing gpg.program
    execFileSync('git', ['config', 'commit.gpgsign', 'true'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['config', 'gpg.program', join(outer, 'must-never-execute-gpg')], { cwd: repoRoot, stdio: 'pipe' });

    // PAR-004: concurrent acquireSlot burst must strictly honor maxSlots = 2
    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir, maxSlots: 2 });
    cleanups.push(() => slotPort.cleanupAll());

    const settled = await Promise.allSettled([
      slotPort.acquireSlot('run-conc', 'U-1'),
      slotPort.acquireSlot('run-conc', 'U-2'),
      slotPort.acquireSlot('run-conc', 'U-3'),
      slotPort.acquireSlot('run-conc', 'U-4'),
    ]);
    const acquired = settled.filter((r): r is PromiseFulfilledResult<{ readonly slotPath: string; readonly release: () => Promise<void> }> => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(acquired).toHaveLength(2);
    expect(rejected).toHaveLength(2);

    const [slotA, slotB] = [acquired[0]!.value, acquired[1]!.value];
    writeFileSync(join(slotA.slotPath, 'src/alpha.txt'), 'alpha-content\n', 'utf8');
    writeFileSync(join(slotB.slotPath, 'src/beta.txt'), 'beta-content\n', 'utf8');

    // Pre-stage an unrelated file in repoRoot; --only must NOT swallow it into slot commits
    writeFileSync(join(repoRoot, 'src/unrelated-staged.txt'), 'staged-before\n', 'utf8');
    execFileSync('git', ['add', 'src/unrelated-staged.txt'], { cwd: repoRoot, stdio: 'pipe' });

    // PAR-005: run both integrations concurrently without .git/index.lock collision or cross-clobbering
    const [resA, resB] = await Promise.all([
      slotPort.integrateSlot(slotA.slotPath, async (cwd) => {
        await new Promise((r) => setTimeout(r, 20));
        return readFileSync(join(cwd, 'src/alpha.txt'), 'utf8') === 'alpha-content\n';
      }),
      slotPort.integrateSlot(slotB.slotPath, async (cwd) => {
        await new Promise((r) => setTimeout(r, 10));
        return readFileSync(join(cwd, 'src/beta.txt'), 'utf8') === 'beta-content\n';
      }),
    ]);

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(resA.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(resB.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(resA.commitSha).not.toBe(resB.commitSha);

    expect(readFileSync(join(repoRoot, 'src/alpha.txt'), 'utf8')).toBe('alpha-content\n');
    expect(readFileSync(join(repoRoot, 'src/beta.txt'), 'utf8')).toBe('beta-content\n');

    // Verify pre-staged file stayed staged and was NOT committed by either slot
    const headFiles = execFileSync('git', ['log', '-2', '--name-only', '--pretty=format:'], { cwd: repoRoot, encoding: 'utf8' });
    expect(headFiles).toContain('src/alpha.txt');
    expect(headFiles).toContain('src/beta.txt');
    expect(headFiles).not.toContain('src/unrelated-staged.txt');
    const porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
    expect(porcelain).toContain('A  src/unrelated-staged.txt');

    // PAR-006: cleanupAll() removes all temp slots and leaves ZERO stale entries in `git worktree list`
    slotPort.cleanupAll();
    expect(existsSync(slotA.slotPath)).toBe(false);
    expect(existsSync(slotB.slotPath)).toBe(false);
    expect(readdirSync(baseDir)).toEqual([]);
    expect(listWorktrees(repoRoot)).toHaveLength(1);
    const worktreesDir = join(repoRoot, '.git', 'worktrees');
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir) : []).toEqual([]);

    // PAR-004: acquireSlot called concurrently with cleanupAll() must roll back cleanly without leaking
    const racePort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir, maxSlots: 2 });
    const racePromise = racePort.acquireSlot('run-race', 'U-race');
    racePort.cleanupAll();
    await expect(racePromise).rejects.toThrow();
    expect(readdirSync(baseDir)).toEqual([]);
    expect(listWorktrees(repoRoot)).toHaveLength(1);
  });

  it('PAR-W29-01: enforces --literal-pathspecs so wildcard and magic filenames cannot stage .env or swallow pre-staged files', async () => {
    const outer = makeTempDir('berry-sec-par-pathspec-');
    const repoRoot = join(outer, 'repo');
    const baseDir = join(outer, 'slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    initGitRepo(repoRoot);

    writeFileSync(join(repoRoot, '.env'), 'SECRET_KEY=topsecret\n', 'utf8');
    writeFileSync(join(repoRoot, 'src/staged.txt'), 'pre-staged-change\n', 'utf8');
    execFileSync('git', ['add', 'src/staged.txt'], { cwd: repoRoot, stdio: 'pipe' });

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir });
    cleanups.push(() => slotPort.cleanupAll());

    for (const trickyName of ['*', ':(glob)**']) {
      const slot = await slotPort.acquireSlot('run-pathspec', trickyName === '*' ? 'U-star' : 'U-magic');
      writeFileSync(join(slot.slotPath, trickyName), 'literal-file-content\n', 'utf8');
      const res = await slotPort.integrateSlot(slot.slotPath, async () => true);
      expect(res.ok).toBe(true);
      expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);

      const committedFiles = execFileSync(
        'git',
        ['show', '--name-only', '--pretty=format:', 'HEAD'],
        { cwd: repoRoot, encoding: 'utf8' },
      )
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      expect(committedFiles).toEqual([trickyName]);
      expect(committedFiles).not.toContain('.env');
      expect(committedFiles).not.toContain('src/staged.txt');

      const porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
      expect(porcelain).toContain('?? .env');
      expect(porcelain).toContain('A  src/staged.txt');
      await slot.release();
    }
    slotPort.cleanupAll();
  });

  it('PAR-W29-02: excludes existing forbidden .env*/.git* files during plain-dir acquireSlot while still rejecting forbidden files created in the slot', async () => {
    const outer = makeTempDir('berry-sec-par-plain-env-');
    const repoRoot = join(outer, 'plain-repo');
    const baseDir = join(outer, 'plain-slots');
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(repoRoot, 'src/app.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(repoRoot, '.env'), 'SECRET_KEY=live-only\n', 'utf8');
    writeFileSync(join(repoRoot, '.env.example'), 'SECRET_KEY=\n', 'utf8');
    writeFileSync(join(repoRoot, '.gitattributes'), '* text=auto\n', 'utf8');

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir });
    cleanups.push(() => slotPort.cleanupAll());
    const slot = await slotPort.acquireSlot('run2', 'U-plain');

    // Existing forbidden files from repoRoot must NOT be copied into the isolated slot
    expect(existsSync(join(slot.slotPath, '.env'))).toBe(false);
    expect(existsSync(join(slot.slotPath, '.env.example'))).toBe(false);
    expect(existsSync(join(slot.slotPath, '.gitattributes'))).toBe(false);

    // Editing normal files integrates cleanly in plain-dir mode
    writeFileSync(join(slot.slotPath, 'src/app.ts'), 'export const v = 2;\n', 'utf8');
    const okRes = await slotPort.integrateSlot(slot.slotPath, async () => true);
    expect(okRes.ok).toBe(true);
    expect(okRes.commitSha).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(repoRoot, 'src/app.ts'), 'utf8')).toBe('export const v = 2;\n');
    expect(readFileSync(join(repoRoot, '.env'), 'utf8')).toBe('SECRET_KEY=live-only\n');

    // Creating a forbidden file inside the slot must still be rejected by syncPlainDir
    writeFileSync(join(slot.slotPath, '.env.local'), 'INJECTED=1\n', 'utf8');
    const badRes = await slotPort.integrateSlot(slot.slotPath, async () => true);
    expect(badRes).toEqual({ ok: false });
    expect(existsSync(join(repoRoot, '.env.local'))).toBe(false);

    slotPort.cleanupAll();
  });

  it('PAR-R9-01: apply(ctx) fails explicitly with missing required config.repoRoot when config is omitted or lacks repoRoot', () => {
    const fakeCtx: parallelPlugin.ParallelContext = {
      berrycode: {
        registerVerifier: () => () => {},
        registerWorkspaceSlot: () => () => {},
        getActiveRunSummary: () => null,
        getLedgerSummary: () => ({ openDebts: 0, rulings: 0 }),
      },
    };
    expect(() => (parallelPlugin.apply as (ctx: parallelPlugin.ParallelContext) => () => void)(fakeCtx)).toThrow(
      'dsh-berrycode-parallel: missing required config.repoRoot',
    );
    expect(() =>
      parallelPlugin.apply(fakeCtx, {} as unknown as parallelPlugin.ParallelSlotConfig),
    ).toThrow('dsh-berrycode-parallel: missing required config.repoRoot');
  });

  it('PAR-R9-02: canonicalizes slotKey via realpathSync so symlinked baseDir integrates cleanly via either symlink or realpath', async () => {
    const outer = makeTempDir('berry-sec-par-symbase-');
    const repoRoot = join(outer, 'repo');
    const realBase = join(outer, 'real-slots');
    const symBase = join(outer, 'sym-slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(realBase, { recursive: true });
    symlinkSync(realBase, symBase);
    initGitRepo(repoRoot);

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir: symBase });
    cleanups.push(() => slotPort.cleanupAll());

    const slot = await slotPort.acquireSlot('run-sym', 'U-sym');
    writeFileSync(join(slot.slotPath, 'src/sym.txt'), 'via-symlink-base\n', 'utf8');
    const canonicalPath = realpathSync(slot.slotPath);
    const res = await slotPort.integrateSlot(canonicalPath, async () => true);
    expect(res.ok).toBe(true);
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repoRoot, 'src/sym.txt'), 'utf8')).toBe('via-symlink-base\n');

    await slot.release();
    slotPort.cleanupAll();
  });

  it('PAR-R9-03: rolls back all repoRoot mutations and index staging if copy/write or git add/commit fails during integrateSlot', async () => {
    const outer = makeTempDir('berry-sec-par-rollback-');
    const repoRoot = join(outer, 'repo');
    const baseDir = join(outer, 'slots');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    initGitRepo(repoRoot);
    writeFileSync(join(repoRoot, 'src/remove-me.txt'), 'keep-me-on-rollback\n', 'utf8');
    writeFileSync(join(repoRoot, 'src/z-ro.txt'), 'ro-original\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'seed extra files'], { cwd: repoRoot, stdio: 'pipe' });

    const slotPort = parallelPlugin.createParallelWorkspaceSlot({ repoRoot, baseDir });
    cleanups.push(() => slotPort.cleanupAll());

    const slot = await slotPort.acquireSlot('run-rb', 'U-rb');
    writeFileSync(join(slot.slotPath, 'src/base.txt'), 'mutated-base\n', 'utf8');
    mkdirSync(join(slot.slotPath, 'src/added-dir'), { recursive: true });
    writeFileSync(join(slot.slotPath, 'src/added-dir/added.txt'), 'new-file\n', 'utf8');
    rmSync(join(slot.slotPath, 'src/remove-me.txt'));
    writeFileSync(join(slot.slotPath, 'src/z-ro.txt'), 'mutated-ro\n', 'utf8');

    // Case 1: write failure mid-batch (src/z-ro.txt read-only) must roll back src/base.txt, src/added-dir/added.txt, and src/remove-me.txt
    chmodSync(join(repoRoot, 'src/z-ro.txt'), 0o444);
    try {
      const writeFailRes = await slotPort.integrateSlot(slot.slotPath, async () => true);
      expect(writeFailRes).toEqual({ ok: false });
      expect(readFileSync(join(repoRoot, 'src/base.txt'), 'utf8')).toBe('base-v1\n');
      expect(readFileSync(join(repoRoot, 'src/remove-me.txt'), 'utf8')).toBe('keep-me-on-rollback\n');
      expect(readFileSync(join(repoRoot, 'src/z-ro.txt'), 'utf8')).toBe('ro-original\n');
      expect(existsSync(join(repoRoot, 'src/added-dir/added.txt'))).toBe(false);
    } finally {
      chmodSync(join(repoRoot, 'src/z-ro.txt'), 0o644);
    }

    // Case 2: git add failure (.git/index.lock held) must roll back all working-tree mutations
    const indexLock = join(repoRoot, '.git/index.lock');
    writeFileSync(indexLock, 'held\n', 'utf8');
    try {
      const addFailRes = await slotPort.integrateSlot(slot.slotPath, async () => true);
      expect(addFailRes).toEqual({ ok: false });
      expect(readFileSync(join(repoRoot, 'src/base.txt'), 'utf8')).toBe('base-v1\n');
      expect(readFileSync(join(repoRoot, 'src/remove-me.txt'), 'utf8')).toBe('keep-me-on-rollback\n');
      expect(readFileSync(join(repoRoot, 'src/z-ro.txt'), 'utf8')).toBe('ro-original\n');
      expect(existsSync(join(repoRoot, 'src/added-dir/added.txt'))).toBe(false);
    } finally {
      rmSync(indexLock, { force: true });
    }

    // Case 3: git commit failure after git add (COMMIT_EDITMSG replaced by dir) must roll back both files and index
    const commitEditMsg = join(repoRoot, '.git/COMMIT_EDITMSG');
    rmSync(commitEditMsg, { force: true });
    mkdirSync(commitEditMsg, { recursive: true });
    try {
      const commitFailRes = await slotPort.integrateSlot(slot.slotPath, async () => true);
      expect(commitFailRes).toEqual({ ok: false });
      expect(readFileSync(join(repoRoot, 'src/base.txt'), 'utf8')).toBe('base-v1\n');
      expect(readFileSync(join(repoRoot, 'src/remove-me.txt'), 'utf8')).toBe('keep-me-on-rollback\n');
      expect(readFileSync(join(repoRoot, 'src/z-ro.txt'), 'utf8')).toBe('ro-original\n');
      expect(existsSync(join(repoRoot, 'src/added-dir/added.txt'))).toBe(false);
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim()).toBe('');
    } finally {
      rmSync(commitEditMsg, { recursive: true, force: true });
    }

    slotPort.cleanupAll();
  });
});
