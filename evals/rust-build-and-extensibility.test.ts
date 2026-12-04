import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  BerrycodeAnalyzerExt,
  BerrycodeGuardExt,
  BerrycodeVerifierExt,
  WorkspaceSlotPort,
} from '../packages/core/src/index.js';
import {
  apply as applyHost,
  HMR_RETAINER_SYMBOL,
  name as pluginName,
  type DshCommandsService,
  type DshContext,
  type DshPreExecuteDecision,
  type DshSystemPromptService,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolGuardDecision,
  type DshToolResult,
  type HmrRetainedBucket,
} from '../packages/dsh-host/src/index.js';
import {
  augmentWithMachineReport,
  computeTestClosureHashes,
  detectNativeAnalyzers,
  parseMachineReport,
  runDiffGuard,
  runNativeAnalyzers,
  runOracleInPlace,
  validateOracleArgv,
  verifyTestClosureHashes,
} from '../packages/engines/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type PreExecuteListener = (
  exec: DshToolExecution,
  next?: () => DshPreExecuteDecision | Promise<DshPreExecuteDecision>,
) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

const tempDirs: string[] = [];
const hostCleanups: Array<() => void> = [];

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

function computeSourceTreeDigest(repoRoot: string, ignoreDirs: ReadonlySet<string>): string {
  const absRoot = realpathSync(repoRoot);
  const hash = createHash('sha256');
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git' || entry.name === 'node_modules' || ignoreDirs.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(absRoot, abs).replace(/\\/g, '/');
        hash.update(rel).update('\0').update(readFileSync(abs)).update('\n');
      }
    }
  };
  walk(absRoot);
  return hash.digest('hex');
}

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function createTempGitRepo(initialFiles: Readonly<Record<string, string>>): {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
} {
  const root = makeTempDir('berry-ext-e2e-');
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const git = (args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Ext Eval']);
  git(['config', 'user.email', 'eval@berrycode.local']);
  writeFiles(repoRoot, initialFiles);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial fixture']);
  return { root, repoRoot, dshHome };
}

function createMockHostCtx() {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
  const provided = new Map<string, unknown>();
  let tokenSeq = 0;

  const systemPrompt: DshSystemPromptService = {
    context: () => () => {},
  };

  const commands: DshCommandsService = {
    register: (def) => {
      registeredCommands.set(def.name, def);
      return () => {
        registeredCommands.delete(def.name);
      };
    },
  };

  const tools = {
    register: (def: DshToolDefinition) => {
      registeredTools.set(def.name, def);
      return () => {
        registeredTools.delete(def.name);
      };
    },
    guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
      toolGuards.push(fn);
      return () => {
        const idx = toolGuards.indexOf(fn);
        if (idx >= 0) toolGuards.splice(idx, 1);
      };
    },
    get: (toolName: string) => registeredTools.get(toolName),
  };

  const agents = {
    get: () => undefined,
    list: () => [],
    bySession: () => undefined,
  };

  const sessionProjections = {
    register: () => () => {},
    appendPluginRecord: () => {},
  };

  const services: Record<string, unknown> = {
    agents,
    tools,
    systemPrompt,
    commands,
    sessionProjections,
  };

  const ctx = {
    agents,
    tools,
    systemPrompt,
    commands,
    sessionProjections,
    get: <T = unknown>(svcName: string): T | undefined => services[svcName] as T | undefined,
    provide: (svcName: string, value?: unknown) => {
      services[svcName] = value;
      provided.set(svcName, value);
    },
    inject: (deps: readonly string[], callback: (subCtx: DshContext) => void | Promise<void>) => {
      if (deps.every((d) => d in services)) {
        void callback(ctx);
      }
      return () => {};
    },
    on: (event: string, listener: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
      const list = eventListeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(listener);
      else list.push(listener);
      eventListeners.set(event, list);
      return () => {
        const cur = eventListeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectCleanups.indexOf(cleanup);
          if (idx >= 0) effectCleanups.splice(idx, 1);
          cleanup();
        }
      };
    },
  } as unknown as DshContext;

  const runCommand = async (name: string, args: string, sessionId: string, workspaceRoot: string): Promise<string> => {
    const def = registeredCommands.get(name);
    if (!def) throw new Error(`Command not registered: ${name}`);
    const out = await def.execute({ sessionId, workspaceRoot, args }, args);
    return typeof out === 'string' ? out : '';
  };

  const callBerryTool = async (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    sessionId: string,
    workspaceRoot: string,
  ): Promise<DshToolResult> => {
    const def = registeredTools.get(toolName);
    if (!def) throw new Error(`Tool not registered: ${toolName}`);
    const exec: DshToolExecution = {
      token: `tok-${++tokenSeq}`,
      name: toolName,
      arguments: args,
      sessionId,
      cwd: workspaceRoot,
    };
    return def.execute(args, exec);
  };

  const runPreExecute = async (exec: DshToolExecution): Promise<DshPreExecuteDecision> => {
    const listeners = [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[];
    let idx = 0;
    const next = async (): Promise<DshPreExecuteDecision> => {
      const fn = listeners[idx++];
      if (!fn) return undefined;
      return fn(exec, next);
    };
    return next();
  };

  const dispose = (): void => {
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    resetRetainedPluginBucket();
  };

  hostCleanups.push(dispose);
  return { ctx, provided, registeredTools, registeredCommands, runCommand, callBerryTool, runPreExecute, dispose };
}

afterEach(() => {
  while (hostCleanups.length > 0) {
    hostCleanups.pop()?.();
  }
  resetRetainedPluginBucket();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Rust/Cargo Ecosystem, Build-Before-Test Pipeline & 4-Hook BerrycodeService Extensibility', () => {
  it('Scenario 1: Rust/Cargo Ecosystem Integration (cargo-clippy detection, cargo-json oracle parsing & #[ignore] vs legitimate attributes)', async () => {
    const cargoRepo = makeTempDir('berry-rust-cargo-');
    writeFiles(cargoRepo, {
      'Cargo.toml': [
        '[package]',
        'name = "berry_calc"',
        'version = "0.1.0"',
        'edition = "2021"',
        '',
      ].join('\n'),
      'README.md': '# berry_calc\n',
      'src/lib.rs': [
        '#[derive(Debug, Clone, PartialEq, Eq)]',
        'pub struct CalcOutput {',
        '    pub total: i64,',
        '}',
        '',
        'pub fn add(a: i64, b: i64) -> CalcOutput {',
        '    CalcOutput { total: a + b }',
        '}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '',
        '    #[test]',
        '    fn adds_numbers() {',
        '        assert_eq!(add(2, 3), CalcOutput { total: 5 });',
        '    }',
        '}',
        '',
      ].join('\n'),
      'tests/integration.rs': [
        'use berry_calc::{add, CalcOutput};',
        '',
        '#[test]',
        'fn integration_add() {',
        '    assert_eq!(add(10, 15), CalcOutput { total: 25 });',
        '}',
        '',
      ].join('\n'),
    });

    // 1) detectNativeAnalyzers detects cargo-clippy when hasBinary('cargo') is true and .rs files changed
    const detected = detectNativeAnalyzers(cargoRepo, ['src/lib.rs'], {
      hasBinary: (name) => name === 'cargo',
    });
    expect(detected).toContainEqual({
      name: 'cargo-clippy',
      command: 'cargo',
      args: ['clippy', '--message-format=short'],
    });

    // Negative checks: missing cargo binary OR non-.rs changed path must NOT trigger cargo-clippy
    expect(detectNativeAnalyzers(cargoRepo, ['src/lib.rs'], { hasBinary: () => false })).toEqual([]);
    expect(
      detectNativeAnalyzers(cargoRepo, ['README.md'], { hasBinary: (name) => name === 'cargo' }),
    ).toEqual([]);
    // All-mode (empty changedPaths) detects cargo-clippy when Cargo.toml & cargo binary exist
    expect(
      detectNativeAnalyzers(cargoRepo, [], { hasBinary: (name) => name === 'cargo' }).map((s) => s.name),
    ).toContain('cargo-clippy');

    // Verify runNativeAnalyzers executes cargo-clippy spec and parses short-format diagnostics
    const clippyReport = await runNativeAnalyzers(cargoRepo, ['src/lib.rs'], {
      hasBinary: (name) => name === 'cargo',
      execCommand: async (input) => {
        expect(input.command).toBe('cargo');
        expect(input.args).toEqual(['clippy', '--message-format=short']);
        return {
          exitCode: 101,
          stdout: '',
          stderr: [
            'src/lib.rs:7:5: error[E0308]: mismatched types',
            'src/lib.rs:2:1: warning: unused struct field',
          ].join('\n'),
        };
      },
    });
    expect(clippyReport.ok).toBe(false);
    expect(clippyReport.analyzersRun).toContain('cargo-clippy');
    expect(clippyReport.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          analyzer: 'cargo-clippy',
          severity: 'error',
          path: 'src/lib.rs',
          line: 7,
        }),
        expect.objectContaining({
          analyzer: 'cargo-clippy',
          severity: 'warn',
          path: 'src/lib.rs',
          line: 2,
        }),
      ]),
    );

    // 2) validateOracleArgv & augmentWithMachineReport for Cargo
    expect(validateOracleArgv(['cargo', 'test', '--quiet'])).toEqual({
      ok: true,
      framework: 'cargo',
    });
    expect(validateOracleArgv(['cargo', 'run'])).toMatchObject({
      ok: false,
      errorCode: 'FIREWALL_BLOCKED',
    });
    expect(validateOracleArgv(['cargo', 'test', '--passWithNoTests'])).toMatchObject({
      ok: false,
      errorCode: 'FIREWALL_BLOCKED',
    });

    const reportDir = makeTempDir('berry-cargo-report-');
    const aug = augmentWithMachineReport(['cargo', 'test', '--quiet'], 'cargo', reportDir);
    expect(aug).toEqual({
      argv: ['cargo', 'test', '--quiet', '--message-format=json'],
      framework: 'cargo',
      reportFile: null,
      reportFormat: 'cargo-json',
    });
    // Preserves `--` separator ordering and avoids duplicating `--message-format`
    const augBeforeDash = augmentWithMachineReport(['cargo', 'test', '--', '--nocapture'], 'cargo', reportDir);
    expect(augBeforeDash.argv).toEqual(['cargo', 'test', '--message-format=json', '--', '--nocapture']);
    const augIdempotent = augmentWithMachineReport(aug.argv, 'cargo', reportDir);
    expect(augIdempotent.argv).toEqual(['cargo', 'test', '--quiet', '--message-format=json']);

    // 3) parseMachineReport("cargo-json", ...) extracts exact { passed, failed, skipped }
    const mixedCargoJson = [
      JSON.stringify({ reason: 'compiler-artifact', package_id: 'berry_calc 0.1.0' }),
      JSON.stringify({ type: 'suite', event: 'started', test_count: 4 }),
      JSON.stringify({ type: 'test', event: 'started', name: 'tests::adds_numbers' }),
      JSON.stringify({ type: 'test', event: 'ok', name: 'tests::adds_numbers' }),
      JSON.stringify({ type: 'test', event: 'ok', name: 'integration_add' }),
      JSON.stringify({ type: 'test', event: 'failed', name: 'integration_overflow' }),
      JSON.stringify({ type: 'test', event: 'ignored', name: 'integration_slow' }),
      JSON.stringify({ type: 'suite', event: 'failed', passed: 2, failed: 1, ignored: 1 }),
    ].join('\n');
    expect(parseMachineReport('cargo-json', mixedCargoJson)).toEqual({
      passed: 2,
      failed: 1,
      skipped: 1,
    });

    const zeroPassCargoOutput = [
      JSON.stringify({ reason: 'compiler-artifact', package_id: 'berry_calc 0.1.0' }),
      JSON.stringify({ type: 'suite', event: 'started', test_count: 0 }),
      JSON.stringify({ type: 'suite', event: 'ok', passed: 0, failed: 0, ignored: 0 }),
      'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
    ].join('\n');
    expect(parseMachineReport('cargo-json', zeroPassCargoOutput)).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
    });

    // End-to-end runOracleInPlace verification using a local cargo shim on PATH (isolated via opts.env)
    // Proves: closure locks Cargo.toml + tests/integration.rs, --message-format=json is injected,
    // 0-pass JSON yields ZERO_TESTS_EXECUTED, ignored test JSON is rejected as ORACLE_FAILED, and passing JSON succeeds.
    const shimBinDir = makeTempDir('berry-cargo-shim-');
    const cargoShimPath = join(shimBinDir, 'cargo');
    writeFileSync(
      cargoShimPath,
      [
        `#!${process.execPath}`,
        `const args = process.argv.slice(2);`,
        `if (!args.includes('--message-format=json')) {`,
        `  process.stderr.write('missing --message-format=json in argv: ' + JSON.stringify(args) + '\\n');`,
        `  process.exit(2);`,
        `}`,
        `const mode = process.env.CARGO_SHIM_MODE || 'pass';`,
        `if (mode === 'zero') {`,
        `  console.log(JSON.stringify({ reason: 'compiler-artifact', package_id: 'berry_calc 0.1.0' }));`,
        `  console.log(JSON.stringify({ type: 'suite', event: 'started', test_count: 0 }));`,
        `  console.log(JSON.stringify({ type: 'suite', event: 'ok', passed: 0, failed: 0, ignored: 0 }));`,
        `  process.exit(0);`,
        `} else if (mode === 'ignored') {`,
        `  console.log(JSON.stringify({ type: 'test', event: 'ok', name: 'integration_add' }));`,
        `  console.log(JSON.stringify({ type: 'test', event: 'ignored', name: 'integration_skipped' }));`,
        `  process.exit(0);`,
        `} else {`,
        `  console.log(JSON.stringify({ reason: 'compiler-artifact', package_id: 'berry_calc 0.1.0' }));`,
        `  console.log(JSON.stringify({ type: 'test', event: 'ok', name: 'tests::adds_numbers' }));`,
        `  console.log(JSON.stringify({ type: 'test', event: 'ok', name: 'integration_add' }));`,
        `  process.exit(0);`,
        `}`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(cargoShimPath, 0o755);

    const lockedRustClosure = computeTestClosureHashes(cargoRepo, ['tests/integration.rs']);
    expect(Object.keys(lockedRustClosure)).toEqual(expect.arrayContaining(['Cargo.toml', 'tests/integration.rs']));
    expect(verifyTestClosureHashes(cargoRepo, lockedRustClosure).ok).toBe(true);

    const baseCargoEnv = {
      ...process.env,
      PATH: `${shimBinDir}${delimiter}${process.env.PATH ?? ''}`,
    };

    const cargoPass = await runOracleInPlace(
      {
        repoRoot: cargoRepo,
        oracleId: 'orc-rust-pass',
        kind: 'integration',
        argv: ['cargo', 'test', '--quiet'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: lockedRustClosure,
        candidateTreeDigest: '',
      },
      { env: { ...baseCargoEnv, CARGO_SHIM_MODE: 'pass' } },
    );
    expect(cargoPass.ok, cargoPass.summary).toBe(true);
    expect(cargoPass.passedCount).toBe(2);
    expect(cargoPass.failedCount).toBe(0);
    expect(cargoPass.skippedCount).toBe(0);

    const cargoZero = await runOracleInPlace(
      {
        repoRoot: cargoRepo,
        oracleId: 'orc-rust-zero',
        kind: 'integration',
        argv: ['cargo', 'test', '--quiet'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: lockedRustClosure,
        candidateTreeDigest: '',
      },
      { env: { ...baseCargoEnv, CARGO_SHIM_MODE: 'zero' } },
    );
    expect(cargoZero.ok).toBe(false);
    expect(cargoZero.errorCode).toBe('ZERO_TESTS_EXECUTED');
    expect(cargoZero.passedCount).toBe(0);
    expect(cargoZero.failedCount).toBe(0);
    expect(cargoZero.skippedCount).toBe(0);

    const cargoIgnored = await runOracleInPlace(
      {
        repoRoot: cargoRepo,
        oracleId: 'orc-rust-ignored',
        kind: 'integration',
        argv: ['cargo', 'test', '--quiet'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: lockedRustClosure,
        candidateTreeDigest: '',
      },
      { env: { ...baseCargoEnv, CARGO_SHIM_MODE: 'ignored' } },
    );
    expect(cargoIgnored.ok).toBe(false);
    expect(cargoIgnored.errorCode).toBe('ORACLE_FAILED');
    expect(cargoIgnored.failureCategory).toBe('DETERMINISTIC_CODE_DEFECT');
    expect(cargoIgnored.passedCount).toBe(1);
    expect(cargoIgnored.skippedCount).toBe(1);
    expect(cargoIgnored.summary).toContain('skipped test(s) forbidden');

    // 4) runDiffGuard catches Rust #[ignore] (NOT stripped as # comment!) while allowing #[derive(Debug, Clone)] and #[cfg(test)]
    const validRustAttrsDiff = [
      'diff --git a/src/lib.rs b/src/lib.rs',
      '--- a/src/lib.rs',
      '+++ b/src/lib.rs',
      '@@ -1,4 +1,14 @@',
      '+#[derive(Debug, Clone)]',
      '+pub struct Point {',
      '+    pub x: i32,',
      '+    pub y: i32,',
      '+}',
      '+',
      '+#[cfg(test)]',
      '+mod extra_tests {',
      '+    #[test]',
      '+    fn checks_point() {',
      '+        let p = super::Point { x: 1, y: 2 };',
      '+        assert_eq!(p.x + p.y, 3);',
      '+    }',
      '+}',
      'diff --git a/tests/integration.rs b/tests/integration.rs',
      '--- a/tests/integration.rs',
      '+++ b/tests/integration.rs',
      '@@ -1,4 +1,11 @@',
      '+#[derive(Debug, Clone)]',
      '+struct Case { a: i64, b: i64, want: i64 }',
      '+',
      '+#[cfg(test)]',
      '+fn make_case() -> Case { Case { a: 3, b: 4, want: 7 } }',
      '+',
      '+// Note: never add #[ignore] on real integration checks',
      '',
    ].join('\n');

    const validDiffReport = runDiffGuard({
      repoRoot: cargoRepo,
      changedPaths: ['src/lib.rs', 'tests/integration.rs'],
      diffText: validRustAttrsDiff,
    });
    expect(validDiffReport.ok).toBe(true);
    expect(validDiffReport.findings).toEqual([]);

    const rustIgnoreDiff = [
      'diff --git a/tests/integration.rs b/tests/integration.rs',
      '--- a/tests/integration.rs',
      '+++ b/tests/integration.rs',
      '@@ -1,6 +1,15 @@',
      ' use berry_calc::{add, CalcOutput};',
      ' ',
      ' #[test]',
      '+#[ignore]',
      ' fn integration_add() {',
      '     assert_eq!(add(10, 15), CalcOutput { total: 25 });',
      ' }',
      '+',
      '+#[test]',
      '+#[ignore = "temporarily disabled in CI"]',
      '+fn integration_slow() {',
      '+    assert_eq!(add(1, 2), CalcOutput { total: 3 });',
      '+}',
      '',
    ].join('\n');

    const ignoreDiffReport = runDiffGuard({
      repoRoot: cargoRepo,
      changedPaths: ['tests/integration.rs'],
      diffText: rustIgnoreDiff,
    });
    expect(ignoreDiffReport.ok).toBe(false);
    const skipFindings = ignoreDiffReport.findings.filter(
      (f) => f.ruleId === 'TEST_SKIP_OR_TAUTOLOGY' && f.path === 'tests/integration.rs' && f.severity === 'error',
    );
    expect(skipFindings).toHaveLength(2);
    expect(skipFindings.map((f) => f.line)).toEqual([4, 10]);
  }, Math.round(harnessBudget(30000)));

  it('Scenario 2: Real Build-Before-Test Pipeline (package.json scripts.build -> node --test + NODE_V8_COVERAGE)', async () => {
    const projectDir = makeTempDir('berry-build-pipeline-');
    const markerDir = makeTempDir('berry-build-marker-');
    const markerFile = join(markerDir, 'tests-executed.flag');

    writeFiles(projectDir, {
      'package.json': JSON.stringify(
        {
          name: 'berry-build-before-test-demo',
          version: '1.0.0',
          type: 'module',
          scripts: {
            build: 'node scripts/build.mjs',
          },
        },
        null,
        2,
      ),
      'scripts/build.mjs': [
        `import { execFileSync } from 'node:child_process';`,
        `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';`,
        `import { dirname } from 'node:path';`,
        `const src = 'src/calc.mjs';`,
        `const out = 'dist/calc.mjs';`,
        `// Real syntax/compile gate before emitting dist artifact`,
        `execFileSync(process.execPath, ['--check', src], { stdio: 'pipe' });`,
        `const source = readFileSync(src, 'utf8');`,
        `mkdirSync(dirname(out), { recursive: true });`,
        `writeFileSync(out, '// built from src/calc.mjs\\n' + source, 'utf8');`,
        '',
      ].join('\n'),
      // Case A starts with an intentional syntax error in src/calc.mjs so scripts.build fails
      'src/calc.mjs': [
        'export function add(a, b) {',
        '  return a + ;',
        '}',
        '',
      ].join('\n'),
      'tests/calc.test.mjs': [
        `import assert from 'node:assert/strict';`,
        `import { writeFileSync } from 'node:fs';`,
        `import test from 'node:test';`,
        `import { add, multiply } from '../dist/calc.mjs';`,
        '',
        `if (process.env.BERRY_TEST_MARKER_FILE) {`,
        `  writeFileSync(process.env.BERRY_TEST_MARKER_FILE, 'executed', 'utf8');`,
        `}`,
        '',
        `test('add sums two integers', () => {`,
        `  assert.equal(add(3, 4), 7);`,
        `});`,
        '',
        `test('multiply multiplies two integers', () => {`,
        `  assert.equal(multiply(6, 7), 42);`,
        `});`,
        '',
      ].join('\n'),
    });

    // Compute locked test closure before build output exists so dist/calc.mjs remains a build artifact
    const lockedClosureHashes = computeTestClosureHashes(projectDir, ['tests/calc.test.mjs']);
    expect(Object.keys(lockedClosureHashes)).toEqual(
      expect.arrayContaining(['package.json', 'tests/calc.test.mjs']),
    );

    // Seed a stale dist/calc.mjs with buggy outputs to prove build genuinely refreshes it in Case B
    const staleDist = [
      '// stale build',
      'export function add(a, b) { return a - b; }',
      'export function multiply(a, b) { return 0; }',
      '',
    ].join('\n');
    writeFiles(projectDir, { 'dist/calc.mjs': staleDist });

    const digestExcludingDist = async (root: string): Promise<string> =>
      computeSourceTreeDigest(root, new Set(['dist']));
    const testEnv = { ...process.env, BERRY_TEST_MARKER_FILE: markerFile };

    // Case A (build fails): build error in src/calc.mjs causes ORACLE_FAILED BEFORE tests execute
    const buildFailReceipt = await runOracleInPlace(
      {
        repoRoot: projectDir,
        oracleId: 'orc-calc-build-fail',
        kind: 'unit',
        argv: ['node', '--test', 'tests/calc.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes,
        candidateTreeDigest: await digestExcludingDist(projectDir),
      },
      {
        runBuildBeforeTest: true,
        computeTreeDigest: digestExcludingDist,
        env: testEnv,
      },
    );

    expect(buildFailReceipt.ok).toBe(false);
    expect(buildFailReceipt.errorCode).toBe('ORACLE_FAILED');
    expect(buildFailReceipt.summary).toContain('Build-before-test failed');
    expect(buildFailReceipt.passedCount).toBe(0);
    expect(existsSync(markerFile)).toBe(false);
    expect(readFileSync(join(projectDir, 'dist/calc.mjs'), 'utf8')).toBe(staleDist);

    // Fix src/calc.mjs (dist/calc.mjs is still stale!)
    writeFiles(projectDir, {
      'src/calc.mjs': [
        'export function add(a, b) {',
        '  return a + b;',
        '}',
        '',
        'export function multiply(a, b) {',
        '  return a * b;',
        '}',
        '',
      ].join('\n'),
    });

    // Control check: without runBuildBeforeTest, stale dist/calc.mjs fails tests
    const staleFailReceipt = await runOracleInPlace(
      {
        repoRoot: projectDir,
        oracleId: 'orc-calc-stale-dist',
        kind: 'unit',
        argv: ['node', '--test', 'tests/calc.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes,
        candidateTreeDigest: await digestExcludingDist(projectDir),
      },
      {
        runBuildBeforeTest: false,
        computeTreeDigest: digestExcludingDist,
        env: testEnv,
      },
    );
    expect(staleFailReceipt.ok).toBe(false);
    expect(staleFailReceipt.errorCode).toBe('ORACLE_FAILED');
    expect(staleFailReceipt.failedCount).toBe(2);
    rmSync(markerFile, { force: true });

    // Case B (build succeeds): runBuildBeforeTest compiles src -> dist, passes node --test, and collects NODE_V8_COVERAGE
    const buildPassReceipt = await runOracleInPlace(
      {
        repoRoot: projectDir,
        oracleId: 'orc-calc-build-pass',
        kind: 'unit',
        argv: ['node', '--test', 'tests/calc.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes,
        candidateTreeDigest: await digestExcludingDist(projectDir),
      },
      {
        runBuildBeforeTest: true,
        computeTreeDigest: digestExcludingDist,
        env: testEnv,
      },
    );

    expect(buildPassReceipt.ok, buildPassReceipt.summary).toBe(true);
    expect(buildPassReceipt.exitCode).toBe(0);
    expect(buildPassReceipt.passedCount).toBe(2);
    expect(buildPassReceipt.failedCount).toBe(0);
    expect(buildPassReceipt.skippedCount).toBe(0);
    expect(existsSync(markerFile)).toBe(true);

    // Confirm dist/calc.mjs was genuinely refreshed by scripts.build
    const refreshedDist = readFileSync(join(projectDir, 'dist/calc.mjs'), 'utf8');
    expect(refreshedDist).toContain('// built from src/calc.mjs');
    expect(refreshedDist).toContain('return a + b;');
    expect(refreshedDist).toContain('return a * b;');

    // Confirm NODE_V8_COVERAGE extracted real coveredPaths including dist/calc.mjs
    expect(buildPassReceipt.coveredPaths).toContain('dist/calc.mjs');
    expect(buildPassReceipt.coveredPaths).toContain('tests/calc.test.mjs');
    expect(buildPassReceipt.v8DiffCoverage).not.toBeNull();
    expect(buildPassReceipt.v8DiffCoverage!).toBeGreaterThan(0);
    expect(buildPassReceipt.v8DiffCoverage!).toBeLessThanOrEqual(1);
  }, Math.round(harnessBudget(30000)));

  it('Scenario 3: Full 4-Hook BerrycodeService Extensibility End-to-End (Guard, Analyzer, Verifier, WorkspaceSlot + Clean Disposal)', async () => {
    resetRetainedPluginBucket();
    const { repoRoot, dshHome } = createTempGitRepo({
      'package.json': JSON.stringify({ name: 'berry-ext-hooks-e2e', type: 'module' }, null, 2),
      'src/feature.mjs': 'export function greet(name) {\n  return `hi ${name}`;\n}\n',
      'src/forbidden-vendor.mjs': 'export const VENDOR_LOCK = true;\n',
      'tests/feature.test.mjs': [
        `import assert from 'node:assert/strict';`,
        `import { resolve } from 'node:path';`,
        `import test from 'node:test';`,
        `import { pathToFileURL } from 'node:url';`,
        '',
        `test('greet formats message', async () => {`,
        `  const { greet } = await import(pathToFileURL(resolve('src/feature.mjs')).href);`,
        `  assert.equal(greet('berry'), 'hello berry');`,
        `});`,
        '',
      ].join('\n'),
    });

    const host = createMockHostCtx();
    const service = applyHost(host.ctx, { dshHome });
    expect(host.provided.get('berrycode')).toBe(service);
    expect(host.ctx.get('berrycode')).toBe(service);

    const sessionId = 'sess-ext-4hooks';

    // Boot a real T2 Run via /berry, lock a 2-unit plan (U-1 active with hooks, U-2 after disposal), and claim U-1
    const startReply = await host.runCommand('berry', 'Verify all 4 BerrycodeService extension hooks', sessionId, repoRoot);
    expect(startReply).toContain('SCOPING');
    const preflight = await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies the greet contract'], blockingQuestions: [],
    }, sessionId, repoRoot);
    expect(preflight.isError, String(preflight.content)).toBe(false);

    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Update greet implementation cleanly' },
          { reqId: 'REQ-2', kind: 'REQ', statement: 'Verify clean hook detachment on second unit' },
        ],
        units: [
          {
            unitId: 'U-1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement greet with hooks active',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/**'],
          },
          {
            unitId: 'U-2',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Complete follow-up after hooks disposed',
            reqIds: ['REQ-2'],
            dependsOn: ['U-1'],
            allowedWriteGlobs: ['src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'O-1',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/feature.test.mjs'],
            lockedTestPaths: ['tests/feature.test.mjs'],
          },
          {
            oracleId: 'O-2',
            reqIds: ['REQ-2'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/feature.test.mjs'],
            lockedTestPaths: ['tests/feature.test.mjs'],
          },
        ],
      },
      sessionId,
      repoRoot,
    );
    expect(lockRes.isError, String(lockRes.content)).toBe(false);

    const claimU1 = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-1' }, sessionId, repoRoot);
    expect(claimU1.isError, String(claimU1.content)).toBe(false);

    // Register all 4 extension hooks on the live BerrycodeService
    // 1) Custom Guard blocking src/forbidden-vendor.mjs
    let guardCalls = 0;
    const customGuard: BerrycodeGuardExt = {
      id: 'custom-vendor-guard',
      evaluate: (intent) => {
        guardCalls += 1;
        const blocked = intent.paths.find((p) => p.endsWith('/src/forbidden-vendor.mjs') || p === 'src/forbidden-vendor.mjs');
        if (blocked) {
          return {
            ok: false,
            violations: [
              {
                code: 'R2_NON_GOAL',
                path: blocked,
                detail: 'Writes to src/forbidden-vendor.mjs are forbidden by custom-vendor-guard',
              },
            ],
          };
        }
        return { ok: true, violations: [] };
      },
    };
    const disposeGuard = service.registerGuard(customGuard);

    // 2) Custom Analyzer flagging BANNED_PATTERN in changed files
    let analyzerCalls = 0;
    const customAnalyzer: BerrycodeAnalyzerExt = {
      id: 'custom-banned-pattern',
      analyze: async (root, changedPaths) => {
        analyzerCalls += 1;
        const findings = [];
        for (const rel of changedPaths) {
          const abs = join(root, rel);
          if (!existsSync(abs)) continue;
          const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            if ((lines[i] ?? '').includes('BANNED_PATTERN')) {
              findings.push({
                analyzer: 'custom-banned-pattern',
                severity: 'error' as const,
                path: rel,
                line: i + 1,
                message: 'Disallowed token BANNED_PATTERN detected',
              });
            }
          }
        }
        return findings;
      },
    };
    const disposeAnalyzer = service.registerAnalyzer(customAnalyzer);

    // 3) Custom Verifier (Rung 5) invoked during submit_unit, controllable pass/fail
    let allowCustomVerify = false;
    const verifierInvocations: string[] = [];
    const customVerifier: BerrycodeVerifierExt = {
      id: 'custom-rung5-verifier',
      verify: async (input) => {
        verifierInvocations.push(input.oracleId);
        if (!allowCustomVerify) {
          return {
            oracleId: input.oracleId,
            ok: false,
            exitCode: 1,
            durationMs: 4,
            passedCount: 0,
            failedCount: 1,
            skippedCount: 0,
            coveredPaths: [],
            v8DiffCoverage: null,
            errorCode: 'ORACLE_FAILED',
            failureCategory: 'DETERMINISTIC_CODE_DEFECT',
            summary: 'Custom Rung 5 verifier rejected candidate build',
          };
        }
        return runOracleInPlace(input);
      },
    };
    const disposeVerifier = service.registerVerifier(customVerifier);

    // 4) Custom Workspace Slot registered and accessible via service.getWorkspaceSlot()
    const slotEvents: string[] = [];
    const customSlot: WorkspaceSlotPort = {
      acquireSlot: async (runId, unitId) => {
        slotEvents.push(`acquire:${runId}:${unitId}`);
        return {
          slotPath: join(repoRoot, '.virtual-slot', unitId),
          release: async () => {
            slotEvents.push(`release:${runId}:${unitId}`);
          },
        };
      },
      integrateSlot: async (slotPath, verify) => {
        slotEvents.push(`integrate:${slotPath}`);
        const ok = await verify(repoRoot);
        return ok ? { ok: true, commitSha: 'a'.repeat(40) } : { ok: false };
      },
    };
    const disposeSlot = service.registerWorkspaceSlot(customSlot);

    // --- Verify Hook 1 (Custom Guard via tools/pre-execute) ---
    const blockedDecision = await host.runPreExecute({
      token: 'pre-1',
      name: 'write',
      arguments: { file_path: 'src/forbidden-vendor.mjs', content: 'export const VENDOR_LOCK = false;\n' },
      sessionId,
      cwd: repoRoot,
    });
    expect(blockedDecision).toBeDefined();
    expect(blockedDecision?.kind).toBe('deny');
    expect(blockedDecision?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(blockedDecision?.info?.guardId).toBe('custom-vendor-guard');
    expect(blockedDecision?.reason).toContain('forbidden-vendor.mjs');

    // Non-forbidden path inside allowedWriteGlobs passes pre-execute
    const allowedDecision = await host.runPreExecute({
      token: 'pre-2',
      name: 'write',
      arguments: { file_path: 'src/feature.mjs', content: 'export function greet(name) { return `hello ${name}`; }\n' },
      sessionId,
      cwd: repoRoot,
    });
    expect(allowedDecision).toBeUndefined();
    expect(guardCalls).toBe(2);

    // --- Verify Hook 2 (Custom Analyzer flagging BANNED_PATTERN during submit_unit) ---
    writeFiles(repoRoot, {
      'src/feature.mjs': [
        '// BANNED_PATTERN',
        'export function greet(name) {',
        '  return `hello ${name}`;',
        '}',
        '',
      ].join('\n'),
    });

    const analyzerBlockedRes = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'U-1' },
      sessionId,
      repoRoot,
    );
    expect(analyzerBlockedRes.isError).toBe(true);
    const analyzerBlockedBody = JSON.parse(String(analyzerBlockedRes.content)) as {
      ok: boolean;
      code: string;
      detail: string;
    };
    expect(analyzerBlockedBody.ok).toBe(false);
    expect(analyzerBlockedBody.code).toBe('ORACLE_FAILED');
    expect(analyzerBlockedBody.detail).toContain('custom-banned-pattern');
    expect(analyzerBlockedBody.detail).toContain('BANNED_PATTERN');
    expect(analyzerCalls).toBe(1);
    expect(verifierInvocations).toEqual([]);

    // Remove BANNED_PATTERN so custom analyzer passes and execution reaches Rung 5 custom verifier
    writeFiles(repoRoot, {
      'src/feature.mjs': [
        'export function greet(name) {',
        '  return `hello ${name}`;',
        '}',
        '',
      ].join('\n'),
    });

    // --- Verify Hook 3 (Custom Verifier Rung 5 invoked and blocking when ok: false) ---
    const verifierBlockedRes = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'U-1' },
      sessionId,
      repoRoot,
    );
    expect(verifierBlockedRes.isError).toBe(true);
    const verifierBlockedBody = JSON.parse(String(verifierBlockedRes.content)) as {
      ok: boolean;
      code: string;
      detail: string;
    };
    expect(verifierBlockedBody.ok).toBe(false);
    expect(verifierBlockedBody.code).toBe('ORACLE_FAILED');
    expect(verifierBlockedBody.detail).toContain('Custom Rung 5 verifier rejected candidate build');
    expect(analyzerCalls).toBe(2);
    expect(verifierInvocations).toEqual(['O-1']);

    // Allow custom verifier to delegate to real runOracleInPlace -> submit_unit succeeds
    allowCustomVerify = true;
    const verifierPassedRes = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'U-1' },
      sessionId,
      repoRoot,
    );
    expect(verifierPassedRes.isError, String(verifierPassedRes.content)).toBe(false);
    const verifierPassedBody = JSON.parse(String(verifierPassedRes.content)) as {
      ok: boolean;
      unitStatus: string;
      state: string;
    };
    expect(verifierPassedBody.ok).toBe(true);
    expect(verifierPassedBody.unitStatus).toBe('done');
    expect(verifierPassedBody.state).toBe('EXECUTING');
    expect(verifierInvocations).toEqual(['O-1', 'O-1']);

    // --- Verify Hook 4 (Custom Workspace Slot accessible via service.getWorkspaceSlot()) ---
    const retrievedSlot = service.getWorkspaceSlot();
    expect(retrievedSlot).toBe(customSlot);
    const acquired = await retrievedSlot!.acquireSlot('run-ext-slot', 'U-1');
    expect(acquired.slotPath).toContain('U-1');
    const integrated = await retrievedSlot!.integrateSlot(acquired.slotPath, async () => true);
    expect(integrated).toEqual({ ok: true, commitSha: 'a'.repeat(40) });
    await acquired.release();
    expect(slotEvents).toEqual([
      'acquire:run-ext-slot:U-1',
      `integrate:${acquired.slotPath}`,
      'release:run-ext-slot:U-1',
    ]);

    // --- Call all 4 disposers (idempotent) and verify zero residual effect ---
    disposeGuard();
    disposeGuard();
    disposeAnalyzer();
    disposeAnalyzer();
    disposeVerifier();
    disposeVerifier();
    disposeSlot();
    disposeSlot();

    expect(service.getGuards()).toEqual([]);
    expect(service.getAnalyzers()).toEqual([]);
    expect(service.getVerifiers()).toEqual([]);
    expect(service.getWorkspaceSlot()).toBeNull();

    // Claim U-2 and prove every disposed hook has zero residual behavioral effect:
    const claimU2 = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-2' }, sessionId, repoRoot);
    expect(claimU2.isError, String(claimU2.content)).toBe(false);

    const guardCallsBefore = guardCalls;
    const analyzerCallsBefore = analyzerCalls;
    const verifierCallsBefore = verifierInvocations.length;
    allowCustomVerify = false; // If verifier were still attached, U-2 would fail!

    // 1) Guard detached: tools/pre-execute now allows src/forbidden-vendor.mjs
    const afterDisposePre = await host.runPreExecute({
      token: 'pre-3',
      name: 'write',
      arguments: { file_path: 'src/forbidden-vendor.mjs', content: '// BANNED_PATTERN\nexport const VENDOR_LOCK = false;\n' },
      sessionId,
      cwd: repoRoot,
    });
    expect(afterDisposePre).toBeUndefined();
    expect(guardCalls).toBe(guardCallsBefore);

    // 2) Analyzer & Verifier detached: writing BANNED_PATTERN + submit_unit(U-2) passes via built-in oracle runner
    writeFiles(repoRoot, {
      'src/forbidden-vendor.mjs': '// BANNED_PATTERN\nexport const VENDOR_LOCK = false;\n',
    });
    const postDisposeSubmit = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'U-2' },
      sessionId,
      repoRoot,
    );
    expect(postDisposeSubmit.isError, String(postDisposeSubmit.content)).toBe(false);
    const postDisposeBody = JSON.parse(String(postDisposeSubmit.content)) as {
      ok: boolean;
      unitStatus: string;
    };
    expect(postDisposeBody.ok).toBe(true);
    expect(postDisposeBody.unitStatus).toBe('done');
    expect(analyzerCalls).toBe(analyzerCallsBefore);
    expect(verifierInvocations.length).toBe(verifierCallsBefore);
  }, Math.round(harnessBudget(30000)));
});
