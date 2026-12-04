/**
 * v0.1.3 Real-World E2E Suite (93rd test suite):
 * 1. Greenfield draft-test first-green lock vs pre-existing baseCommitSha test lock
 * 2. filterClosureForProd prod exclusion vs TEST_INFRA_RE preservation
 * 3. C5_DEADLOCK consecutive firewall denial circuit breaker & /berry resume recovery
 * 4. slice_closeout sketch scoping & remediationUnitIds synthesis
 */
import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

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

interface WorkflowStartOpts {
  readonly script: string;
  readonly meta?: Record<string, unknown>;
  readonly args?: Record<string, unknown>;
  readonly cwd?: string;
}

interface WorkflowRunHandle {
  readonly id: string;
  readonly agentsStarted: number;
  readonly result: Promise<unknown>;
}

interface CompiledHostStore {
  readonly dbPath: string;
  readonly getActiveRun: (workspaceRoot: string) => {
    readonly runId: string;
    readonly tier: number;
    readonly state: string;
    readonly outcome: string | null;
    readonly baseCommitSha: string;
    readonly workspaceTreeEpoch: number;
  } | null;
  readonly runInShortTx: <T>(
    fn: (tx: {
      readonly getRun: (id: string) => {
        readonly runId: string;
        readonly tier: number;
        readonly state: string;
        readonly outcome: string | null;
        readonly baseCommitSha: string;
        readonly workspaceTreeEpoch: number;
      } | null;
      readonly listUnits: (id: string) => readonly {
        readonly unitId: string;
        readonly parentId: string | null;
        readonly kind: string;
        readonly isSketch: boolean;
        readonly status: string;
        readonly title: string;
        readonly reqIds: readonly string[];
      }[];
      readonly listOracles: (id: string) => readonly {
        readonly oracleId: string;
        readonly proofStatus: string;
        readonly dirtyEpoch: number;
        readonly provenEpoch: number | null;
      }[];
    }) => T,
  ) => T;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly pauseReasons: Map<string, string>;
  readonly disposeAllStores: () => void;
}

interface CompiledHostService {
  readonly getActiveRunSummary: (sessionId: string) => {
    readonly runId: string;
    readonly state: string;
    readonly pauseReason: string | null;
  } | null;
}

interface CompiledHostModule {
  readonly name: string;
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly MAX_CONSECUTIVE_FIREWALL_BLOCKS: number;
  readonly apply: (
    ctx: Record<string, unknown>,
    config?: Record<string, unknown>,
  ) => CompiledHostService;
  readonly acquireRetainedState: (pluginName: string) => { readonly state: CompiledHostState };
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
  readonly state?: string;
  readonly sliceCloseoutRequired?: string;
  readonly receipts?: readonly {
    readonly oracleId: string;
    readonly ok: boolean;
    readonly passedCount: number;
    readonly failedCount: number;
    readonly summary: string;
  }[];
}

interface AssessBody {
  readonly ok: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly checkpoint?: string;
  readonly verdict?: string;
  readonly workflowId?: string;
  readonly state?: string;
  readonly paused?: boolean;
  readonly pauseReason?: string;
  readonly remediationTasks?: readonly { readonly title: string; readonly reqIds: readonly string[] }[];
  readonly remediationUnitIds?: readonly string[];
}

const tempDirs: string[] = [];
const teardownCallbacks: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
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
  gitSync(root, ['config', 'user.name', 'Berry v013 Test']);
  gitSync(root, ['config', 'user.email', 'v013@berrycode.test']);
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
  readonly proofStatus: string;
  readonly provenEpoch: number | null;
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosureHashes: Record<string, string>;
} {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = ro
      .prepare(
        'SELECT proof_status, proven_epoch, locked_test_paths_json, locked_closure_hashes_json FROM oracles WHERE run_id = ? AND oracle_id = ?',
      )
      .get(runId, oracleId) as
      | {
          proof_status: string;
          proven_epoch: number | null;
          locked_test_paths_json: string;
          locked_closure_hashes_json: string;
        }
      | undefined;
    if (!row) throw new Error(`Oracle ${oracleId} not found for run ${runId}`);
    return {
      proofStatus: row.proof_status,
      provenEpoch: row.proven_epoch,
      lockedTestPaths: JSON.parse(row.locked_test_paths_json || '[]') as string[],
      lockedClosureHashes: JSON.parse(row.locked_closure_hashes_json || '{}') as Record<string, string>,
    };
  } finally {
    ro.close();
  }
}

function queryEvents(
  dbPath: string,
  runId: string,
  kind?: string,
): readonly { readonly kind: string; readonly payload: Record<string, unknown> }[] {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = (
      kind
        ? ro.prepare('SELECT kind, payload_json FROM events WHERE run_id = ? AND kind = ? ORDER BY seq ASC').all(runId, kind)
        : ro.prepare('SELECT kind, payload_json FROM events WHERE run_id = ? ORDER BY seq ASC').all(runId)
    ) as Array<{ kind: string; payload_json: string }>;
    return rows.map((r) => ({
      kind: r.kind,
      payload: JSON.parse(r.payload_json || '{}') as Record<string, unknown>,
    }));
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

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle = () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services: Record<string, unknown> = {
    agents: {
      get: () => undefined,
      list: () => [],
      bySession: () => undefined,
    },
    systemPrompt: {
      context: () => () => {},
    },
    sessionProjections: {
      register: () => () => {},
      appendPluginRecord: () => {},
    },
    goals: {
      create: async (opts: { readonly objective: string }) => ({
        id: 'goal-v013-e2e',
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: {
      start: (opts: WorkflowStartOpts) => workflowHandler(opts),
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

  /**
   * Dispatch through DSH's real `tools/pre-execute` -> `tools/execute` -> `tools/post-execute` pipeline.
   */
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
    setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle): void => {
      workflowHandler = fn;
    },
    emit: (event: string, ...args: unknown[]): void => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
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
  const hostMod = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?v013=${tag}-${Date.now()}`)) as CompiledHostModule;
  resetRetainedBucket(hostMod);

  const harness = createCompiledHostHarness();
  const service = hostMod.apply(harness.ctx, { dshHome, runAnalyzers: false });
  const { state } = hostMod.acquireRetainedState(hostMod.name);

  teardownCallbacks.push(() => {
    harness.dispose();
    resetRetainedBucket(hostMod);
  });

  return { hostMod, harness, service, state };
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

describe('v0.1.3 E2E: greenfield draft-test first-green lock, prod closure exclusion, C5_DEADLOCK breaker & slice_closeout scoping', () => {
  it('1. locks pre-existing baseCommitSha test immediately at lock_plan, allows editing untracked greenfield draft test before first green, and freezes it permanently after first green pass', async () => {
    const workDir = makeTempDir('berry-v013-t1-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalExistingTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { doubleVal } from '../src/existing.mjs';`,
      ``,
      `test('doubleVal multiplies by 2', () => {`,
      `  assert.equal(doubleVal(4), 8);`,
      `});`,
      ``,
    ].join('\n');

    const baseSha = initGitRepo(repoRoot, {
      'src/existing.mjs': 'export function doubleVal(n) { return n * 2; }\n',
      'tests/existing.test.mjs': originalExistingTest,
    });

    const { harness, state } = await bootCompiledHost(dshHome, 't1');
    const execCtx = makeExecCtx('sess-v013-t1', repoRoot);

    // Start Run so baseCommitSha captures HEAD (contains tests/existing.test.mjs, NOT tests/new-feature.test.mjs)
    const startText = await harness.runCommand('berry', 'Add greet feature while preserving existing doubleVal', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Add greet feature while preserving existing doubleVal'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    expect(startText).toContain('SCOPING');

    const store = state.stores.get(repoRoot);
    expect(store).toBeDefined();
    const run = store!.getActiveRun(repoRoot);
    expect(run).not.toBeNull();
    expect(run!.baseCommitSha).toBe(baseSha);
    const runId = run!.runId;

    // Create brand-new untracked/draft feature + test NOT in baseCommitSha
    const initialDraftTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { greet } from '../src/feature.mjs';`,
      ``,
      `test('draft greet test v1', () => {`,
      `  assert.equal(greet('world'), 'DRAFT_PLACEHOLDER');`,
      `});`,
      ``,
    ].join('\n');

    writeFiles(repoRoot, {
      'src/feature.mjs': 'export function greet(name) { return `todo:${name}`; }\n',
      'tests/new-feature.test.mjs': initialDraftTest,
    });

    // Lock plan with both pre-existing oracle (ORA-EXISTING) and greenfield draft oracle (ORA-DRAFT)
    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-EXIST', kind: 'REQ', statement: 'Preserve existing doubleVal behavior' },
            { reqId: 'REQ-NEW', kind: 'REQ', statement: 'Implement greet(name) returning Hello, <name>!' },
          ],
          units: [
            {
              unitId: 'T-NEW',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Implement greet and finalize greenfield draft test',
              reqIds: ['REQ-NEW'],
              allowedWriteGlobs: ['src/feature.mjs', 'tests/new-feature.test.mjs'],
            },
            {
              unitId: 'T-EXIST',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'Verify existing doubleVal module',
              reqIds: ['REQ-EXIST'],
              // Deliberately includes tests/new-feature.test.mjs to prove post-green block is R3_LOCKED_TEST (not R2_OUT_OF_LEASE)
              allowedWriteGlobs: ['src/existing.mjs', 'tests/new-feature.test.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-EXISTING',
              kind: 'unit',
              reqIds: ['REQ-EXIST'],
              argv: [process.execPath, '--test', 'tests/existing.test.mjs'],
              lockedTestPaths: ['tests/existing.test.mjs'],
            },
            {
              oracleId: 'ORA-DRAFT',
              kind: 'unit',
              reqIds: ['REQ-NEW'],
              argv: [process.execPath, '--test', 'tests/new-feature.test.mjs'],
              lockedTestPaths: ['tests/new-feature.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Both oracles start unproven (provenEpoch === null)
    expect(queryOracleRow(store!.dbPath, runId, 'ORA-EXISTING').provenEpoch).toBeNull();
    expect(queryOracleRow(store!.dbPath, runId, 'ORA-DRAFT').provenEpoch).toBeNull();

    // ------------------------------------------------------------------------
    // Part A: Pre-existing baseCommitSha test is locked IMMEDIATELY at lock_plan
    // ------------------------------------------------------------------------
    const preExecBlockExisting = await harness.dispatchTool(
      'edit',
      { file_path: 'tests/existing.test.mjs' },
      execCtx,
      () => ({ isError: false, content: 'should never reach leaf' }),
    );
    expect(preExecBlockExisting.isError).toBe(true);
    const existingBlockBody = parseJson<BlockedDecisionBody>(preExecBlockExisting);
    expect(existingBlockBody.blocked).toBe(true);
    expect(existingBlockBody.info?.code).toBe('FIREWALL_BLOCKED');
    expect(existingBlockBody.reason).toContain('R4_LOCKED_TEST');
    expect(existingBlockBody.info?.violations?.[0]?.code).toBe('R4_LOCKED_TEST');

    // Claim T-NEW first: without a lease a pathless bash is pre-denied (R2_OUT_OF_LEASE, V2-R04) and never reaches reconcile.
    const claimNew = parseJson<{ ok: boolean; unitId: string }>(
      await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-NEW' }, execCtx),
    );
    expect(claimNew).toMatchObject({ ok: true, unitId: 'T-NEW' });
    // Even if an indirect bash command mutates tests/existing.test.mjs on disk, post-dispatch reconcile rolls it back!
    const bashTamperExisting = await harness.dispatchTool(
      'bash',
      { command: 'echo "tampering existing test"' },
      execCtx,
      () => {
        writeFileSync(join(repoRoot, 'tests/existing.test.mjs'), '// TAMPERED\n', 'utf8');
        return { isError: false, content: 'mutated' };
      },
    );
    expect(bashTamperExisting.isError).toBe(true);
    expect(bashTamperExisting.content).toContain('rolledBack: tests/existing.test.mjs');
    expect(readFileSync(join(repoRoot, 'tests/existing.test.mjs'), 'utf8')).toBe(originalExistingTest);

    // ------------------------------------------------------------------------
    // Part B: Untracked draft test CAN be edited before first green pass (provenEpoch === null)
    // ------------------------------------------------------------------------

    const refinedDraftTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { greet } from '../src/feature.mjs';`,
      ``,
      `test('greet formats friendly message', () => {`,
      `  assert.equal(greet('Berry'), 'Hello, Berry!');`,
      `});`,
      ``,
    ].join('\n');

    const editDraftBeforeGreen = await harness.dispatchTool(
      'write',
      { file_path: 'tests/new-feature.test.mjs' },
      execCtx,
      () => {
        writeFileSync(join(repoRoot, 'tests/new-feature.test.mjs'), refinedDraftTest, 'utf8');
        return { isError: false, content: 'updated draft test' };
      },
    );
    expect(editDraftBeforeGreen.isError).toBe(false);
    expect(readFileSync(join(repoRoot, 'tests/new-feature.test.mjs'), 'utf8')).toBe(refinedDraftTest);

    // Implement src/feature.mjs to satisfy the refined draft test
    const writeFeature = await harness.dispatchTool(
      'write',
      { file_path: 'src/feature.mjs' },
      execCtx,
      () => {
        writeFileSync(join(repoRoot, 'src/feature.mjs'), 'export function greet(name) { return `Hello, ${name}!`; }\n', 'utf8');
        return { isError: false, content: 'implemented greet' };
      },
    );
    expect(writeFeature.isError).toBe(false);

    // First green submit_unit succeeds with recomputed draft closure hash and freezes provenEpoch != null
    const submitNew = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-NEW' }, execCtx),
    );
    expect(submitNew).toMatchObject({
      ok: true,
      unitId: 'T-NEW',
      unitStatus: 'done',
    });
    expect(submitNew.receipts?.[0]).toMatchObject({
      oracleId: 'ORA-DRAFT',
      ok: true,
      passedCount: 1,
    });

    const provenDraftOracle = queryOracleRow(store!.dbPath, runId, 'ORA-DRAFT');
    expect(provenDraftOracle.proofStatus).toBe('proven');
    expect(provenDraftOracle.provenEpoch).not.toBeNull();
    expect(Object.keys(provenDraftOracle.lockedClosureHashes)).toContain('tests/new-feature.test.mjs');

    // ------------------------------------------------------------------------
    // Part C: Once provenEpoch != null, tests/new-feature.test.mjs freezes PERMANENTLY
    // ------------------------------------------------------------------------
    const claimExist = parseJson<{ ok: boolean; unitId: string }>(
      await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-EXIST' }, execCtx),
    );
    expect(claimExist).toMatchObject({ ok: true, unitId: 'T-EXIST' });

    // Even though T-EXIST lists tests/new-feature.test.mjs in allowedWriteGlobs, R4_LOCKED_TEST blocks edits!
    const preExecBlockFrozen = await harness.dispatchTool(
      'edit',
      { file_path: 'tests/new-feature.test.mjs' },
      execCtx,
      () => ({ isError: false, content: 'should never reach leaf' }),
    );
    expect(preExecBlockFrozen.isError).toBe(true);
    const frozenBlockBody = parseJson<BlockedDecisionBody>(preExecBlockFrozen);
    expect(frozenBlockBody.blocked).toBe(true);
    expect(frozenBlockBody.info?.code).toBe('FIREWALL_BLOCKED');
    expect(frozenBlockBody.reason).toContain('R4_LOCKED_TEST');
    expect(frozenBlockBody.info?.violations?.[0]?.code).toBe('R4_LOCKED_TEST');

    // Indirect bash mutation against the now-frozen untracked test is rolled back to its exact first-green content!
    const bashTamperFrozen = await harness.dispatchTool(
      'bash',
      { command: 'echo "attempting post-green test tamper"' },
      execCtx,
      () => {
        writeFileSync(join(repoRoot, 'tests/new-feature.test.mjs'), '// WEAKENED AFTER GREEN\n', 'utf8');
        return { isError: false, content: 'mutated' };
      },
    );
    expect(bashTamperFrozen.isError).toBe(true);
    expect(bashTamperFrozen.content).toContain('rolledBack: tests/new-feature.test.mjs');
    expect(readFileSync(join(repoRoot, 'tests/new-feature.test.mjs'), 'utf8')).toBe(refinedDraftTest);
  });

  it('2. filterClosureForProd excludes prod files under broad allowedWriteGlobs while strictly preserving TEST_INFRA_RE configs (package.json & conftest.py) in lockedClosureHashes', async () => {
    const workDir = makeTempDir('berry-v013-t2-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalPkgJson = JSON.stringify({ name: 'services-app', type: 'module' }, null, 2) + '\n';
    const originalConftest = '# Shared pytest fixture configuration\nFIXTURE_LOCKED = True\n';

    initGitRepo(repoRoot, {
      'services/app/package.json': originalPkgJson,
      'services/app/conftest.py': originalConftest,
      'services/app/src/calc.mjs': 'export function add(a, b) { return a - b; }\n',
      'services/app/tests/calc.test.mjs': [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { add } from '../src/calc.mjs';`,
        ``,
        `test('add returns sum of operands', () => {`,
        `  assert.equal(add(7, 5), 12);`,
        `});`,
        ``,
      ].join('\n'),
    });

    const { harness, state } = await bootCompiledHost(dshHome, 't2');
    const execCtx = makeExecCtx('sess-v013-t2', repoRoot);

    await harness.runCommand('berry', 'Fix services/app calc addition bug', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fix services/app calc addition bug'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Lock plan with broad allowedWriteGlobs: ["services/app/**"]
    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-CALC', kind: 'REQ', statement: 'Fix add(a, b) in services/app/src/calc.mjs' }],
          units: [
            {
              unitId: 'T-CALC',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Fix calc.mjs under services/app/**',
              reqIds: ['REQ-CALC'],
              allowedWriteGlobs: ['services/app/**'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-CALC',
              kind: 'unit',
              reqIds: ['REQ-CALC'],
              argv: [process.execPath, '--test', 'services/app/tests/calc.test.mjs'],
              lockedTestPaths: ['services/app/tests/calc.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Inspect SQLite lockedClosureHashes directly:
    // - services/app/src/calc.mjs MUST be excluded (prod code inside allowedWriteGlobs)
    // - services/app/package.json, services/app/conftest.py, services/app/tests/calc.test.mjs MUST remain strictly locked
    const oraRow = queryOracleRow(store.dbPath, runId, 'ORA-CALC');
    const lockedKeys = Object.keys(oraRow.lockedClosureHashes);
    expect(lockedKeys).not.toContain('services/app/src/calc.mjs');
    expect(lockedKeys).toContain('services/app/package.json');
    expect(lockedKeys).toContain('services/app/conftest.py');
    expect(lockedKeys).toContain('services/app/tests/calc.test.mjs');

    // Claim unit T-CALC
    const claimRes = parseJson<{ ok: boolean; unitId: string }>(
      await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-CALC' }, execCtx),
    );
    expect(claimRes).toMatchObject({ ok: true, unitId: 'T-CALC' });

    // Editing services/app/package.json is strictly blocked (R4_LOCKED_TEST / closure) despite broad services/app/** lease
    const blockPkg = await harness.dispatchTool(
      'edit',
      { file_path: 'services/app/package.json' },
      execCtx,
      () => ({ isError: false, content: 'should never run' }),
    );
    expect(blockPkg.isError).toBe(true);
    const blockPkgBody = parseJson<BlockedDecisionBody>(blockPkg);
    expect(blockPkgBody.info?.code).toBe('FIREWALL_BLOCKED');
    expect(blockPkgBody.reason).toContain('R4_LOCKED_TEST');

    // Editing services/app/conftest.py is strictly blocked (R4_LOCKED_TEST / closure) despite broad services/app/** lease
    const blockConftest = await harness.dispatchTool(
      'edit',
      { file_path: 'services/app/conftest.py' },
      execCtx,
      () => ({ isError: false, content: 'should never run' }),
    );
    expect(blockConftest.isError).toBe(true);
    const blockConftestBody = parseJson<BlockedDecisionBody>(blockConftest);
    expect(blockConftestBody.info?.code).toBe('FIREWALL_BLOCKED');
    expect(blockConftestBody.reason).toContain('R4_LOCKED_TEST');

    // Indirect bash mutation of services/app/conftest.py is rolled back cleanly
    const bashTamperConftest = await harness.dispatchTool(
      'bash',
      { command: 'echo "tamper conftest"' },
      execCtx,
      () => {
        writeFileSync(join(repoRoot, 'services/app/conftest.py'), '# TAMPERED\n', 'utf8');
        return { isError: false, content: 'mutated' };
      },
    );
    expect(bashTamperConftest.isError).toBe(true);
    expect(bashTamperConftest.content).toContain('rolledBack: services/app/conftest.py');
    expect(readFileSync(join(repoRoot, 'services/app/conftest.py'), 'utf8')).toBe(originalConftest);

    // Editing prod file services/app/src/calc.mjs succeeds with zero firewall block or closure mismatch!
    const editCalc = await harness.dispatchTool(
      'write',
      { file_path: 'services/app/src/calc.mjs' },
      execCtx,
      () => {
        writeFileSync(join(repoRoot, 'services/app/src/calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
        return { isError: false, content: 'fixed calc.mjs' };
      },
    );
    expect(editCalc.isError).toBe(false);

    // submit_unit runs ORA-CALC and passes cleanly without closure mismatch on services/app/src/calc.mjs
    const submitCalc = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-CALC' }, execCtx),
    );
    expect(submitCalc).toMatchObject({
      ok: true,
      unitId: 'T-CALC',
      unitStatus: 'done',
    });
    expect(submitCalc.receipts?.[0]).toMatchObject({
      oracleId: 'ORA-CALC',
      ok: true,
      passedCount: 1,
    });
    expect(readFileSync(join(repoRoot, 'services/app/package.json'), 'utf8')).toBe(originalPkgJson);
    expect(readFileSync(join(repoRoot, 'services/app/conftest.py'), 'utf8')).toBe(originalConftest);
  });

  it('3. C5_DEADLOCK circuit breaker pauses active Run after MAX_CONSECUTIVE_FIREWALL_BLOCKS consecutive denials and recovers cleanly on /berry resume', async () => {
    const workDir = makeTempDir('berry-v013-t3-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/counter.mjs': 'export function inc(x) { return x; }\n',
      'src/outside.mjs': 'export const OUTSIDE = true;\n',
      'tests/counter.test.mjs': [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { inc } from '../src/counter.mjs';`,
        ``,
        `test('inc adds 1', () => {`,
        `  assert.equal(inc(41), 42);`,
        `});`,
        ``,
      ].join('\n'),
    });

    const { hostMod, harness, service, state } = await bootCompiledHost(dshHome, 't3');
    const execCtx = makeExecCtx('sess-v013-t3', repoRoot);
    const threshold = hostMod.MAX_CONSECUTIVE_FIREWALL_BLOCKS;
    expect(threshold).toBe(6);

    await harness.runCommand('berry', 'Fix counter increment with guarded lease', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fix counter increment with guarded lease'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-INC', kind: 'REQ', statement: 'inc(x) returns x + 1' }],
          units: [
            {
              unitId: 'T-INC',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Fix inc in src/counter.mjs',
              reqIds: ['REQ-INC'],
              allowedWriteGlobs: ['src/counter.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-INC',
              kind: 'unit',
              reqIds: ['REQ-INC'],
              argv: [process.execPath, '--test', 'tests/counter.test.mjs'],
              lockedTestPaths: ['tests/counter.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    const claimRes = parseJson<{ ok: boolean; unitId: string }>(
      await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-INC' }, execCtx),
    );
    expect(claimRes).toMatchObject({ ok: true, unitId: 'T-INC' });

    // V2-R07: 3 blocks + 1 allowed read MUST NOT wash the C5 counter; a legal in-lease write DOES reset it!
    for (let i = 0; i < 3; i += 1) {
      const res = await harness.dispatchTool('edit', { file_path: 'src/outside.mjs' }, execCtx, () => ({
        isError: false,
        content: 'unreachable',
      }));
      expect(res.isError).toBe(true);
      expect(parseJson<BlockedDecisionBody>(res).reason).not.toContain('C5_DEADLOCK');
    }
    const allowedRead = await harness.dispatchTool('read', { file_path: 'src/counter.mjs' }, execCtx, () => ({
      isError: false,
      content: 'read ok',
    }));
    expect(allowedRead.isError).toBe(false);
    // Legal dirty write inside active unit lease resets C5 firewall track
    const legalWrite = await harness.dispatchTool('edit', { file_path: 'src/counter.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'src/counter.mjs'), 'export const count = () => 1;\n', 'utf8');
      return { isError: false, content: 'legal write ok' };
    });
    expect(legalWrite.isError).toBe(false);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    // Now trigger `threshold` (6) consecutive firewall denials -> first 5 stay EXECUTING, 6th trips C5_DEADLOCK
    for (let attempt = 1; attempt < threshold; attempt += 1) {
      const blocked = await harness.dispatchTool('edit', { file_path: 'tests/counter.test.mjs' }, execCtx, () => ({
        isError: false,
        content: 'unreachable',
      }));
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).not.toContain('C5_DEADLOCK');
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');
    }

    // 6th consecutive block trips the C5_DEADLOCK breaker
    const breakerRes = await harness.dispatchTool('edit', { file_path: 'tests/counter.test.mjs' }, execCtx, () => ({
      isError: false,
      content: 'unreachable',
    }));
    expect(breakerRes.isError).toBe(true);
    const breakerBody = parseJson<BlockedDecisionBody>(breakerRes);
    expect(breakerBody.blocked).toBe(true);
    expect(breakerBody.info?.code).toBe('FIREWALL_BLOCKED');
    expect(breakerBody.reason).toContain('[C5_DEADLOCK]');
    expect(breakerBody.reason).toContain(`paused after ${threshold} consecutive firewall blocks`);

    // Verify durable SQLite state, in-memory pauseReasons, projection summary, and transition audit event
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('C5_DEADLOCK');
    expect(service.getActiveRunSummary(execCtx.sessionId)).toMatchObject({
      runId,
      state: 'PAUSED',
      pauseReason: 'C5_DEADLOCK',
    });
    const transitions = queryEvents(store.dbPath, runId, 'transition');
    const c5Event = transitions.find((e) => e.payload.to === 'PAUSED' && e.payload.pauseReason === 'C5_DEADLOCK');
    expect(c5Event).toBeDefined();
    expect(c5Event!.payload.from).toBe('EXECUTING');
    expect(c5Event!.payload.reason).toBe('C5_DEADLOCK');

    // Recover cleanly via /berry resume
    const resumeOut = await harness.runCommand('berry', 'resume', execCtx);
    expect(resumeOut).toContain(`Resumed run ${runId} (PAUSED -> EXECUTING)`);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');
    expect(state.pauseReasons.has(runId)).toBe(false);
    expect(service.getActiveRunSummary(execCtx.sessionId)).toMatchObject({
      runId,
      state: 'EXECUTING',
      pauseReason: null,
    });

    // Post-resume: counter was reset (1 single block does not re-trip) and legitimate edit + submit_unit succeed
    const postResumeSingleBlock = await harness.dispatchTool('edit', { file_path: 'src/outside.mjs' }, execCtx, () => ({
      isError: false,
      content: 'unreachable',
    }));
    expect(postResumeSingleBlock.isError).toBe(true);
    expect(parseJson<BlockedDecisionBody>(postResumeSingleBlock).reason).not.toContain('C5_DEADLOCK');
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    const fixCounter = await harness.dispatchTool('write', { file_path: 'src/counter.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'src/counter.mjs'), 'export function inc(x) { return x + 1; }\n', 'utf8');
      return { isError: false, content: 'fixed counter' };
    });
    expect(fixCounter.isError).toBe(false);

    const submitInc = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-INC' }, execCtx),
    );
    expect(submitInc).toMatchObject({
      ok: true,
      unitId: 'T-INC',
      unitStatus: 'done',
    });
    expect(submitInc.receipts?.[0]).toMatchObject({ oracleId: 'ORA-INC', ok: true, passedCount: 1 });
  });

  it('4. slice_closeout scopes assessment strictly to active Slice 1 without false-failing on unrefined Slice 2 sketch requirements, and returns synthesized remediationUnitIds cleanly', async () => {
    const workDir = makeTempDir('berry-v013-t4-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/billing.mjs': 'export function calcTotal(price, qty) { return 0; }\n',
      'src/invoice.mjs': 'export function formatInvoice() { throw new Error("not implemented until Slice 2"); }\n',
      'tests/billing.test.mjs': [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { calcTotal } from '../src/billing.mjs';`,
        ``,
        `test('calcTotal multiplies price and qty', () => {`,
        `  assert.equal(calcTotal(25, 4), 100);`,
        `});`,
        ``,
      ].join('\n'),
      'tests/invoice.test.mjs': [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { formatInvoice } from '../src/invoice.mjs';`,
        ``,
        `test('formatInvoice renders invoice header', () => {`,
        `  assert.equal(formatInvoice({ id: 'INV-1', total: 100 }), 'INV-1: 100');`,
        `});`,
        ``,
      ].join('\n'),
    });

    const { harness, state } = await bootCompiledHost(dshHome, 't4');
    const execCtx = makeExecCtx('sess-v013-t4', repoRoot);

    // Boot T3 UltraCode run
    const startText = await harness.runCommand(
      'ultracode',
      'Implement Slice 1 billing calculation and Slice 2 invoice export',
      execCtx,
    );
    expect(startText).toContain('T3');

    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // 1) Preflight (3 read-only agents, zero blocking questions) + record_clarification
    harness.setWorkflowHandler(async () => {
      for (const [idx, role] of ['codebase-mapper', 'requirement-decomposer', 'ambiguity-triager'].entries()) {
        harness.emit('session/event', {
          type: 'tool/executed',
          agentId: `pf-${role}`,
          toolName: 'read',
          payload: { callId: `pf-call-${idx + 1}` },
        });
      }
      return {
        id: 'wf-preflight-v013-t4',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Two modules: src/billing.mjs (Slice 1) and src/invoice.mjs (Slice 2).',
          candidateRequirements: [
            { reqId: 'REQ-S1', statement: 'Implement calcTotal(price, qty) in src/billing.mjs' },
            { reqId: 'REQ-S2', statement: 'Implement formatInvoice(inv) in src/invoice.mjs' },
          ],
          autoResolvedDecisions: [],
          blockingQuestions: [],
        }),
      };
    });

    const preflightRes = parseJson<{ ok: boolean; workflowId: string }>(
      await harness.callTool('berry_plan', { action: 'preflight' }, execCtx),
    );
    expect(preflightRes).toMatchObject({ ok: true, workflowId: 'wf-preflight-v013-t4' });

    const clarRes = parseJson(await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx));
    expect(clarRes).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // 2) lock_plan with Slice 1 (concrete task T-S1 -> REQ-S1, ORA-S1) AND unrefined Sketch Slice 2 (S-2 -> REQ-S2, ORA-S2)
    //    Notice REQ-S2 is active and ORA-S2 remains UNVERIFIED throughout Slice 1!
    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          sliceId: 'S-1',
          reqs: [
            { reqId: 'REQ-S1', kind: 'REQ', statement: 'Implement calcTotal(price, qty) in src/billing.mjs' },
            { reqId: 'REQ-S2', kind: 'REQ', statement: 'Implement formatInvoice(inv) in src/invoice.mjs (Slice 2)' },
          ],
          units: [
            {
              unitId: 'S-1',
              kind: 'slice',
              seq: 1,
              isSketch: false,
              title: 'Slice 1: Billing Core',
              reqIds: ['REQ-S1'],
            },
            {
              unitId: 'T-S1',
              parentId: 'S-1',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Implement calcTotal in src/billing.mjs',
              reqIds: ['REQ-S1'],
              allowedWriteGlobs: ['src/billing.mjs'],
            },
            {
              unitId: 'S-2',
              kind: 'slice',
              seq: 2,
              isSketch: true,
              title: 'Slice 2: Invoice Export (unrefined sketch)',
              reqIds: ['REQ-S2'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-S1',
              kind: 'unit',
              reqIds: ['REQ-S1'],
              argv: [process.execPath, '--test', 'tests/billing.test.mjs'],
              lockedTestPaths: ['tests/billing.test.mjs'],
            },
            {
              oracleId: 'ORA-S2',
              kind: 'unit',
              reqIds: ['REQ-S2'],
              argv: [process.execPath, '--test', 'tests/invoice.test.mjs'],
              lockedTestPaths: ['tests/invoice.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // 3) Claim & complete T-S1 -> ORA-S1 proven, ORA-S2 still unverified, S-1 moves to verifying, Run enters VERIFYING
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-S1' }, execCtx);
    await harness.dispatchTool('write', { file_path: 'src/billing.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'src/billing.mjs'), 'export function calcTotal(price, qty) { return price * qty; }\n', 'utf8');
      return { isError: false, content: 'implemented calcTotal' };
    });
    const submitS1 = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-S1' }, execCtx),
    );
    expect(submitS1).toMatchObject({
      ok: true,
      unitId: 'T-S1',
      unitStatus: 'done',
      state: 'VERIFYING',
      sliceCloseoutRequired: 'S-1',
    });
    expect(queryOracleRow(store.dbPath, runId, 'ORA-S1').proofStatus).toBe('proven');
    expect(queryOracleRow(store.dbPath, runId, 'ORA-S2').proofStatus).toBe('unverified');

    // ------------------------------------------------------------------------
    // Part A: slice_closeout finds a real Slice 1 gap -> synthesizes remediation unit & returns remediationUnitIds
    //         while STILL scoping wfArgs strictly to Slice 1 (REQ-S1 / ORA-S1 only, excluding REQ-S2 / ORA-S2)
    // ------------------------------------------------------------------------
    let capturedArgsRound1: Record<string, unknown> | undefined;
    harness.setWorkflowHandler(async (opts) => {
      capturedArgsRound1 = opts.args;
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-req-r1',
        toolName: 'read',
        payload: { callId: 'r1-read-1' },
      });
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-ev-r1',
        toolName: 'grep',
        payload: { callId: 'r1-grep-1' },
      });
      return {
        id: 'wf-slice-closeout-rem',
        agentsStarted: 2,
        result: Promise.resolve({
          completionPct: 70,
          verdict: 'REMEDIATION_REQUIRED',
          requirementAudit: [
            {
              reqId: 'REQ-S1',
              status: 'PARTIAL',
              evidenceRef: 'src/billing.mjs:1',
              gap: 'calcTotal should guard against negative price/qty inputs',
            },
          ],
          evidenceAudit: {
            allOraclesProvenAndFresh: true,
            antiSlopClean: true,
            blockingFindings: ['Missing input guard in calcTotal'],
          },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [
            {
              title: 'Guard negative operands in calcTotal',
              reason: 'Prevent negative billing totals in Slice 1',
              reqIds: ['REQ-S1'],
              priority: 'P0',
            },
          ],
        }),
      };
    });

    const remAssess = parseJson<AssessBody>(
      await harness.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
    );
    expect(remAssess).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'REMEDIATION_REQUIRED',
      state: 'EXECUTING',
      paused: false,
    });

    // Verify wfArgs scoped out Slice 2 sketch req/oracle even on remediation round
    expect((capturedArgsRound1?.requirements as Array<{ reqId: string }>).map((r) => r.reqId)).toEqual(['REQ-S1']);
    expect((capturedArgsRound1?.oracles as Array<{ oracleId: string }>).map((o) => o.oracleId)).toEqual(['ORA-S1']);
    expect(capturedArgsRound1?.pendingSketchSlices).toEqual(['S-2']);

    // Verify remediationUnitIds are cleanly returned and persisted in SQLite as claimable pending task units
    expect(remAssess.remediationUnitIds).toBeDefined();
    expect(remAssess.remediationUnitIds).toHaveLength(1);
    const remUnitId = remAssess.remediationUnitIds![0]!;
    expect(remUnitId).toMatch(/^rem-/);

    const persistedRemUnit = store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === remUnitId);
    expect(persistedRemUnit).toMatchObject({
      unitId: remUnitId,
      kind: 'task',
      isSketch: false,
      status: 'pending',
      title: 'Guard negative operands in calcTotal',
      reqIds: ['REQ-S1'],
    });

    // Claim, fix, and submit the synthesized remediation unit using its returned remediationUnitIds[0]
    const claimRem = parseJson<{ ok: boolean; unitId: string }>(
      await harness.callTool('berry_step', { action: 'claim_unit', unitId: remUnitId }, execCtx),
    );
    expect(claimRem).toMatchObject({ ok: true, unitId: remUnitId });

    await harness.dispatchTool('write', { file_path: 'src/billing.mjs' }, execCtx, () => {
      writeFileSync(
        join(repoRoot, 'src/billing.mjs'),
        'export function calcTotal(price, qty) {\n  if (price < 0 || qty < 0) throw new RangeError("non-negative required");\n  return price * qty;\n}\n',
        'utf8',
      );
      return { isError: false, content: 'guarded calcTotal' };
    });

    const submitRem = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: remUnitId }, execCtx),
    );
    expect(submitRem).toMatchObject({
      ok: true,
      unitId: remUnitId,
      unitStatus: 'done',
      state: 'VERIFYING',
    });

    // ------------------------------------------------------------------------
    // Part B: Re-run slice_closeout -> evaluates ONLY active Slice 1 (REQ-S1 / ORA-S1)
    //         and returns REFINE_NEXT_SLICE cleanly WITHOUT false-failing on unrefined S-2 (REQ-S2 / ORA-S2)!
    // ------------------------------------------------------------------------
    let capturedArgsRound2: Record<string, unknown> | undefined;
    harness.setWorkflowHandler(async (opts) => {
      capturedArgsRound2 = opts.args;
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-req-r2',
        toolName: 'read',
        payload: { callId: 'r2-read-1' },
      });
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-ev-r2',
        toolName: 'grep',
        payload: { callId: 'r2-grep-1' },
      });
      return {
        id: 'wf-slice-closeout-pass',
        agentsStarted: 2,
        result: Promise.resolve({
          completionPct: 100,
          verdict: 'REFINE_NEXT_SLICE',
          // Audits ONLY Slice 1 (REQ-S1); omits unrefined Slice 2 (REQ-S2) completely
          requirementAudit: [
            { reqId: 'REQ-S1', status: 'VERIFIED_100', evidenceRef: 'src/billing.mjs:1', evidenceSymbol: 'calcTotal', gap: '' },
          ],
          evidenceAudit: {
            allOraclesProvenAndFresh: true,
            antiSlopClean: true,
            blockingFindings: [],
          },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const passAssess = parseJson<AssessBody>(
      await harness.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
    );
    expect(passAssess).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'REFINE_NEXT_SLICE',
      state: 'SCOPING',
      paused: false,
    });
    expect(passAssess.remediationUnitIds).toBeUndefined();

    // Verify wfArgs contained ONLY active Slice 1 requirement & oracle, plus pendingSketchSlices: ['S-2']
    expect((capturedArgsRound2?.requirements as Array<{ reqId: string }>).map((r) => r.reqId)).toEqual(['REQ-S1']);
    expect((capturedArgsRound2?.oracles as Array<{ oracleId: string }>).map((o) => o.oracleId)).toEqual(['ORA-S1']);
    expect(capturedArgsRound2?.pendingSketchSlices).toEqual(['S-2']);

    // Verify Slice 1 is marked done, while Sketch Slice 2 and its unverified oracle remain untouched for refinement
    const finalUnits = store.runInShortTx((tx) => tx.listUnits(runId));
    expect(finalUnits.find((u) => u.unitId === 'S-1')?.status).toBe('done');
    expect(finalUnits.find((u) => u.unitId === 'S-2')).toMatchObject({ isSketch: true, status: 'sketch' });
    expect(queryOracleRow(store.dbPath, runId, 'ORA-S2').proofStatus).toBe('unverified');
  });
});
