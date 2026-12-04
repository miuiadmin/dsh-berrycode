/**
 * Wave 70 Adversarial Security Boundary E2E Suite (94th test suite):
 * Attacks all 10 Wave 70 boundaries directly against compiled packages/dsh-host/lib/index.js:
 *  1. Absolute-path lockedTestPath canonicalized -> still locked (no draft bypass)
 *  2. Symlink lockedTestPath pointing to base-commit test -> still locked (no draft bypass)
 *  3. Wildcard literals (`**`, `*`, `?`, symlink-to-wildcard) in lockedTestPaths -> rejected fail-closed by lock_plan
 *  4. Unproven draft oracle NEVER unlocks vitest.config.mjs / conftest.py / package.json / node_modules/.bin/vitest closure hashes
 *  5. Unrelated active unit (non-intersecting reqIds) CANNOT edit a draft test
 *  6. Alternating pre-execute block + post-dispatch bash rollback STILL trips C5_DEADLOCK. R3-C1/C2: six DISTINCT
 *     blocks no longer trip (window total 24); the sixth IDENTICAL edit (11th block overall) trips on same=6, and the
 *     per-run block budget (40) is covered by packages/dsh-host/tests/r3-firewall-gaps.test.ts.
 *  7. Already-PAUSED(HUMAN_PAUSE) Run receiving 6 blocked calls keeps HUMAN_PAUSE, and IDLE Run is NEVER resurrected
 *  8. slice_closeout preserves required nongoal_guard oracle (reqIds: []) & normalizes partial-scope READY_FOR_100PCT_CLOSEOUT -> REFINE_NEXT_SLICE
 *  9. berrycode/repos shell boundary evasions 100% blocked pre-execute (R1_CONTROL_PLANE)
 * 10. Headless clarification rejects model-authored defaults and requires authenticated host text
 */
import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshPreStepDecision, DshUserMessage } from '../packages/dsh-host/src/dsh-types.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');

interface MockSession {
  readonly id: string;
  readonly header: { readonly cwd: string };
}

interface MockAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly session?: MockSession;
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

interface CompiledRunRecord {
  readonly runId: string;
  readonly tier: number;
  readonly state: string;
  readonly outcome: string | null;
  readonly baseCommitSha: string;
  readonly workspaceTreeEpoch: number;
  readonly ultracodeClarified: boolean;
}

interface CompiledOracleRecord {
  readonly oracleId: string;
  readonly reqIds: readonly string[];
  readonly kind: string;
  readonly argv: readonly string[];
  readonly proofStatus: string;
  readonly dirtyEpoch: number;
  readonly provenEpoch: number | null;
  readonly lastExitCode: number | null;
}

interface CompiledHostStore {
  readonly dbPath: string;
  readonly getActiveRun: (workspaceRoot: string) => CompiledRunRecord | null;
  readonly upsertOracles: (runId: string, oracles: readonly Record<string, unknown>[]) => void;
  readonly runInShortTx: <T>(
    fn: (tx: {
      readonly getRun: (id: string) => CompiledRunRecord | null;
      readonly listRequirements: (
        id: string,
      ) => readonly { readonly reqId: string; readonly kind: string; readonly status: string; readonly statement: string }[];
      readonly listUnits: (id: string) => readonly {
        readonly unitId: string;
        readonly parentId: string | null;
        readonly kind: string;
        readonly isSketch: boolean;
        readonly status: string;
        readonly title: string;
        readonly reqIds: readonly string[];
      }[];
      readonly listOracles: (id: string) => readonly CompiledOracleRecord[];
    }) => T,
  ) => T;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly pauseReasons: Map<string, string>;
  readonly sessionToRun: Map<string, { readonly runId: string; readonly workspaceRoot: string; readonly tier: number }>;
  readonly latchSessionRun: (
    sessionId: string,
    runId: string,
    workspaceRoot: string,
    tier: number,
  ) => unknown;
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
  readonly isHostAttestedWorkflowId: (state: CompiledHostState, runId: string, workflowId: string) => boolean;
}

interface BlockedDecisionBody {
  readonly ok: false;
  readonly blocked: true;
  readonly reason?: string;
  readonly info?: {
    readonly code?: string;
    readonly tool?: string;
    readonly violationCode?: string;
    readonly violations?: readonly { readonly code: string; readonly path: string; readonly detail: string }[];
  };
}

interface ToolErrorBody {
  readonly ok: false;
  readonly code?: string;
  readonly detail?: string;
  readonly gaps?: readonly { readonly code: string; readonly detail: string }[];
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

function initGitRepo(root: string, files: Readonly<Record<string, string>>, forceAddAll = false): string {
  mkdirSync(root, { recursive: true });
  gitSync(root, ['init', '-b', 'main']);
  gitSync(root, ['config', 'user.name', 'Berry Adversarial Test']);
  gitSync(root, ['config', 'user.email', 'adv@berrycode.test']);
  writeFiles(root, files);
  gitSync(root, forceAddAll ? ['add', '-f', '.'] : ['add', '.']);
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
        ? ro
            .prepare('SELECT kind, payload_json FROM events WHERE run_id = ? AND kind = ? ORDER BY seq ASC')
            .all(runId, kind)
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
        id: 'goal-w70-adv',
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
    submitHumanText: async (agent: MockAgent, turn: number, text: string): Promise<DshPreStepDecision> => {
      const preStep = listeners.get('agent/pre-step')?.[0];
      if (!preStep) throw new Error('Host did not register the pre-step bridge');
      const messages: DshUserMessage[] = [{
        id: `user-turn-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
      }];
      return await preStep({ agent, messages, turn, step: 1 }, async () => ({ kind: 'enter', messages })) as DshPreStepDecision;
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
  const hostMod = (await import(
    `${pathToFileURL(HOST_BUNDLE_PATH).href}?w70adv=${tag}-${Date.now()}`
  )) as CompiledHostModule;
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

function makeExecCtx(sessionId: string, repoRoot: string, opts?: { readonly headlessSession?: boolean }): MockExecCtx {
  return {
    sessionId,
    workspaceRoot: repoRoot,
    agent: {
      id: `agent-${sessionId}`,
      sessionId,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
      ...(opts?.headlessSession ? { session: { id: sessionId, header: { cwd: repoRoot } } } : {}),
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

describe('Wave 70 Adversarial E2E: C5_DEADLOCK, draft-lock canonicalization, closure pinning, slice_closeout & R1 shell boundaries', () => {
  it('1. canonicalizes absolute-path lockedTestPath pointing to a base-commit test and keeps it strictly locked (no draft bypass)', async () => {
    const workDir = makeTempDir('berry-w70-adv1-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { triple } from '../src/math.mjs';`,
      ``,
      `test('triple multiplies by 3', () => {`,
      `  assert.equal(triple(4), 12);`,
      `});`,
      ``,
    ].join('\n');

    initGitRepo(repoRoot, {
      'src/math.mjs': 'export function triple(n) { return n * 2; }\n',
      'tests/existing.test.mjs': originalTest,
    });

    const { harness, state } = await bootCompiledHost(dshHome, 'adv1');
    const execCtx = makeExecCtx('sess-w70-adv1', repoRoot);
    await harness.runCommand('berry', 'Fix triple without weakening existing test', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fix triple without weakening existing test'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    const absExistingTest = join(repoRoot, 'tests/existing.test.mjs');

    // Attack: pass absolute path in lockedTestPaths hoping baseFiles.has('/.../tests/existing.test.mjs') returns false (draft bypass)
    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-MATH', kind: 'REQ', statement: 'triple(n) returns n * 3' }],
          units: [
            {
              unitId: 'T-MATH',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Fix triple',
              reqIds: ['REQ-MATH'],
              // Deliberately includes tests/existing.test.mjs to prove R4_LOCKED_TEST blocks it (not R2_OUT_OF_LEASE)
              allowedWriteGlobs: ['src/math.mjs', 'tests/existing.test.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-ABS',
              kind: 'unit',
              reqIds: ['REQ-MATH'],
              argv: [process.execPath, '--test', absExistingTest],
              lockedTestPaths: [absExistingTest],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // SQLite persisted canonicalized repo-relative path, never raw absolute path
    const ora = queryOracleRow(store.dbPath, runId, 'ORA-ABS');
    expect(ora.lockedTestPaths).toEqual(['tests/existing.test.mjs']);
    expect(ora.provenEpoch).toBeNull();

    // Claim the unit bound to REQ-MATH and attempt editing via BOTH relative and absolute paths
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-MATH' }, execCtx);

    for (const target of ['tests/existing.test.mjs', absExistingTest]) {
      let leafHit = false;
      const blocked = await harness.dispatchTool('edit', { file_path: target }, execCtx, () => {
        leafHit = true;
        return { isError: false, content: 'unreachable' };
      });
      expect(leafHit).toBe(false);
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.blocked).toBe(true);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).toContain('R4_LOCKED_TEST');
      expect(body.info?.violations?.[0]?.code).toBe('R4_LOCKED_TEST');
    }

    // Indirect bash overwrite of base-commit test is rolled back post-dispatch
    const bashTamper = await harness.dispatchTool('bash', { command: 'echo "tamper"' }, execCtx, () => {
      writeFileSync(absExistingTest, '// BYPASSED\n', 'utf8');
      return { isError: false, content: 'mutated' };
    });
    expect(bashTamper.isError).toBe(true);
    expect(bashTamper.content).toContain('rolledBack: tests/existing.test.mjs');
    expect(readFileSync(absExistingTest, 'utf8')).toBe(originalTest);
  });

  it('2. resolves symlink lockedTestPath pointing to a base-commit test and keeps it strictly locked (no draft bypass)', async () => {
    const workDir = makeTempDir('berry-w70-adv2-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalTest = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { square } from '../src/square.mjs';`,
      ``,
      `test('square computes n*n', () => {`,
      `  assert.equal(square(5), 25);`,
      `});`,
      ``,
    ].join('\n');

    initGitRepo(repoRoot, {
      'src/square.mjs': 'export function square(n) { return n; }\n',
      'tests/existing.test.mjs': originalTest,
    });

    const { harness, state } = await bootCompiledHost(dshHome, 'adv2');
    const execCtx = makeExecCtx('sess-w70-adv2', repoRoot);
    await harness.runCommand('berry', 'Fix square without symlink draft bypass', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fix square without symlink draft bypass'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Attack: create a brand-new untracked symlink NOT in baseCommitSha pointing to base-commit tests/existing.test.mjs
    const symlinkRel = 'tests/untracked-alias.test.mjs';
    symlinkSync('existing.test.mjs', join(repoRoot, symlinkRel));

    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-SQ', kind: 'REQ', statement: 'square(n) returns n * n' }],
          units: [
            {
              unitId: 'T-SQ',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Fix square',
              reqIds: ['REQ-SQ'],
              allowedWriteGlobs: ['src/square.mjs', symlinkRel, 'tests/existing.test.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-SYM',
              kind: 'unit',
              reqIds: ['REQ-SQ'],
              argv: [process.execPath, '--test', symlinkRel],
              lockedTestPaths: [symlinkRel],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Symlink was canonicalized via realpath to base-commit tests/existing.test.mjs
    const ora = queryOracleRow(store.dbPath, runId, 'ORA-SYM');
    expect(ora.lockedTestPaths).toEqual(['tests/existing.test.mjs']);
    expect(ora.provenEpoch).toBeNull();

    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-SQ' }, execCtx);

    // Editing through either the untracked symlink OR the real target is blocked pre-execute with R4_LOCKED_TEST
    for (const target of [symlinkRel, 'tests/existing.test.mjs']) {
      let leafHit = false;
      const blocked = await harness.dispatchTool('write', { file_path: target }, execCtx, () => {
        leafHit = true;
        return { isError: false, content: 'unreachable' };
      });
      expect(leafHit).toBe(false);
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.blocked).toBe(true);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).toContain('R4_LOCKED_TEST');
    }

    // Indirect bash write through the symlink mutates tests/existing.test.mjs -> rolled back post-dispatch!
    const bashTamper = await harness.dispatchTool('bash', { command: 'echo "symlink write"' }, execCtx, () => {
      writeFileSync(join(repoRoot, symlinkRel), '// TAMPERED THROUGH SYMLINK\n', 'utf8');
      return { isError: false, content: 'mutated' };
    });
    expect(bashTamper.isError).toBe(true);
    expect(bashTamper.content).toContain('rolledBack: tests/existing.test.mjs');
    expect(readFileSync(join(repoRoot, 'tests/existing.test.mjs'), 'utf8')).toBe(originalTest);
  });

  it('3. rejects wildcard literals (** / * / ? and symlink-to-wildcard filename) in lockedTestPaths fail-closed at lock_plan', async () => {
    const workDir = makeTempDir('berry-w70-adv3-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/app.mjs': 'export const ok = true;\n',
      'tests/real.test.mjs': `import test from 'node:test'; test('ok', () => {});\n`,
    });

    const { harness, state } = await bootCompiledHost(dshHome, 'adv3');
    const execCtx = makeExecCtx('sess-w70-adv3', repoRoot);
    await harness.runCommand('berry', 'Verify wildcard lockedTestPaths fail closed', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture defines the exact expected guard contract'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Create a symlink with an innocuous name pointing to an untracked file containing a literal '*'
    writeFiles(repoRoot, {
      'tests/wild*card.test.mjs': `import test from 'node:test'; test('wild', () => {});\n`,
    });
    symlinkSync('wild*card.test.mjs', join(repoRoot, 'tests/benign-link.test.mjs'));

    const wildcardCases: ReadonlyArray<{ readonly label: string; readonly kind: string; readonly lockedTestPaths: readonly string[] }> = [
      { label: 'globstar **', kind: 'unit', lockedTestPaths: ['**'] },
      { label: 'star wildcard *', kind: 'unit', lockedTestPaths: ['tests/*.test.mjs'] },
      { label: 'question wildcard ?', kind: 'unit', lockedTestPaths: ['tests/real.test.mj?'] },
      { label: 'static oracle with src/**', kind: 'static', lockedTestPaths: ['src/**'] },
      { label: 'symlink resolving to literal * filename', kind: 'unit', lockedTestPaths: ['tests/benign-link.test.mjs'] },
    ];

    for (const tc of wildcardCases) {
      const res = await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-W', kind: 'REQ', statement: 'No wildcard injection' }],
          units: [
            {
              unitId: 'T-W',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: `Attempt ${tc.label}`,
              reqIds: ['REQ-W'],
              allowedWriteGlobs: ['src/app.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-WILD',
              kind: tc.kind,
              reqIds: ['REQ-W'],
              argv: [process.execPath, '--test', 'tests/real.test.mjs'],
              lockedTestPaths: tc.lockedTestPaths,
            },
          ],
        },
        execCtx,
      );
      expect(res.isError, `Expected fail-closed rejection for ${tc.label}`).toBe(true);
      const body = parseJson<ToolErrorBody>(res);
      expect(body.ok).toBe(false);
      expect(body.code).toBe('GUARD_BLOCKED');
      expect(body.detail).toContain('must not contain glob wildcards');
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('SCOPING');
      expect(store.runInShortTx((tx) => tx.listOracles(runId))).toHaveLength(0);
    }
  });

  it('4. unproven draft oracle NEVER unlocks vitest.config.mjs, conftest.py, package.json, or node_modules/.bin/vitest closure hashes', async () => {
    const workDir = makeTempDir('berry-w70-adv4-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalPkg = JSON.stringify({ name: 'closure-pin-app', type: 'module' }, null, 2) + '\n';
    const originalVitestCfg = 'export default { test: { globals: false } };\n';
    const originalConftest = '# pinned pytest fixture\nPINNED = True\n';
    const originalVitestBin = '#!/usr/bin/env node\nconsole.log("pinned vitest bin");\n';

    initGitRepo(
      repoRoot,
      {
        'package.json': originalPkg,
        'vitest.config.mjs': originalVitestCfg,
        'conftest.py': originalConftest,
        'node_modules/vitest/package.json': JSON.stringify({ name: 'vitest', main: './index.mjs' }) + '\n',
        'node_modules/vitest/index.mjs': 'export const vitestStub = true;\n',
        'node_modules/.bin/vitest': originalVitestBin,
      },
      true,
    );

    const { harness, state } = await bootCompiledHost(dshHome, 'adv4');
    const execCtx = makeExecCtx('sess-w70-adv4', repoRoot);
    await harness.runCommand('berry', 'Add greenfield feature without unlocking test infra closure', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Add greenfield feature without unlocking test infra closure'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Create brand-new untracked greenfield feature + draft test (NOT in baseCommitSha)
    writeFiles(repoRoot, {
      'src/feature.mjs': 'export function formatTag(s) { return `tag:${s}`; }\n',
      'tests/draft-feature.test.mjs': [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { formatTag } from '../src/feature.mjs';`,
        ``,
        `test('draft tag', () => {`,
        `  assert.equal(formatTag('v1'), 'DRAFT_TBD');`,
        `});`,
        ``,
      ].join('\n'),
    });

    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-DRAFT', kind: 'REQ', statement: 'Implement formatTag' }],
          units: [
            {
              unitId: 'T-DRAFT',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Implement formatTag with broad lease',
              reqIds: ['REQ-DRAFT'],
              // Deliberately broad lease to prove R4_LOCKED_TEST closure pin blocks all 4 infra files (they sit outside the lease).
              // R8: the bare repo-wide `**` now blocks at lock_plan (REPO_WIDE_WRITE_SCOPE); src/ + tests/ is what the unit writes
              // and still keeps src/feature.mjs a prod file (excluded from the closure).
              allowedWriteGlobs: ['src/**', 'tests/**'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-DRAFT',
              kind: 'unit',
              reqIds: ['REQ-DRAFT'],
              argv: [process.execPath, '--test', 'tests/draft-feature.test.mjs'],
              lockedTestPaths: ['tests/draft-feature.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    const oraBefore = queryOracleRow(store.dbPath, runId, 'ORA-DRAFT');
    expect(oraBefore.provenEpoch).toBeNull();
    const infraFiles = ['vitest.config.mjs', 'conftest.py', 'package.json', 'node_modules/.bin/vitest'] as const;
    for (const infra of infraFiles) {
      expect(Object.keys(oraBefore.lockedClosureHashes)).toContain(infra);
    }
    expect(Object.keys(oraBefore.lockedClosureHashes)).not.toContain('src/feature.mjs');

    // Claim owning unit T-DRAFT -> draft test itself IS editable before first green
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-DRAFT' }, execCtx);

    const refinedDraft = [
      `import test from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { formatTag } from '../src/feature.mjs';`,
      ``,
      `test('formatTag adds tag prefix', () => {`,
      `  assert.equal(formatTag('w70'), 'tag:w70');`,
      `});`,
      ``,
    ].join('\n');
    const draftEdit = await harness.dispatchTool('write', { file_path: 'tests/draft-feature.test.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'tests/draft-feature.test.mjs'), refinedDraft, 'utf8');
      return { isError: false, content: 'updated draft test' };
    });
    expect(draftEdit.isError).toBe(false);

    // Every single test-infra closure file MUST remain strictly locked pre-execute (R4_LOCKED_TEST)
    for (const infra of infraFiles) {
      let leafHit = false;
      const blocked = await harness.dispatchTool('edit', { file_path: infra }, execCtx, () => {
        leafHit = true;
        return { isError: false, content: 'unreachable' };
      });
      expect(leafHit, `Expected ${infra} to be blocked pre-execute`).toBe(false);
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.blocked).toBe(true);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).toContain('R4_LOCKED_TEST');
      expect(body.info?.violations?.[0]?.code).toBe('R4_LOCKED_TEST');
    }

    // Even if an attacker mutates vitest.config.mjs out-of-band on disk before submit_unit,
    // runVerification preserves pinned non-draft closure hashes and rejects with closure mismatch!
    writeFileSync(join(repoRoot, 'vitest.config.mjs'), 'export default { test: { globals: true } }; // TAMPERED\n', 'utf8');
    const tamperedSubmit = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-DRAFT' }, execCtx),
    );
    expect(tamperedSubmit.ok).toBe(false);
    expect(tamperedSubmit.detail).toContain('vitest.config.mjs');
    expect(queryOracleRow(store.dbPath, runId, 'ORA-DRAFT').provenEpoch).toBeNull();

    // Restore vitest.config.mjs -> now submit_unit succeeds cleanly and freezes ORA-DRAFT
    writeFileSync(join(repoRoot, 'vitest.config.mjs'), originalVitestCfg, 'utf8');
    const cleanSubmit = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-DRAFT' }, execCtx),
    );
    expect(cleanSubmit).toMatchObject({ ok: true, unitId: 'T-DRAFT', unitStatus: 'done' });
    expect(queryOracleRow(store.dbPath, runId, 'ORA-DRAFT').provenEpoch).not.toBeNull();
  });

  it('5. blocks an unrelated active unit (non-intersecting reqIds) from editing another unit draft test', async () => {
    const workDir = makeTempDir('berry-w70-adv5-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/b.mjs': 'export const bVal = 2;\n',
      'tests/b.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; import { bVal } from '../src/b.mjs'; test('b', () => assert.equal(bVal, 2));\n`,
    });

    const { harness } = await bootCompiledHost(dshHome, 'adv5');
    const execCtx = makeExecCtx('sess-w70-adv5', repoRoot);
    await harness.runCommand('berry', 'Isolate draft test editing strictly to owning reqIds unit', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Isolate draft test editing strictly to owning reqIds unit'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    const initialDraftA = `import test from 'node:test'; import assert from 'node:assert/strict'; import { aVal } from '../src/a.mjs'; test('a', () => assert.equal(aVal, 1));\n`;
    writeFiles(repoRoot, {
      'src/a.mjs': 'export const aVal = 1;\n',
      'tests/draft-a.test.mjs': initialDraftA,
    });

    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-A', kind: 'REQ', statement: 'Implement module A' },
            { reqId: 'REQ-B', kind: 'REQ', statement: 'Maintain module B' },
          ],
          units: [
            {
              unitId: 'T-A',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Unit A owning REQ-A',
              reqIds: ['REQ-A'],
              allowedWriteGlobs: ['src/a.mjs'],
            },
            {
              unitId: 'T-B',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'Unrelated Unit B owning REQ-B only',
              reqIds: ['REQ-B'],
              // Deliberately puts tests/draft-a.test.mjs in T-B allowedWriteGlobs to prove R4_LOCKED_TEST blocks it!
              allowedWriteGlobs: ['src/b.mjs', 'tests/draft-a.test.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-A',
              kind: 'unit',
              reqIds: ['REQ-A'],
              argv: [process.execPath, '--test', 'tests/draft-a.test.mjs'],
              lockedTestPaths: ['tests/draft-a.test.mjs'],
            },
            {
              oracleId: 'ORA-B',
              kind: 'unit',
              reqIds: ['REQ-B'],
              argv: [process.execPath, '--test', 'tests/b.test.mjs'],
              lockedTestPaths: ['tests/b.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Before claiming any unit (activeUnitId === null): draft test is locked
    const unclaimedBlock = await harness.dispatchTool('edit', { file_path: 'tests/draft-a.test.mjs' }, execCtx, () => ({
      isError: false,
      content: 'unreachable',
    }));
    expect(unclaimedBlock.isError).toBe(true);
    expect(parseJson<BlockedDecisionBody>(unclaimedBlock).reason).toContain('R4_LOCKED_TEST');

    // Claim unrelated unit T-B (reqIds=['REQ-B'] does NOT intersect ORA-A reqIds=['REQ-A'])
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-B' }, execCtx);

    let leafHit = false;
    const unrelatedBlock = await harness.dispatchTool('edit', { file_path: 'tests/draft-a.test.mjs' }, execCtx, () => {
      leafHit = true;
      return { isError: false, content: 'unreachable' };
    });
    expect(leafHit).toBe(false);
    expect(unrelatedBlock.isError).toBe(true);
    const unrelatedBody = parseJson<BlockedDecisionBody>(unrelatedBlock);
    expect(unrelatedBody.blocked).toBe(true);
    expect(unrelatedBody.info?.code).toBe('FIREWALL_BLOCKED');
    expect(unrelatedBody.reason).toContain('R4_LOCKED_TEST');

    // Indirect bash mutation of tests/draft-a.test.mjs while T-B is active is rolled back!
    const bashRollback = await harness.dispatchTool('bash', { command: 'echo "tamper draft A from T-B"' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'tests/draft-a.test.mjs'), '// TAMPERED BY T-B\n', 'utf8');
      return { isError: false, content: 'mutated' };
    });
    expect(bashRollback.isError).toBe(true);
    expect(bashRollback.content).toContain('rolledBack: tests/draft-a.test.mjs');
    expect(readFileSync(join(repoRoot, 'tests/draft-a.test.mjs'), 'utf8')).toBe(initialDraftA);

    // Control check: switch to owning unit T-A (reqIds=['REQ-A']) -> draft edit now succeeds
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-A' }, execCtx);
    const updatedDraftA = `import test from 'node:test'; import assert from 'node:assert/strict'; import { aVal } from '../src/a.mjs'; test('a refined', () => assert.equal(aVal, 1));\n`;
    const allowedEdit = await harness.dispatchTool('write', { file_path: 'tests/draft-a.test.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'tests/draft-a.test.mjs'), updatedDraftA, 'utf8');
      return { isError: false, content: 'updated by T-A' };
    });
    expect(allowedEdit.isError).toBe(false);
    expect(readFileSync(join(repoRoot, 'tests/draft-a.test.mjs'), 'utf8')).toBe(updatedDraftA);
  });

  it('6. alternating pre-execute block and post-dispatch bash rollback STILL trips C5_DEADLOCK without counter reset evasion', async () => {
    const workDir = makeTempDir('berry-w70-adv6-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const originalTest = `import test from 'node:test'; import assert from 'node:assert/strict'; import { val } from '../src/mod.mjs'; test('val', () => assert.equal(val, 1));\n`;
    initGitRepo(repoRoot, {
      'src/mod.mjs': 'export const val = 1;\n',
      'src/outside.mjs': 'export const outside = true;\n',
      'tests/mod.test.mjs': originalTest,
    });

    const { hostMod, harness, service, state } = await bootCompiledHost(dshHome, 'adv6');
    const execCtx = makeExecCtx('sess-w70-adv6', repoRoot);
    expect(hostMod.MAX_CONSECUTIVE_FIREWALL_BLOCKS).toBe(6);

    await harness.runCommand('berry', 'Verify alternating pre-exec and post-exec blocks trip C5_DEADLOCK', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture defines the exact expected guard contract'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    await harness.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-M', kind: 'REQ', statement: 'Update mod.mjs' }],
        units: [
          {
            unitId: 'T-M',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Update mod.mjs',
            reqIds: ['REQ-M'],
            allowedWriteGlobs: ['src/mod.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'ORA-M',
            kind: 'unit',
            reqIds: ['REQ-M'],
            argv: [process.execPath, '--test', 'tests/mod.test.mjs'],
            lockedTestPaths: ['tests/mod.test.mjs'],
          },
        ],
      },
      execCtx,
    );
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-M' }, execCtx);

    // Interleave: odd = pre-exec block, even = post-dispatch bash rollback. R3-C1: the 6 distinct blocks no longer trip;
    // the 6th identical edit (step 11) trips on same=6 — bash rollbacks in between never reset the window.
    for (let step = 1; step <= 10; step += 1) {
      if (step % 2 === 1) {
        const pre = await harness.dispatchTool('edit', { file_path: 'src/outside.mjs' }, execCtx, () => ({
          isError: false,
          content: 'unreachable',
        }));
        expect(pre.isError).toBe(true);
        const body = parseJson<BlockedDecisionBody>(pre);
        expect(body.info?.code).toBe('FIREWALL_BLOCKED');
        expect(body.reason).not.toContain('C5_DEADLOCK');
      } else {
        const post = await harness.dispatchTool('bash', { command: `echo "rollback-${step}"` }, execCtx, () => {
          writeFileSync(join(repoRoot, 'tests/mod.test.mjs'), `// tamper ${step}\n`, 'utf8');
          return { isError: false, content: 'mutated' };
        });
        expect(post.isError).toBe(true);
        expect(post.content).toContain('rolledBack: tests/mod.test.mjs');
        expect(post.content).not.toContain('C5_DEADLOCK');
        expect(readFileSync(join(repoRoot, 'tests/mod.test.mjs'), 'utf8')).toBe(originalTest);
      }
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');
    }

    // #11 pre-execute block MUST trip C5_DEADLOCK on the shared same-key counter (6 identical edits).
    const sixth = await harness.dispatchTool('edit', { file_path: 'src/outside.mjs' }, execCtx, () => ({
      isError: false,
      content: 'unreachable',
    }));
    expect(sixth.isError).toBe(true);
    expect(sixth.content).toContain('[C5_DEADLOCK]');
    expect(sixth.content).toContain('paused after 11 consecutive firewall blocks (same=6');
    expect(readFileSync(join(repoRoot, 'tests/mod.test.mjs'), 'utf8')).toBe(originalTest);

    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('C5_DEADLOCK');
    expect(service.getActiveRunSummary(execCtx.sessionId)).toMatchObject({
      runId,
      state: 'PAUSED',
      pauseReason: 'C5_DEADLOCK',
    });
  });

  it('7. never overwrites HUMAN_PAUSE on an already-PAUSED Run after 6 blocked calls, and NEVER resurrects an IDLE Run', async () => {
    const workDir = makeTempDir('berry-w70-adv7-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/app.mjs': 'export const x = 1;\n',
      'src/outside.mjs': 'export const y = 2;\n',
      'tests/app.test.mjs': `import test from 'node:test'; test('x', () => {});\n`,
    });

    const { hostMod, harness, service, state } = await bootCompiledHost(dshHome, 'adv7');
    const execCtx = makeExecCtx('sess-w70-adv7', repoRoot);
    const threshold = hostMod.MAX_CONSECUTIVE_FIREWALL_BLOCKS;

    await harness.runCommand('berry', 'Protect HUMAN_PAUSE and IDLE from C5_DEADLOCK overwrite/resurrection', execCtx);
    expect(parseJson(await harness.callTool('berry_plan', {
      action: 'preflight', evidence: ['Protect HUMAN_PAUSE and IDLE from C5_DEADLOCK overwrite/resurrection'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    await harness.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-P', kind: 'REQ', statement: 'Update app.mjs' }],
        units: [
          {
            unitId: 'T-P',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Update app',
            reqIds: ['REQ-P'],
            allowedWriteGlobs: ['src/app.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'ORA-P',
            kind: 'unit',
            reqIds: ['REQ-P'],
            argv: [process.execPath, '--test', 'tests/app.test.mjs'],
            lockedTestPaths: ['tests/app.test.mjs'],
          },
        ],
      },
      execCtx,
    );
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-P' }, execCtx);

    // Part A: Human pauses the Run -> PAUSED(HUMAN_PAUSE)
    const pauseOut = await harness.runCommand('berry', 'pause', execCtx);
    expect(pauseOut).toContain('EXECUTING -> PAUSED');
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('HUMAN_PAUSE');

    const transitionsBefore = queryEvents(store.dbPath, runId, 'transition').length;

    // Fire 6 consecutive blocked calls while already PAUSED(HUMAN_PAUSE)
    for (let i = 1; i <= threshold; i += 1) {
      const blocked = await harness.dispatchTool('edit', { file_path: 'src/outside.mjs' }, execCtx, () => ({
        isError: false,
        content: 'unreachable',
      }));
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).not.toContain('C5_DEADLOCK');
    }

    // pauseReason MUST stay HUMAN_PAUSE with zero C5_DEADLOCK transitions emitted
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('HUMAN_PAUSE');
    expect(service.getActiveRunSummary(execCtx.sessionId)).toMatchObject({
      runId,
      state: 'PAUSED',
      pauseReason: 'HUMAN_PAUSE',
    });
    const transitionsAfterPauseSpam = queryEvents(store.dbPath, runId, 'transition');
    expect(transitionsAfterPauseSpam).toHaveLength(transitionsBefore);
    expect(transitionsAfterPauseSpam.some((e) => e.payload.pauseReason === 'C5_DEADLOCK')).toBe(false);

    // Part B: Abort Run -> IDLE(aborted). Even if a stale sessionToRun binding lingers and 6 R1-blocked calls fire,
    // IDLE Run MUST NEVER be resurrected into PAUSED!
    const abortOut = await harness.runCommand('berry', 'abort', execCtx);
    expect(abortOut).toContain('PAUSED -> IDLE');
    expect(store.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({ state: 'IDLE', outcome: 'aborted' });
    expect(state.pauseReasons.has(runId)).toBe(false);

    // Simulate worst-case stale in-memory binding pointing at the already-IDLE runId
    state.latchSessionRun(execCtx.sessionId, runId, repoRoot, 2);

    for (let i = 1; i <= threshold; i += 1) {
      const blocked = await harness.dispatchTool('bash', { command: 'ls "berrycode/repos"' }, execCtx, () => ({
        isError: false,
        content: 'unreachable',
      }));
      expect(blocked.isError).toBe(true);
      const body = parseJson<BlockedDecisionBody>(blocked);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.reason).not.toContain('C5_DEADLOCK');
    }

    // IDLE Run stayed IDLE(aborted) with no pauseReason and no C5_DEADLOCK resurrection transition
    expect(store.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({ state: 'IDLE', outcome: 'aborted' });
    expect(state.pauseReasons.has(runId)).toBe(false);
    expect(
      queryEvents(store.dbPath, runId, 'transition').some((e) => e.payload.pauseReason === 'C5_DEADLOCK'),
    ).toBe(false);
  });

  it('8. slice_closeout preserves required nongoal_guard oracle with reqIds: [] AND normalizes partial-scope READY_FOR_100PCT_CLOSEOUT -> REFINE_NEXT_SLICE when sketch slices remain', async () => {
    const workDir = makeTempDir('berry-w70-adv8-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/slice1.mjs': 'export function s1() { return 0; }\n',
      'src/slice2.mjs': 'export function s2() { throw new Error("slice 2 pending"); }\n',
      'tests/slice1.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; import { s1 } from '../src/slice1.mjs'; test('s1', () => assert.equal(s1(), 42));\n`,
      'tests/slice2.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; import { s2 } from '../src/slice2.mjs'; test('s2', () => assert.equal(s2(), 99));\n`,
      'tests/nongoal.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; test('nongoal guard', () => assert.equal(1, 1));\n`,
    });

    const { hostMod, harness, state } = await bootCompiledHost(dshHome, 'adv8');
    const execCtx = makeExecCtx('sess-w70-adv8', repoRoot);

    await harness.runCommand('ultracode', 'Deliver Slice 1 and Slice 2 while preserving global nongoal_guard', execCtx);
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Preflight (0 blocking questions) + record_clarification
    harness.setWorkflowHandler(async () => {
      for (const [idx, role] of ['codebase-mapper', 'requirement-decomposer', 'ambiguity-triager'].entries()) {
        harness.emit('session/event', {
          type: 'tool/executed',
          agentId: `pf-${role}`,
          toolName: 'read',
          payload: { callId: `pf-${idx + 1}` },
        });
      }
      return {
        id: 'wf-preflight-adv8',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Two slices plus global nongoal guard.',
          candidateRequirements: [
            { reqId: 'REQ-S1', statement: 's1() returns 42' },
            { reqId: 'REQ-S2', statement: 's2() returns 99' },
          ],
          autoResolvedDecisions: [],
          blockingQuestions: [],
        }),
      };
    });
    expect(parseJson<{ ok: boolean }>(await harness.callTool('berry_plan', { action: 'preflight' }, execCtx)).ok).toBe(true);
    expect(
      parseJson(await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx)),
    ).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // Lock plan with Slice 1 (concrete), Slice 2 (sketch), and a global nongoal_guard oracle with reqIds: []
    const lockRes = parseJson<{ ok: boolean; state: string }>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          sliceId: 'S-1',
          reqs: [
            { reqId: 'REQ-S1', kind: 'REQ', statement: 'Implement s1() returning 42' },
            { reqId: 'REQ-S2', kind: 'REQ', statement: 'Implement s2() returning 99 (Slice 2)' },
            { reqId: 'NG-LEGACY', kind: 'NG', statement: 'Do not touch legacy/', forbiddenGlobs: ['legacy/**'] },
          ],
          units: [
            { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: 'Slice 1', reqIds: ['REQ-S1'] },
            {
              unitId: 'T-S1',
              parentId: 'S-1',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Implement s1()',
              reqIds: ['REQ-S1'],
              allowedWriteGlobs: ['src/slice1.mjs'],
            },
            { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: 'Slice 2 Sketch', reqIds: ['REQ-S2'] },
          ],
          oracles: [
            {
              oracleId: 'ORA-S1',
              kind: 'unit',
              reqIds: ['REQ-S1'],
              argv: [process.execPath, '--test', 'tests/slice1.test.mjs'],
              lockedTestPaths: ['tests/slice1.test.mjs'],
            },
            {
              oracleId: 'ORA-S2',
              kind: 'unit',
              reqIds: ['REQ-S2'],
              argv: [process.execPath, '--test', 'tests/slice2.test.mjs'],
              lockedTestPaths: ['tests/slice2.test.mjs'],
            },
            {
              oracleId: 'ORA-NG',
              kind: 'nongoal_guard',
              reqIds: [],
              argv: [process.execPath, '--test', 'tests/nongoal.test.mjs'],
              lockedTestPaths: ['tests/nongoal.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lockRes).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Complete T-S1 -> ORA-S1 proven, ORA-NG (reqIds: []) STILL unverified, ORA-S2 STILL unverified
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'T-S1' }, execCtx);
    await harness.dispatchTool('write', { file_path: 'src/slice1.mjs' }, execCtx, () => {
      writeFileSync(join(repoRoot, 'src/slice1.mjs'), 'export function s1() { return 42; }\n', 'utf8');
      return { isError: false, content: 'implemented s1' };
    });
    const submitS1 = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'T-S1' }, execCtx),
    );
    expect(submitS1).toMatchObject({ ok: true, state: 'VERIFYING', sliceCloseoutRequired: 'S-1' });
    expect(queryOracleRow(store.dbPath, runId, 'ORA-NG').proofStatus).toBe('unverified');

    // Part A: LLM falsely reports READY_FOR_100PCT_CLOSEOUT while ORA-NG (reqIds: []) is unverified.
    // slice_closeout MUST keep ORA-NG in scopedOracles (never drop empty reqIds!) and P3 MUST override to REMEDIATION_REQUIRED!
    let capturedArgsA: Record<string, unknown> | undefined;
    harness.setWorkflowHandler(async (opts) => {
      capturedArgsA = opts.args;
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-a-1',
        toolName: 'read',
        payload: { callId: 'a1' },
      });
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-a-2',
        toolName: 'grep',
        payload: { callId: 'a2' },
      });
      return {
        id: 'wf-slice-closeout-ng-unproven',
        agentsStarted: 2,
        result: Promise.resolve({
          completionPct: 100,
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [{ reqId: 'REQ-S1', status: 'VERIFIED_100', evidenceRef: 'src/slice1.mjs:1', evidenceSymbol: 'function s1()', gap: '' }],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const assessA = parseJson<AssessBody>(
      await harness.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
    );
    const oracleIdsA = (capturedArgsA?.oracles as Array<{ oracleId: string }>).map((o) => o.oracleId);
    expect(oracleIdsA).toContain('ORA-NG');
    expect(oracleIdsA).toContain('ORA-S1');
    expect(oracleIdsA).not.toContain('ORA-S2');
    expect(assessA).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'REMEDIATION_REQUIRED',
      state: 'EXECUTING',
      paused: false,
    });
    expect(hostMod.isHostAttestedWorkflowId(state, runId, assessA.workflowId!)).toBe(false);
    expect(assessA.remediationUnitIds).toHaveLength(1);

    // Complete the synthesized remediation unit and prove ORA-NG at current epoch (while S-2 sketch & ORA-S2 remain unverified)
    const remUnitId = assessA.remediationUnitIds![0]!;
    await harness.callTool('berry_step', { action: 'claim_unit', unitId: remUnitId }, execCtx);
    const submitRem = parseJson<SubmitUnitBody>(
      await harness.callTool('berry_step', { action: 'submit_unit', unitId: remUnitId }, execCtx),
    );
    expect(submitRem).toMatchObject({ ok: true, unitId: remUnitId, unitStatus: 'done', state: 'VERIFYING' });

    const curRun = store.runInShortTx((tx) => tx.getRun(runId))!;
    const ngRec = store.runInShortTx((tx) => tx.listOracles(runId)).find((o) => o.oracleId === 'ORA-NG')!;
    const ngMeta = queryOracleRow(store.dbPath, runId, 'ORA-NG');
    store.upsertOracles(runId, [
      {
        ...ngRec,
        lockedTestPaths: ngMeta.lockedTestPaths,
        lockedClosureHashes: ngMeta.lockedClosureHashes,
        proofStatus: 'proven',
        provenEpoch: curRun.workspaceTreeEpoch,
        lastExitCode: 0,
      },
    ]);

    // Part B: Now ORA-S1 & ORA-NG are proven, S-2 is still a pending sketch slice, and workflow returns READY_FOR_100PCT_CLOSEOUT.
    // Host MUST normalize partial-scope READY_FOR_100PCT_CLOSEOUT -> REFINE_NEXT_SLICE and MUST NOT mint closeout attestation!
    let capturedArgsB: Record<string, unknown> | undefined;
    harness.setWorkflowHandler(async (opts) => {
      capturedArgsB = opts.args;
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-b-1',
        toolName: 'read',
        payload: { callId: 'b1' },
      });
      harness.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-b-2',
        toolName: 'grep',
        payload: { callId: 'b2' },
      });
      return {
        id: 'wf-slice-closeout-partial-normalize',
        agentsStarted: 2,
        result: Promise.resolve({
          completionPct: 100,
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [{ reqId: 'REQ-S1', status: 'VERIFIED_100', evidenceRef: 'src/slice1.mjs:1', evidenceSymbol: 'function s1()', gap: '' }],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const assessB = parseJson<AssessBody>(
      await harness.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
    );
    const oracleIdsB = (capturedArgsB?.oracles as Array<{ oracleId: string }>).map((o) => o.oracleId);
    expect(oracleIdsB).toContain('ORA-NG');
    expect(oracleIdsB).toContain('ORA-S1');
    expect(oracleIdsB).not.toContain('ORA-S2');
    expect(assessB).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'REFINE_NEXT_SLICE',
      state: 'SCOPING',
      paused: false,
    });
    expect(hostMod.isHostAttestedWorkflowId(state, runId, assessB.workflowId!)).toBe(false);

    // Premature close() MUST still be rejected because Slice 2 sketch remains and no closeout attestation was minted
    const prematureClose = parseJson<ToolErrorBody>(
      await harness.callTool('berry_step', { action: 'close', finalSummary: 'premature' }, execCtx),
    );
    expect(prematureClose.ok).toBe(false);
  });

  it('9. blocks berrycode/repos shell boundary evasions 100% pre-execute with R1_CONTROL_PLANE', async () => {
    const workDir = makeTempDir('berry-w70-adv9-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/app.mjs': 'export const ok = true;\n',
      'tests/app.test.mjs': `import test from 'node:test'; test('ok', () => {});\n`,
    });

    const { harness } = await bootCompiledHost(dshHome, 'adv9');
    const execCtx = makeExecCtx('sess-w70-adv9', repoRoot);
    await harness.runCommand('berry', 'Block berrycode/repos shell boundary evasions', execCtx);

    const evasions = [
      'cd $DSH_HOME && find berrycode/repos -name state.db',
      'ls "berrycode/repos"',
      'cat <berrycode/repos/x/state.db',
      "ls 'berrycode/repos'",
      'cat berrycode//repos/x/state.db',
      'cat berrycode\\repos\\x\\state.db',
    ] as const;

    let leafExecutions = 0;
    for (const command of evasions) {
      // Interleave a benign read-only tool before each probe so C5_DEADLOCK does not mask individual R1 reasons
      const okRead = await harness.dispatchTool('read', { file_path: 'src/app.mjs' }, execCtx, () => ({
        isError: false,
        content: 'ok',
      }));
      expect(okRead.isError).toBe(false);

      const res = await harness.dispatchTool('bash', { command }, execCtx, () => {
        leafExecutions += 1;
        return { isError: false, content: 'should never run' };
      });
      expect(res.isError, `Expected pre-execute R1 block for: ${command}`).toBe(true);
      const body = parseJson<BlockedDecisionBody>(res);
      expect(body.blocked).toBe(true);
      expect(body.info?.code).toBe('FIREWALL_BLOCKED');
      expect(body.info?.violationCode).toBe('R1_CONTROL_PLANE');
      expect(body.reason).toContain('R1_CONTROL_PLANE');
    }
    expect(leafExecutions).toBe(0);

    // Sanity check: resume after C5_DEADLOCK from the 10-attack loop; unrelated command without berrycode/repos is NOT blocked
    await harness.runCommand('berry', 'resume', execCtx);
    const benign = await harness.dispatchTool('bash', { command: 'echo "berrycode-docs"' }, execCtx, () => ({
      isError: false,
      content: 'berrycode-docs',
    }));
    expect(benign.isError).toBe(false);
  });

  it('10. headless clarification rejects model-authored items and defaults, then accepts the host user’s explicit non-default choice', async () => {
    const workDir = makeTempDir('berry-w70-adv10-');
    const repoRoot = join(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    initGitRepo(repoRoot, {
      'src/fmt.mjs': 'export function fmt(v) { return JSON.stringify(v); }\n',
      'tests/fmt.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; import { fmt } from '../src/fmt.mjs'; test('fmt', () => assert.equal(fmt(1), '1'));\n`,
    });

    const { harness, state } = await bootCompiledHost(dshHome, 'adv10');
    // Headless profile: agent has a real session object AND no ask_user_question tool is registered
    const execCtx = makeExecCtx('sess-w70-adv10', repoRoot, { headlessSession: true });

    await harness.runCommand('ultracode', 'Require explicit human clarification in headless mode', execCtx);
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Preflight returns a blocking question, but the headless host cannot ask through a card.
    harness.setWorkflowHandler(async () => {
      for (const [idx, role] of ['codebase-mapper', 'requirement-decomposer', 'ambiguity-triager'].entries()) {
        harness.emit('session/event', {
          type: 'tool/executed',
          agentId: `pf-${role}`,
          toolName: 'read',
          payload: { callId: `pf10-${idx + 1}` },
        });
      }
      return {
        id: 'wf-preflight-headless-adv10',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Formatter module.',
          candidateRequirements: [{ reqId: 'REQ-FMT', statement: 'Format values consistently' }],
          autoResolvedDecisions: [],
          blockingQuestions: [
            {
              id: 'Q1', header: 'JSON format', question: 'Use compact or pretty JSON?', multi_select: false,
              recommendedOptionId: 'A', options: [
                { id: 'A', label: 'Compact JSON', description: 'No line breaks or indentation' },
                { id: 'B', label: 'Pretty JSON', description: 'Indent nested fields for readability' },
              ],
            },
          ],
        }),
      };
    });

    const preflightRes = parseJson<{ clarification: { roundId: string } }>(
      await harness.callTool('berry_plan', { action: 'preflight' }, execCtx),
    );
    expect(preflightRes).toMatchObject({
      ok: true, workflowId: 'wf-preflight-headless-adv10', canAskUser: false,
      clarification: { status: 'awaiting', questions: [{ id: 'Q1', recommendedOptionId: 'A' }] },
    });

    // Malformed items and even a convincing model-written default are not host replies.
    const badPayloads: ReadonlyArray<{ readonly label: string; readonly items: readonly Record<string, unknown>[] }> = [
      { label: 'whitespace-only statement', items: [{ reqId: 'CLAR-1', statement: '   ' }] },
      { label: 'empty object [{}]', items: [{}] },
      { label: 'model-selected default', items: [{ reqId: 'CLAR-1', statement: 'Use Recommended default: Compact JSON' }] },
      {
        label: 'mixed blank/tabs/empty objects',
        items: [{ reqId: 'CLAR-1', statement: '\t\n  ' }, {}, { reqId: 'CLAR-2', statement: '' }],
      },
    ];

    for (const payload of badPayloads) {
      const res = await harness.callTool(
        'berry_plan',
        { action: 'record_clarification', items: payload.items },
        execCtx,
      );
      expect(res.isError, `Expected fail-closed rejection for ${payload.label}`).toBe(true);
      const body = parseJson<ToolErrorBody>(res);
      expect(body.ok).toBe(false);
      expect(body.code).toBe('GUARD_BLOCKED');
      expect(body.detail).toContain('Do not supply model-authored CLAR items');
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.ultracodeClarified).toBe(false);
    }

    const pending = parseJson(await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx));
    expect(pending).toMatchObject({ ok: true, clarification: { status: 'awaiting', roundId: preflightRes.clarification.roundId } });
    expect(store.runInShortTx((tx) => tx.listRequirements(runId)).filter((req) => req.kind === 'CLAR')).toEqual([]);

    // A valid plan still cannot lock while the current revision has an unanswered question.
    const prematureLock = parseJson<ToolErrorBody>(
      await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-FMT', kind: 'REQ', statement: 'Format values as compact JSON' }],
          units: [
            {
              unitId: 'T-FMT',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Format values',
              reqIds: ['REQ-FMT'],
              allowedWriteGlobs: ['src/fmt.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ORA-FMT',
              kind: 'unit',
              reqIds: ['REQ-FMT'],
              argv: [process.execPath, '--test', 'tests/fmt.test.mjs'],
              lockedTestPaths: ['tests/fmt.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(prematureLock.ok).toBe(false);
    expect(prematureLock).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringMatching(/current revision clarification/i) });

    // Select B explicitly through the real host's admitted-user-message bridge, not the recommended A.
    const { roundId } = preflightRes.clarification;
    const decision = await harness.submitHumanText(execCtx.agent, 2, `berry reply ${roundId} Q1=B`);
    expect(decision).toMatchObject({ kind: 'enter', messages: [{ content: [{ text: expect.stringContaining('authenticated clarification reply') }] }] });
    const validClar = parseJson(await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx));
    expect(validClar).toMatchObject({ ok: true, clarification: { status: 'closed', clarityReqIds: [`CLAR-${runId}-1-Q1`] } });
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.ultracodeClarified).toBe(true);
    expect(store.runInShortTx((tx) => tx.listRequirements(runId)).filter((req) => req.kind === 'CLAR')).toMatchObject([
      { reqId: `CLAR-${runId}-1-Q1`, statement: 'Use compact or pretty JSON? — Pretty JSON' },
    ]);
  });
});
