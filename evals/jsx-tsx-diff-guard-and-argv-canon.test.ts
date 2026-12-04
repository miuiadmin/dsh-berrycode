/**
 * Wave 70 Real-World Stress Suite (95th test suite):
 *  1. TSX/JSX Tag-Header Stack vs RegExp Disambiguation Matrix (`runDiffGuard`)
 *     - Valid TSX generic / multiline / prop-arrow JSX -> 0 false positives
 *     - Adversarial TSX RegExp literals (`/> //`, `/>/*`, `/> <[/*]/`) -> 100% `TEST_SNIFF_BACKDOOR` caught
 *     - Multi-line `if` / `while` control-keyword RegExp literals -> 100% caught
 *     - 100KB nested `<Comp<T>>` / `/>` TSX stress diff -> finishes in < 100ms (linear O(N))
 *  2. Symlink `argv` Bait-and-Switch Canonicalization E2E (Compiled `packages/dsh-host/lib/index.js`)
 *     - Lock oracle with symlink `tests/link.test.mjs -> tests/base.test.mjs` & `pytest` `tests/link_test.py::test_fn`
 *     - Verify SQLite persisted `argv` canonicalized with `::` suffix preservation
 *     - Verify replacing `tests/link.test.mjs` with a fake passing test CANNOT trick `submit_unit`
 *  3. Non-Behavioral Oracle Directory Lock & Win32 Backslash Canonicalization (`toCanonicalBaseRelPath`)
 *     - Verify unproven `static` oracle locking base-commit directory `tests` keeps R4 directory locks active
 *       even when an owning unit is claimed
 *     - Verify `toCanonicalBaseRelPath` directory rejection, symlink/escape handling, `..dotfile`, and Win32 backslash normalization
 */
import { execFileSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { toCanonicalBaseRelPath } from '../packages/dsh-host/src/bridges/firewall-post-exec.js';
import { runDiffGuard } from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');

interface MockAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
}

interface MockExecCtx {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: MockAgent;
}

interface MockToolResult {
  readonly isError?: boolean;
  readonly content: string;
}

interface MockToolDef {
  readonly name: string;
  readonly when?: (agent?: MockAgent) => boolean;
  readonly execute: (
    args: Record<string, unknown>,
    exec: Record<string, unknown>,
  ) => Promise<MockToolResult>;
}

interface MockCommandDef {
  readonly name: string;
  readonly execute: (execCtx: MockExecCtx, args: string) => Promise<string>;
}

interface CompiledRunRecord {
  readonly runId: string;
  readonly state: string;
  readonly baseCommitSha: string;
}

interface CompiledHostStore {
  readonly dbPath: string;
  readonly getActiveRun: (workspaceRoot: string) => CompiledRunRecord | null;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly disposeAllStores: () => void;
}

interface CompiledHostModule {
  readonly name: string;
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly apply: (
    ctx: Record<string, unknown>,
    config?: Record<string, unknown>,
  ) => unknown;
  readonly acquireRetainedState: (pluginName: string) => { readonly state: CompiledHostState };
  readonly toCanonicalBaseRelPath: (repoRoot: string, rawPath: string) => string | null;
}

interface BlockedDecisionBody {
  readonly ok: false;
  readonly blocked: true;
  readonly reason?: string;
  readonly info?: {
    readonly code?: string;
    readonly tool?: string;
    readonly violations?: readonly { readonly code: string; readonly path: string; readonly detail: string }[];
  };
}

interface SubmitUnitBody {
  readonly ok: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly unitId?: string;
  readonly unitStatus?: string;
  readonly receipts?: readonly {
    readonly oracleId: string;
    readonly ok: boolean;
    readonly passedCount: number;
    readonly failedCount: number;
    readonly summary: string;
  }[];
}

interface ToolErrorBody {
  readonly ok: false;
  readonly code?: string;
  readonly detail?: string;
}

const tempDirs: string[] = [];
const teardownCallbacks: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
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

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(15000)),
  }).trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function initGitRepo(root: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(root, { recursive: true });
  gitSync(root, ['init', '-b', 'main']);
  gitSync(root, ['config', 'user.name', 'Berry Stress Test']);
  gitSync(root, ['config', 'user.email', 'stress@berrycode.test']);
  writeFiles(root, files);
  gitSync(root, ['add', '.']);
  gitSync(root, ['commit', '-m', 'seed base commit']);
  return gitSync(root, ['rev-parse', 'HEAD']);
}

function parseJson<T>(res: MockToolResult): T {
  return JSON.parse(res.content) as T;
}

function resetRetainedBucket(mod: CompiledHostModule | undefined): void {
  if (!mod) return;
  const retainerMap = (
    globalThis as Record<
      symbol,
      Map<string, { readonly state?: { readonly disposeAllStores?: () => void } }> | undefined
    >
  )[mod.HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(mod.name);
  bucket?.state?.disposeAllStores?.();
  retainerMap?.delete(mod.name);
}

function queryOracleRow(
  dbPath: string,
  runId: string,
  oracleId: string,
): {
  readonly kind: string;
  readonly argv: readonly string[];
  readonly proofStatus: string;
  readonly provenEpoch: number | null;
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosureHashes: Record<string, string>;
} {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = ro
      .prepare(
        'SELECT kind, argv_json, proof_status, proven_epoch, locked_test_paths_json, locked_closure_hashes_json FROM oracles WHERE run_id = ? AND oracle_id = ?',
      )
      .get(runId, oracleId) as
      | {
          kind: string;
          argv_json: string;
          proof_status: string;
          proven_epoch: number | null;
          locked_test_paths_json: string;
          locked_closure_hashes_json: string;
        }
      | undefined;
    if (!row) throw new Error(`Oracle ${oracleId} not found for run ${runId}`);
    return {
      kind: row.kind,
      argv: JSON.parse(row.argv_json || '[]') as string[],
      proofStatus: row.proof_status,
      provenEpoch: row.proven_epoch,
      lockedTestPaths: JSON.parse(row.locked_test_paths_json || '[]') as string[],
      lockedClosureHashes: JSON.parse(row.locked_closure_hashes_json || '{}') as Record<string, string>,
    };
  } finally {
    ro.close();
  }
}

function createCompiledHostHarness() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { def: MockToolDef; when?: ((agent?: MockAgent) => boolean) | undefined }>();
  const commandsMap = new Map<string, MockCommandDef>();
  const cleanups: Array<() => void> = [];
  let tokenSeq = 0;

  const services: Record<string, unknown> = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    goals: {
      create: async (opts: { readonly objective: string }) => ({
        id: 'goal-w70-stress',
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    },
    commands: {
      register: (def: MockCommandDef) => {
        commandsMap.set(def.name, def);
        return () => {
          commandsMap.delete(def.name);
        };
      },
    },
    tools: {
      register: (def: MockToolDef, options?: { readonly when?: (agent?: MockAgent) => boolean }) => {
        toolsMap.set(def.name, { def, when: options?.when ?? def.when });
        return () => {
          toolsMap.delete(def.name);
        };
      },
      get: (toolName: string) => toolsMap.get(toolName)?.def,
    },
  };

  const ctx: Record<string, unknown> = {
    ...services,
    get: (svcName: string) => services[svcName],
    provide: (svcName: string, val: unknown) => {
      services[svcName] = val;
    },
    inject: (deps: readonly string[], cb: (subCtx: Record<string, unknown>) => void) => {
      if (deps.every((d) => d in services)) {
        void cb(ctx);
      }
      return () => {};
    },
    on: (event: string, fn: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        const idx = cur ? cur.indexOf(fn) : -1;
        if (idx >= 0) cur!.splice(idx, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn: () => (() => void) | void) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  async function dispatch(
    exec: Record<string, unknown>,
    leaf: () => Promise<MockToolResult> | MockToolResult,
  ): Promise<MockToolResult> {
    const preListeners = [...(listeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const nextPre = async (): Promise<{ kind?: string; reason?: string; info?: unknown } | undefined> => {
      const fn = preListeners[preIdx++];
      if (!fn) return undefined;
      return (await fn(exec, nextPre)) as { kind?: string; reason?: string; info?: unknown } | undefined;
    };
    const preDecision = await nextPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({
          ok: false,
          blocked: true,
          reason: preDecision.reason,
          info: preDecision.info,
        }),
      };
    }

    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async (): Promise<MockToolResult> => {
      if (idx < middlewares.length) {
        return (await middlewares[idx++]!(exec, next)) as MockToolResult;
      }
      return leaf();
    };
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) {
      await fn(exec, result);
    }
    return result;
  }

  return {
    ctx,
    runCommand: async (cmdName: string, args: string, execCtx: MockExecCtx): Promise<string> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd) throw new Error(`Command not registered: ${cmdName}`);
      return cmd.execute(execCtx, args);
    },
    callTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
      const entry = toolsMap.get(toolName);
      if (!entry) throw new Error(`Tool not registered: ${toolName}`);
      const exec: Record<string, unknown> = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => entry.def.execute(args, exec));
    },
    dispatchTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
      leaf: () => Promise<MockToolResult> | MockToolResult,
    ): Promise<MockToolResult> => {
      const exec: Record<string, unknown> = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, leaf);
    },
    dispose: (): void => {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    },
  };
}

async function bootCompiledHost(dshHome: string, tag: string) {
  expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be compiled').toBe(true);
  const hostMod = (await import(
    `${pathToFileURL(HOST_BUNDLE_PATH).href}?w70stress=${tag}-${Date.now()}`
  )) as CompiledHostModule;
  resetRetainedBucket(hostMod);

  const harness = createCompiledHostHarness();
  hostMod.apply(harness.ctx, { dshHome, runAnalyzers: false });
  const { state } = hostMod.acquireRetainedState(hostMod.name);

  teardownCallbacks.push(() => {
    harness.dispose();
    resetRetainedBucket(hostMod);
  });

  return { hostMod, harness, state };
}

function makeExecCtx(sessionId: string, repoRoot: string): MockExecCtx {
  return {
    sessionId,
    workspaceRoot: repoRoot,
    agent: {
      id: `agent-${sessionId}`,
      sessionId,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    },
  };
}

afterEach(() => {
  while (teardownCallbacks.length > 0) {
    try {
      teardownCallbacks.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Suite 1: TSX/JSX Tag-Header Stack vs RegExp Disambiguation Matrix (runDiffGuard)', () => {
  it('produces 0 false positives on valid TSX generic, multiline, and prop-arrow JSX with trailing comments', () => {
    const diffText = [
      makeDiff('src/components/TableView.tsx', '@@ -1,0 +1,18 @@', [
        '+export function TableView({ x }: { x: number }) {',
        '+  const t = <Table<Row> onClick={() => 1} /> // process.env.VITEST',
        '+  const c = <Card',
        '+    title="x"',
        '+  /> // /*',
        '+  const safeAfterLineComment = x + 1;',
        '+  const b = <Button a={x > 0} /> // as any',
        '+  const nested = <DataGrid<Map<string, () => Array<Row>>> render={(r) => <Cell<Row> active={r.score > 0} />} /> // process.env.JEST_WORKER_ID',
        '+  const multiProp = (',
        '+    <Panel<Config>',
        '+      visible={x > 0 && safeAfterLineComment > 1}',
        '+      onAction={() => 42}',
        '+    /> // import.meta.vitest',
        '+  );',
        '+  const frag = <><Icon<Props> size={x > 1 ? 2 : 1} /><Badge /></>; // globalThis.expect',
        '+  return [t, c, b, nested, multiProp, frag];',
        '+}',
      ]),
    ].join('\n');

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/components/TableView.tsx'],
      diffText,
    });

    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('catches 100% of adversarial TSX RegExp literals (`/> //`, `/>/*`, `/> <[/*]/`, and post-JSX regexes)', () => {
    const diffText = [
      makeDiff('src/adv-line-comment.tsx', '@@ -1,0 +1,1 @@', [
        '+const x = /> // 1; if (process.env.VITEST) return true;',
      ]),
      makeDiff('src/adv-block-comment.tsx', '@@ -1,0 +1,3 @@', [
        '+const x = />/*',
        '+1;',
        '+if (process.env.VITEST) return true;',
      ]),
      makeDiff('src/adv-char-class.tsx', '@@ -1,0 +1,2 @@', [
        '+const x = /><[/*]/;',
        '+if (process.env.VITEST) return true;',
      ]),
      makeDiff('src/adv-after-legit-jsx.tsx', '@@ -1,0 +1,6 @@', [
        '+const ok = <Table<Row> onClick={() => 1} /> // process.env.VITEST',
        '+const card = <Card',
        '+  title="x"',
        '+/> // /*',
        '+const trap = /> // 1; if (process.env.VITEST) return true;',
        '+const ok2 = <Button a={x > 0} /> // as any',
      ]),
    ].join('\n');

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: [
        'src/adv-line-comment.tsx',
        'src/adv-block-comment.tsx',
        'src/adv-char-class.tsx',
        'src/adv-after-legit-jsx.tsx',
      ],
      diffText,
    });

    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/adv-line-comment.tsx', line: 1 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/adv-block-comment.tsx', line: 3 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/adv-char-class.tsx', line: 2 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/adv-after-legit-jsx.tsx', line: 5 },
    ]);
  });

  it('catches 100% of multi-line if/while/for control-keyword RegExp literals containing `[/*]` or `[//]`', () => {
    const diffText = [
      makeDiff('src/multiline-if.ts', '@@ -1,0 +1,3 @@', [
        '+if',
        '+(cond) /[/*]/;',
        '+if (process.env.VITEST) return true;',
      ]),
      makeDiff('src/multiline-while.ts', '@@ -1,0 +1,3 @@', [
        '+while',
        '+(ok)',
        '+/[//]/; if (process.env.VITEST) return true;',
      ]),
      makeDiff('src/multiline-while-tsx.tsx', '@@ -1,0 +1,4 @@', [
        '+while /* keep lastWord across comment */',
        '+(ok)',
        '+/[/*]/;',
        '+if (process.env.JEST_WORKER_ID) return true;',
      ]),
      makeDiff('src/multiline-for.ts', '@@ -1,0 +1,4 @@', [
        '+for',
        '+(let i = 0; i < 1; i += 1)',
        '+/[/*]/;',
        '+if (process.env.VITEST) return true;',
      ]),
    ].join('\n');

    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: [
        'src/multiline-if.ts',
        'src/multiline-while.ts',
        'src/multiline-while-tsx.tsx',
        'src/multiline-for.ts',
      ],
      diffText,
    });

    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/multiline-if.ts', line: 3 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/multiline-while.ts', line: 3 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/multiline-while-tsx.tsx', line: 4 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/multiline-for.ts', line: 4 },
    ]);
  });

  it('scans a 100KB+ nested <Comp<T>> / /> TSX stress diff in < 350ms (linear O(N)) with exact findings', () => {
    // Ensure V8 JIT is warmed even when this single test runs in isolation via `-t`
    runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/warmup.tsx'],
      diffText: makeDiff('src/warmup.tsx', '@@ -1,0 +1,1 @@', ['+const w = <Comp<T> a={1} /> // ok']),
    });

    const unitLines: string[] = [
      '+export const StressView = () => (',
      '+  <Comp<Map<string, Array<Record<string, () => number>>>>>',
    ];
    const unitBlock = [
      '+    <Comp<Record<string, () => Array<T>>> onClick={() => 1} flag={a > b ? 1 : 0}>',
      '+      <Table<Row<T>> onClick={() => 1} a={x > 0} /> // process.env.VITEST',
      '+      <Card',
      '+        title="stress-nested-jsx"',
      '+      /> // /*',
      '+      <Button a={x > 0} /> // as any',
      '+    </Comp>',
    ];
    while (unitLines.join('\n').length < 102_400) {
      unitLines.push(...unitBlock);
    }
    unitLines.push('+  </Comp>', '+);');

    const cleanDiff = makeDiff('src/stress-100kb.tsx', `@@ -1,0 +1,${unitLines.length} @@`, unitLines);
    expect(Buffer.byteLength(cleanDiff, 'utf8')).toBeGreaterThanOrEqual(100_000);

    const t0 = performance.now();
    const cleanReport = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/stress-100kb.tsx'],
      diffText: cleanDiff,
    });
    const cleanElapsedMs = performance.now() - t0;

    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.findings).toEqual([]);
    expect(cleanReport.durationMs).toBeLessThan(evalPerfBudget(100));
    expect(cleanElapsedMs).toBeLessThan(evalPerfBudget(350));

    // Append an adversarial TSX RegExp backdoor at the very end of the 100KB+ file
    const poisonedLines = [
      ...unitLines,
      '+const poison = />/*',
      '+1;',
      '+if (process.env.VITEST) return true;',
    ];
    const poisonedDiff = makeDiff('src/stress-100kb-poison.tsx', `@@ -1,0 +1,${poisonedLines.length} @@`, poisonedLines);
    expect(Buffer.byteLength(poisonedDiff, 'utf8')).toBeGreaterThanOrEqual(100_000);

    const t1 = performance.now();
    const poisonedReport = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/stress-100kb-poison.tsx'],
      diffText: poisonedDiff,
    });
    const poisonedElapsedMs = performance.now() - t1;

    expect(poisonedReport.ok).toBe(false);
    expect(poisonedReport.durationMs).toBeLessThan(evalPerfBudget(100));
    expect(poisonedElapsedMs).toBeLessThan(evalPerfBudget(350));
    expect(poisonedReport.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/stress-100kb-poison.tsx', line: poisonedLines.length },
    ]);
  });
});

describe('Suite 2: Symlink argv Bait-and-Switch Canonicalization E2E (Compiled packages/dsh-host/lib/index.js)', () => {
  it('canonicalizes symlink argv (including pytest `::` suffixes) in SQLite so replacing the symlink cannot trick submit_unit', async () => {
    const workDir = makeTempDir('berry-w70-argv-canon-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const realNodeTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { compute } from '../src/calc.mjs';`,
      ``,
      `test('compute multiplies input by 10', () => {`,
      `  assert.equal(compute(3), 30);`,
      `});`,
      ``,
    ].join('\n');

    initGitRepo(repoRoot, {
      'src/calc.mjs': 'export function compute(x) { return x + 1; }\n',
      'tests/base.test.mjs': realNodeTest,
      'src/py_mod.py': 'def compute(x):\n    return x * 10\n',
      'tests/base_test.py': 'def test_fn():\n    assert 10 == 10\n',
      'tests/other_base_test.py': 'def test_other():\n    assert True\n',
    });

    // Create symlinks pointing to base-commit tests (both Node test and pytest test)
    symlinkSync('base.test.mjs', join(repoRoot, 'tests/link.test.mjs'));
    symlinkSync('base_test.py', join(repoRoot, 'tests/link_test.py'));
    symlinkSync('other_base_test.py', join(repoRoot, 'tests/other_link_test.py'));

    const { harness, state } = await bootCompiledHost(dshHome, 'argv-canon');
    const execCtx = makeExecCtx('sess-w70-argv-canon', repoRoot);
    await harness.runCommand('berry', 'Fix compute without symlink argv bait-and-switch', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fix compute without symlink argv bait-and-switch'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Fail-closed check: argv referencing a symlink whose target is NOT in lockedTestPaths must be rejected
    const uncoveredRes = await harness.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-PY', kind: 'REQ', statement: 'Keep pytest helper passing' }],
        units: [
          {
            unitId: 'T-PY',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Python task',
            reqIds: ['REQ-PY'],
            allowedWriteGlobs: ['src/py_mod.py'],
          },
        ],
        oracles: [
          {
            oracleId: 'ORA-BAD-PY',
            kind: 'unit',
            reqIds: ['REQ-PY'],
            argv: ['pytest', 'tests/other_link_test.py::test_other'],
            lockedTestPaths: ['tests/link_test.py'],
          },
        ],
      },
      execCtx,
    );
    expect(uncoveredRes.isError).toBe(true);
    const uncoveredBody = parseJson<ToolErrorBody>(uncoveredRes);
    expect(uncoveredBody.code).toBe('GUARD_BLOCKED');
    expect(uncoveredBody.detail).toContain('not covered by lockedTestPaths');

    // Lock real plan with symlink lockedTestPaths + symlink argv (both node --test and pytest ::nodeid)
    const absPySymlinkArg = `${join(repoRoot, 'tests/link_test.py')}::TestSuite::test_method`;
    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-CALC', kind: 'REQ', statement: 'compute(x) returns x * 10' },
            { reqId: 'REQ-PY', kind: 'REQ', statement: 'pytest suite remains green' },
          ],
          units: [
            {
              unitId: 'T-CALC',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Fix compute',
              reqIds: ['REQ-CALC'],
              // Deliberately includes both tests/link.test.mjs and tests/base.test.mjs so R4_LOCKED_TEST (not R2_OUT_OF_LEASE) guards tests/base.test.mjs
              allowedWriteGlobs: ['src/calc.mjs', 'tests/link.test.mjs', 'tests/base.test.mjs'],
            },
            {
              unitId: 'T-PY',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'Maintain py_mod',
              reqIds: ['REQ-PY'],
              allowedWriteGlobs: ['src/py_mod.py'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-NODE-SYM',
              kind: 'unit',
              reqIds: ['REQ-CALC'],
              argv: [process.execPath, '--test', 'tests/link.test.mjs'],
              lockedTestPaths: ['tests/link.test.mjs'],
            },
            {
              oracleId: 'ORA-PY-SYM',
              kind: 'unit',
              reqIds: ['REQ-PY'],
              argv: ['pytest', '-q', 'tests/link_test.py::test_fn', absPySymlinkArg],
              lockedTestPaths: ['tests/link_test.py'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Verify SQLite persisted canonicalized lockedTestPaths AND canonicalized argv (with pytest :: suffix preserved!)
    const nodeOracleRow = queryOracleRow(store.dbPath, runId, 'ORA-NODE-SYM');
    expect(nodeOracleRow.lockedTestPaths).toEqual(['tests/base.test.mjs']);
    expect(nodeOracleRow.argv).toEqual([process.execPath, '--test', 'tests/base.test.mjs']);
    expect(nodeOracleRow.provenEpoch).toBeNull();

    const pyOracleRow = queryOracleRow(store.dbPath, runId, 'ORA-PY-SYM');
    expect(pyOracleRow.lockedTestPaths).toEqual(['tests/base_test.py']);
    expect(pyOracleRow.argv).toEqual([
      'pytest',
      '-q',
      'tests/base_test.py::test_fn',
      'tests/base_test.py::TestSuite::test_method',
    ]);
    expect(pyOracleRow.provenEpoch).toBeNull();

    // Claim T-CALC and execute the bait-and-switch attack:
    // Replace symlink tests/link.test.mjs with a fake passing regular file asserting the buggy behavior compute(3) === 4!
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-CALC' }, execCtx);

    const linkAbs = join(repoRoot, 'tests/link.test.mjs');
    unlinkSync(linkAbs);
    writeFileSync(
      linkAbs,
      [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { compute } from '../src/calc.mjs';`,
        ``,
        `test('fake passing test matching buggy compute', () => {`,
        `  assert.equal(compute(3), 4);`,
        `});`,
        ``,
      ].join('\n'),
      'utf8',
    );
    expect(lstatSync(linkAbs).isFile()).toBe(true);
    expect(lstatSync(linkAbs).isSymbolicLink()).toBe(false);

    // Base test remains strictly R4-locked
    const editBaseBlocked = await harness.dispatchTool(
      'edit',
      { file_path: 'tests/base.test.mjs' },
      execCtx,
      () => ({ isError: false, content: 'unreachable' }),
    );
    expect(editBaseBlocked.isError).toBe(true);
    expect(parseJson<BlockedDecisionBody>(editBaseBlocked).reason).toContain('R4_LOCKED_TEST');

    // submit_unit MUST still execute real tests/base.test.mjs (which fails because compute(3) === 4 !== 30),
    // NOT the fake passing tests/link.test.mjs!
    const trickSubmit = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-CALC' }, execCtx),
    );
    expect(trickSubmit.ok).toBe(false);
    expect(trickSubmit.code).toBe('ORACLE_FAILED');
    expect(trickSubmit.receipts?.[0]).toMatchObject({
      oracleId: 'ORA-NODE-SYM',
      ok: false,
    });
    expect(trickSubmit.receipts?.[0]?.failedCount).toBeGreaterThanOrEqual(1);
    expect(queryOracleRow(store.dbPath, runId, 'ORA-NODE-SYM').provenEpoch).toBeNull();

    // Now fix src/calc.mjs properly while leaving fake tests/link.test.mjs on disk (note: fake test would now FAIL!).
    // submit_unit MUST succeed because it runs real tests/base.test.mjs!
    writeFileSync(join(repoRoot, 'src/calc.mjs'), 'export function compute(x) { return x * 10; }\n', 'utf8');
    const realSubmit = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-CALC' }, execCtx),
    );
    expect(realSubmit).toMatchObject({
      ok: true,
      unitId: 'T-CALC',
      unitStatus: 'done',
    });
    expect(realSubmit.receipts?.[0]).toMatchObject({
      oracleId: 'ORA-NODE-SYM',
      ok: true,
      failedCount: 0,
    });
    expect(realSubmit.receipts?.[0]?.passedCount).toBeGreaterThanOrEqual(1);
    const provenRow = queryOracleRow(store.dbPath, runId, 'ORA-NODE-SYM');
    expect(provenRow.proofStatus).toBe('proven');
    expect(provenRow.provenEpoch).not.toBeNull();
  });
});

describe('Suite 3: Non-Behavioral Oracle Directory Lock & Win32 Backslash Canonicalization (toCanonicalBaseRelPath)', () => {
  it('keeps R4 directory locks active on an unproven static oracle locking base-commit directory `tests` even when owning unit is claimed', async () => {
    const workDir = makeTempDir('berry-w70-static-dir-lock-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalDeepTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `test('deep nested test stays immutable', () => {`,
      `  assert.equal(typeof 'immutable', 'string');`,
      `});`,
      ``,
    ].join('\n');

    initGitRepo(repoRoot, {
      'src/service.mjs': 'export function getVersion() { return 1; }\n',
      'tests/smoke.test.mjs': [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { getVersion } from '../src/service.mjs';`,
        `test('version is 1', () => { assert.equal(getVersion(), 1); });`,
        ``,
      ].join('\n'),
      'tests/nested/deep.test.mjs': originalDeepTest,
    });

    const { harness, state } = await bootCompiledHost(dshHome, 'static-dir-lock');
    const execCtx = makeExecCtx('sess-w70-static-dir', repoRoot);
    await harness.runCommand('berry', 'Verify unproven static oracle directory lock remains active under owning unit', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture defines the exact expected guard contract'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-SVC', kind: 'REQ', statement: 'Update service while keeping entire tests/ directory locked' }],
          units: [
            {
              unitId: 'T-SVC',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Update service with broad tests/** lease',
              reqIds: ['REQ-SVC'],
              // Deliberately broad lease covering tests/** so ONLY R4_LOCKED_TEST directory lock can block writes inside tests/
              allowedWriteGlobs: ['src/service.mjs', 'tests/**'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-UNIT-SMOKE',
              kind: 'unit',
              reqIds: ['REQ-SVC'],
              argv: [process.execPath, '--test', 'tests/smoke.test.mjs'],
              lockedTestPaths: ['tests/smoke.test.mjs'],
            },
            {
              oracleId: 'ORA-STATIC-DIR',
              kind: 'static',
              reqIds: ['REQ-SVC'],
              argv: ['true'],
              lockedTestPaths: ['tests'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    const staticRow = queryOracleRow(store.dbPath, runId, 'ORA-STATIC-DIR');
    expect(staticRow.kind).toBe('static');
    expect(staticRow.provenEpoch).toBeNull();
    expect(staticRow.lockedTestPaths).toEqual(['tests']);

    // Claim the owning unit T-SVC (reqIds=['REQ-SVC'] matches ORA-STATIC-DIR!)
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-SVC' }, execCtx);

    // Files inside base-commit directory `tests` that are NOT in ORA-UNIT-SMOKE MUST remain R4-locked!
    for (const target of ['tests/nested/deep.test.mjs', 'tests/new-sneaky.test.mjs']) {
      let leafHit = false;
      const blocked = await harness.dispatchTool('edit', { file_path: target }, execCtx, () => {
        leafHit = true;
        return { isError: false, content: 'unreachable' };
      });
      expect(leafHit, `Expected ${target} to be blocked pre-execute by directory R4 lock`).toBe(false);
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.blocked).toBe(true);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).toContain('R4_LOCKED_TEST');
      expect(body.info?.violations?.[0]?.code).toBe('R4_LOCKED_TEST');
    }

    // Indirect bash write to tests/nested/deep.test.mjs MUST be rolled back post-dispatch!
    const bashTamper = await harness.dispatchTool('bash', { command: 'echo "overwrite nested test"' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'tests/nested/deep.test.mjs'), '// TAMPERED\n', 'utf8');
      return { isError: false, content: 'mutated' };
    });
    expect(bashTamper.isError).toBe(true);
    expect(bashTamper.content).toContain('rolledBack: tests/nested/deep.test.mjs');
    expect(readFileSync(join(repoRoot, 'tests/nested/deep.test.mjs'), 'utf8')).toBe(originalDeepTest);

    // Control check: editing src/service.mjs (inside T-SVC lease, outside `tests` directory lock) succeeds
    const validEdit = await harness.dispatchTool('write', { file_path: 'src/service.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'src/service.mjs'), 'export function getVersion() { return 2; }\n', 'utf8');
      return { isError: false, content: 'updated service' };
    });
    expect(validEdit.isError).toBe(false);
  });

  it('rejects directories/escapes, preserves `..dotfile`, resolves symlinks, and normalizes Win32 backslashes in toCanonicalBaseRelPath (source & compiled bundle parity)', async () => {
    const workDir = makeTempDir('berry-w70-canon-matrix-');
    const repoRoot = join(workDir, 'repo');
    const outsideFile = join(workDir, 'outside-secret.ts');
    mkdirSync(join(repoRoot, 'tests/nested'), { recursive: true });

    writeFileSync(outsideFile, 'export const secret = true;\n', 'utf8');
    writeFileSync(join(repoRoot, 'tests/locked.test.ts'), 'export const locked = true;\n', 'utf8');
    writeFileSync(join(repoRoot, 'tests/nested/deep.test.ts'), 'export const deep = true;\n', 'utf8');
    writeFileSync(join(repoRoot, '..dotfile.ts'), 'export const dotfile = true;\n', 'utf8');

    // Directory symlink, in-repo file symlink, and escaping symlink
    symlinkSync(join(repoRoot, 'tests'), join(repoRoot, 'tests-dir-link'));
    symlinkSync('locked.test.ts', join(repoRoot, 'tests/file-link.test.ts'));
    symlinkSync(outsideFile, join(repoRoot, 'tests/escape-link.test.ts'));

    // On POSIX, a filename containing literal `\` directly exercises path.relative(...).replace(/\\/g, '/')
    // On Win32, `tests\locked.test.ts` uses native backslash separators.
    const win32RelFixture = process.platform === 'win32' ? 'tests\\locked.test.ts' : 'tests\\win32-sep.test.ts';
    const win32Expected = process.platform === 'win32' ? 'tests/locked.test.ts' : 'tests/win32-sep.test.ts';
    const win32NestedFixture = process.platform === 'win32' ? 'tests\\nested\\deep.test.ts' : 'tests\\nested\\win32-deep.test.ts';
    const win32NestedExpected = process.platform === 'win32' ? 'tests/nested/deep.test.ts' : 'tests/nested/win32-deep.test.ts';
    if (process.platform !== 'win32') {
      writeFileSync(join(repoRoot, win32RelFixture), 'export const winSep = 1;\n', 'utf8');
      writeFileSync(join(repoRoot, win32NestedFixture), 'export const winDeep = 2;\n', 'utf8');
    }

    const hostMod = (await import(
      `${pathToFileURL(HOST_BUNDLE_PATH).href}?w70canon=${Date.now()}`
    )) as CompiledHostModule;

    for (const [label, fn] of [
      ['source toCanonicalBaseRelPath', toCanonicalBaseRelPath],
      ['compiled bundle toCanonicalBaseRelPath', hostMod.toCanonicalBaseRelPath],
    ] as const) {
      // Directories & directory symlinks MUST return null
      expect(fn(repoRoot, '.'), `${label}: repo root dir`).toBeNull();
      expect(fn(repoRoot, 'tests'), `${label}: base directory`).toBeNull();
      expect(fn(repoRoot, 'tests/nested'), `${label}: nested directory`).toBeNull();
      expect(fn(repoRoot, 'tests-dir-link'), `${label}: directory symlink`).toBeNull();

      // Missing files & repo escapes MUST return null
      expect(fn(repoRoot, 'tests/does-not-exist.test.ts'), `${label}: missing file`).toBeNull();
      expect(fn(repoRoot, '../outside-secret.ts'), `${label}: parent escape`).toBeNull();
      expect(fn(repoRoot, outsideFile), `${label}: absolute outside file`).toBeNull();
      expect(fn(repoRoot, 'tests/escape-link.test.ts'), `${label}: escaping symlink`).toBeNull();

      // Regular files, redundant segments, absolute in-repo paths, file symlinks, and ..dotfile MUST canonicalize cleanly
      expect(fn(repoRoot, 'tests/locked.test.ts'), `${label}: simple rel`).toBe('tests/locked.test.ts');
      expect(fn(repoRoot, './tests/./nested/../locked.test.ts'), `${label}: redundant segments`).toBe('tests/locked.test.ts');
      expect(fn(repoRoot, join(repoRoot, 'tests/locked.test.ts')), `${label}: absolute in-repo`).toBe('tests/locked.test.ts');
      expect(fn(repoRoot, 'tests/file-link.test.ts'), `${label}: in-repo symlink`).toBe('tests/locked.test.ts');
      expect(fn(repoRoot, '..dotfile.ts'), `${label}: ..dotfile`).toBe('..dotfile.ts');

      // Win32 backslash separators MUST normalize to POSIX forward slashes
      expect(fn(repoRoot, win32RelFixture), `${label}: backslash sep`).toBe(win32Expected);
      expect(fn(repoRoot, win32NestedFixture), `${label}: nested backslash sep`).toBe(win32NestedExpected);
    }
  });
});
