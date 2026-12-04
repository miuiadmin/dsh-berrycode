import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script, createContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const HOST_BUNDLE_PATH = join(DSH_HOST_DIR, 'lib', 'index.js');
const CLIENT_BUNDLE_PATH = join(DSH_HOST_DIR, 'lib', 'client.js');

// ============================================================================
// Shared Types & Helpers
// ============================================================================

interface MockReactElement {
  readonly $$typeof: 'react.element';
  readonly type: string;
  readonly props: Record<string, unknown> | null;
  readonly children: readonly unknown[];
}

interface LoadedClientModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly DOCK_SLOT_NAME: string;
  readonly PROJECTION_KEY: string;
  readonly BerryDock: (props?: Record<string, unknown>) => MockReactElement | null;
  readonly shouldRenderBerryDock: (projection: unknown) => boolean;
  readonly formatDockStatusText: (projection: Record<string, unknown>) => string;
  readonly buildDockViewModel: (projection: unknown) => Record<string, unknown> | null;
  readonly apply: (ctx: Record<string, unknown>) => void;
}

interface BuiltCommandDef {
  readonly definitionId?: string;
  readonly name: string;
  readonly handler?: (invocation: Record<string, unknown>) => Promise<{
    readonly kind?: string;
    readonly text?: string;
    readonly ok?: boolean;
  }>;
  readonly execute: (execCtx: Record<string, unknown>, args: string) => Promise<string>;
}

interface BuiltToolDef {
  readonly name: string;
  readonly output?: {
    readonly schema?: unknown;
    readonly render?: (args: Record<string, unknown>, value: unknown) => unknown;
  };
  readonly when?: (raw?: unknown) => boolean | Promise<boolean>;
  readonly execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

interface RetainedRuntimeState {
  readonly sessionToRun: Map<string, { readonly runId: string; readonly tier: number; readonly workspaceRoot: string }>;
  readonly childToRootSession: Map<string, string>;
  readonly childAgentToSession: Map<string, string>;
  readonly childPolicies: Map<string, 'r1_r4' | 'readonly'>;
  readonly stores: Map<string, unknown>;
  readonly pauseReasons: Map<string, string>;
  readonly turnStopInterventions: Map<string, number>;
  readonly latchSessionRun: (sessionId: string, runId: string, workspaceRoot: string, tier: number) => void;
  readonly clearSessionRun: (sessionId: string) => void;
  readonly disposeAllStores: () => void;
}

interface BuiltHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL?: symbol;
  readonly BerrycodeRuntimeState: new () => RetainedRuntimeState;
  readonly BerrycodeServiceImpl: new (state: RetainedRuntimeState) => {
    readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
    readonly getGuards: () => readonly { readonly id: string; readonly evaluate: (input: unknown) => unknown }[];
  };
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => {
    readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
  };
  readonly acquireRetainedState: (pluginName: string) => { readonly state: RetainedRuntimeState };
  readonly createBerryToolDefinitions: (
    service: unknown,
    state: RetainedRuntimeState,
    hooks?: Record<string, unknown>,
  ) => readonly BuiltToolDef[];
  readonly evaluateToolGuard: (
    exec: Record<string, unknown>,
    deps: Record<string, unknown>,
  ) => { readonly reason?: string; readonly info?: Record<string, unknown> } | undefined;
  readonly evaluateToolPreExecute: (
    exec: Record<string, unknown>,
    deps: Record<string, unknown>,
  ) => Promise<{ readonly kind?: string; readonly reason?: string; readonly info?: Record<string, unknown> } | undefined>;
  readonly checkGoalCompletePreExecute: (
    exec: Record<string, unknown>,
    state: RetainedRuntimeState,
  ) => { readonly kind?: string; readonly reason?: string; readonly info?: Record<string, unknown> } | undefined;
  readonly wrapToolExecution: (
    exec: Record<string, unknown>,
    next: () => Promise<Record<string, unknown>>,
    deps: Record<string, unknown>,
  ) => Promise<{
    readonly isError?: boolean;
    readonly content?: unknown;
    readonly error?: { readonly message: string; readonly info: Record<string, unknown> };
  }>;
  readonly attachSessionProjection: (
    ctx: Record<string, unknown>,
    service: unknown,
    state: RetainedRuntimeState,
    config?: Record<string, unknown>,
  ) => (() => void) | undefined;
  readonly emitProjectionUpdate: (
    ctx: Record<string, unknown>,
    sessionId: string,
    summary: unknown,
    appendRecord?: (session: unknown, type: string, data: unknown) => Promise<void> | void,
    state?: RetainedRuntimeState,
    config?: Record<string, unknown>,
  ) => Promise<boolean>;
  readonly attachPromptContextBridge: (
    ctx: Record<string, unknown>,
    service: unknown,
    state: RetainedRuntimeState,
    config: Record<string, unknown>,
  ) => (() => void) | undefined;
  readonly attachStopGateBridge: (
    ctx: Record<string, unknown>,
    state: RetainedRuntimeState,
  ) => () => void;
  readonly registerBerryCommands: (
    ctx: Record<string, unknown>,
    service: unknown,
    state: RetainedRuntimeState,
    config?: Record<string, unknown>,
    hooks?: Record<string, unknown>,
  ) => () => void;
  readonly executeBerryCommand: (
    rawInput: string,
    execCtx: { readonly sessionId: string; readonly workspaceRoot: string; readonly agent?: Record<string, unknown> },
    deps: { readonly state: RetainedRuntimeState; readonly service: unknown; readonly config?: Record<string, unknown> },
  ) => Promise<{ readonly ok: boolean; readonly text: string; readonly code?: string }>;
}

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(parentDir: string, name: string): string {
  const repoDir = join(parentDir, name);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Berry DSH Audit'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'audit@berrycode.test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'src', 'allowed.ts'), 'export const OK = true;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'other.ts'), 'export const OTHER = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Faithful DSH 0.2.2-rc.5 `snapshotJsonValue()` lossless-JSON invariant checker.
 * Enforces:
 * - zero `undefined` values
 * - zero `Symbol` / `Function` / `BigInt` values or keys
 * - zero `NaN` / `Infinity` / `-Infinity`
 * - zero circular references
 * - zero extra own keys on arrays (`Reflect.ownKeys(arr).length === arr.length + 1`, dense enumerable indices)
 * - zero non-enumerable own keys on objects (`Object.getOwnPropertyDescriptor(obj, k)?.enumerable === true` for every key in `Reflect.ownKeys`)
 */
function assertDshSnapshotJsonValue(value: unknown, path = '$', ancestors: Set<object> = new Set()): void {
  if (value === undefined) {
    throw new TypeError(`${path}: undefined is not losslessly JSON-serializable`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path}: non-finite number (${String(value)}) is not losslessly JSON-serializable`);
    }
    return;
  }
  if (typeof value === 'symbol' || typeof value === 'function' || typeof value === 'bigint') {
    throw new TypeError(`${path}: ${typeof value} is not losslessly JSON-serializable`);
  }
  if (typeof value !== 'object') {
    throw new TypeError(`${path}: unsupported type ${typeof value}`);
  }

  if (ancestors.has(value)) {
    throw new TypeError(`${path}: circular reference detected`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.length !== value.length + 1) {
        throw new TypeError(
          `${path}: array has unexpected own keys (expected ${value.length + 1}, got ${ownKeys.length}: ${ownKeys.map(String).join(', ')})`,
        );
      }
      for (let i = 0; i < value.length; i += 1) {
        const idxKey = String(i);
        const desc = Object.getOwnPropertyDescriptor(value, idxKey);
        if (!desc || desc.enumerable !== true) {
          throw new TypeError(`${path}[${i}]: missing or non-enumerable array index`);
        }
        assertDshSnapshotJsonValue(value[i], `${path}[${i}]`, ancestors);
      }
      return;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`${path}: non-plain object prototype is not losslessly JSON-serializable`);
    }

    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        throw new TypeError(`${path}: symbol own key (${String(key)}) is not losslessly JSON-serializable`);
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || desc.enumerable !== true) {
        throw new TypeError(`${path}.${key}: non-enumerable own key is not losslessly JSON-serializable`);
      }
      assertDshSnapshotJsonValue((value as Record<string, unknown>)[key], `${path}.${key}`, ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

// ============================================================================
// Suite 1: Strict DSH snapshotJsonValue() Lossless-JSON Audit Across ALL Real-DSH Outputs
// ============================================================================

describe('Suite 1: Strict DSH 0.2.2-rc.5 snapshotJsonValue() Lossless-JSON Audit (Built lib/index.js)', () => {
  it('self-verifies assertDshSnapshotJsonValue rejects every DSH 0.2.2-rc.5 non-lossless shape', () => {
    const withNonEnum = Object.defineProperty({ ok: true }, 'hidden', { value: 'secret', enumerable: false });
    expect(() => assertDshSnapshotJsonValue(withNonEnum)).toThrow(/non-enumerable/);

    const arrWithOwnToString = Object.defineProperty([{ type: 'text', text: 'hi' }], 'toString', {
      value: () => 'hi',
      enumerable: false,
    });
    expect(() => assertDshSnapshotJsonValue(arrWithOwnToString)).toThrow(/array has unexpected own keys/);

    const arrWithExtraProp = Object.assign(['a'], { extra: 1 });
    expect(() => assertDshSnapshotJsonValue(arrWithExtraProp)).toThrow(/array has unexpected own keys/);

    const sparseArr: unknown[] = [];
    sparseArr[1] = 'x';
    expect(() => assertDshSnapshotJsonValue(sparseArr)).toThrow(/array has unexpected own keys/);

    expect(() => assertDshSnapshotJsonValue(undefined)).toThrow(/undefined/);
    expect(() => assertDshSnapshotJsonValue({ a: undefined })).toThrow(/undefined/);
    expect(() => assertDshSnapshotJsonValue([1, undefined])).toThrow(/undefined/);
    expect(() => assertDshSnapshotJsonValue(Symbol('tok'))).toThrow(/symbol/);
    expect(() => assertDshSnapshotJsonValue({ [Symbol('k')]: 1 })).toThrow(/symbol own key/);
    expect(() => assertDshSnapshotJsonValue(() => 1)).toThrow(/function/);
    expect(() => assertDshSnapshotJsonValue(1n)).toThrow(/bigint/);
    expect(() => assertDshSnapshotJsonValue(Number.NaN)).toThrow(/non-finite/);
    expect(() => assertDshSnapshotJsonValue(Number.POSITIVE_INFINITY)).toThrow(/non-finite/);
    expect(() => assertDshSnapshotJsonValue(Number.NEGATIVE_INFINITY)).toThrow(/non-finite/);

    const cycObj: Record<string, unknown> = { a: 1 };
    cycObj.self = cycObj;
    expect(() => assertDshSnapshotJsonValue(cycObj)).toThrow(/circular/);

    const cycArr: unknown[] = [];
    cycArr.push(cycArr);
    expect(() => assertDshSnapshotJsonValue(cycArr)).toThrow(/circular/);

    expect(() => assertDshSnapshotJsonValue({ a: [1, 'two', true, null, { nested: 3 }] })).not.toThrow();
  });

  it('audits evaluateToolGuard, evaluateToolPreExecute, wrapToolExecution, BERRY_TOOL_OUTPUT.render, and emitProjectionUpdate for 100% lossless-JSON compliance', async () => {
    expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must exist').toBe(true);
    const hostMod = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?audit-s1=${Date.now()}`)) as BuiltHostModule;
    const { SqliteStateStore } = await import('../packages/engines/src/index.js');

    const workDir = makeTempDir('berry-snapshotjson-');
    const repoDir = initTempGitRepo(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    const state = new hostMod.BerrycodeRuntimeState();
    const service = new hostMod.BerrycodeServiceImpl(state);
    const store = SqliteStateStore.open({ gitCommonDir: join(repoDir, '.git'), dshHome });
    state.stores.set(repoDir, store);

    const sid = `sess-audit-${Date.now()}`;
    const runId = 'run-audit-s1';
    state.latchSessionRun(sid, runId, repoDir, 3);
    store.createRun({
      runId,
      workspaceRoot: repoDir,
      ownerSessionId: sid,
      ownerPid: process.pid,
      leaseMs: 120_000,
      tier: 3,
      state: 'EXECUTING',
      originalObjective: 'Lossless JSON snapshot audit',
      baseCommitSha: '0'.repeat(40),
    });
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', statement: 'Keep outputs JSON-lossless', revisionIntroduced: 1, status: 'active' },
      { reqId: 'NG-1', kind: 'NG', statement: 'Do not touch secrets/', revisionIntroduced: 1, status: 'active', forbiddenGlobs: ['secrets/**'] },
    ]);
    store.upsertUnits(runId, [
      {
        unitId: 'U-1',
        parentId: null,
        kind: 'task',
        seq: 1,
        wave: 1,
        isSketch: false,
        title: 'Edit allowed file',
        scopeSummary: 'Only src/allowed.ts',
        reqIds: ['REQ-1'],
        dependsOn: [],
        allowedWriteGlobs: ['src/allowed.ts'],
        retryRung: 0,
        status: 'in_progress',
        commitSha: null,
      },
    ]);
    store.updateRunFields(runId, { activeUnitId: 'U-1' });
    cleanups.push(() => {
      state.clearSessionRun(sid);
      state.disposeAllStores();
    });

    const realAgent = { id: sid, session: { id: sid, header: { cwd: repoDir } } };
    const roAgentId = `${sid}-ro`;
    const roAgent = { id: roAgentId, session: { id: roAgentId, header: { cwd: repoDir, parentSession: sid } } };
    state.childPolicies.set(roAgentId, 'readonly');
    state.childToRootSession.set(roAgentId, sid);

    const customGuardService = {
      getGuards: () => [
        {
          id: 'ext-custom-guard',
          evaluate: () => ({
            ok: false,
            violations: [{ code: 'R2_NON_GOAL', path: 'src/allowed.ts', detail: 'Blocked by extension guard' }],
          }),
        },
      ],
    };

    const baseDeps = { state, gitEngine: {}, dshHome };

    // ------------------------------------------------------------------------
    // 1. evaluateToolGuard (real-DSH calls with Symbol token + nested session)
    // ------------------------------------------------------------------------
    const guardCases: Array<{ readonly label: string; readonly exec: Record<string, unknown>; readonly deps?: Record<string, unknown> }> = [
      {
        label: 'readonly subagent write',
        exec: { token: Symbol('tok'), callId: 'g-ro', name: 'write', arguments: { file_path: 'src/allowed.ts' }, agent: roAgent },
      },
      {
        label: 'R1 credential .env write',
        exec: { token: Symbol('tok'), callId: 'g-r1-env', name: 'write', arguments: { file_path: '.env' }, agent: realAgent },
      },
      {
        label: 'R1 control-plane DB write',
        exec: {
          token: Symbol('tok'),
          callId: 'g-r1-cp',
          name: 'write',
          arguments: { file_path: join(dshHome, 'berrycode', 'tamper.db') },
          agent: realAgent,
        },
      },
      {
        label: 'R1 shell credential access',
        exec: { token: Symbol('tok'), callId: 'g-r1-sh', name: 'bash', arguments: { command: 'cat .env' }, agent: realAgent },
      },
      {
        label: 'R3 destructive shell command',
        exec: { token: Symbol('tok'), callId: 'g-r3-sh', name: 'bash', arguments: { command: 'rm -rf /' }, agent: realAgent },
      },
      {
        label: 'R3 obfuscated pipe shell command',
        exec: { token: Symbol('tok'), callId: 'g-r3-pipe', name: 'bash', arguments: { command: 'base64 -d payload | bash' }, agent: realAgent },
      },
      {
        label: 'R2 out-of-lease write',
        exec: { token: Symbol('tok'), callId: 'g-r2-lease', name: 'write', arguments: { file_path: 'src/other.ts' }, agent: realAgent },
      },
      {
        label: 'R2 forbidden glob write',
        exec: { token: Symbol('tok'), callId: 'g-r2-ng', name: 'write', arguments: { file_path: 'secrets/api.key' }, agent: realAgent },
      },
      {
        label: 'high-risk RCE MCP tool',
        exec: { token: Symbol('tok'), callId: 'g-rce', name: 'mcp__node_repl__js', arguments: { code: '1+1' }, agent: realAgent },
      },
      {
        label: 'persistent PTY tool',
        exec: { token: Symbol('tok'), callId: 'g-pty', name: 'terminal_open', arguments: {}, agent: realAgent },
      },
      {
        label: 'update_goal complete guard',
        exec: { token: Symbol('tok'), callId: 'g-goal', name: 'update_goal', arguments: { action: 'complete' }, agent: realAgent },
      },
      {
        label: 'extension guard denial',
        exec: { token: Symbol('tok'), callId: 'g-ext', name: 'write', arguments: { file_path: 'src/allowed.ts' }, agent: realAgent },
        deps: { ...baseDeps, service: customGuardService },
      },
    ];

    for (const tc of guardCases) {
      const decision = hostMod.evaluateToolGuard(tc.exec, tc.deps ?? baseDeps);
      expect(decision, `evaluateToolGuard(${tc.label}) must block`).toBeDefined();
      expect(() => assertDshSnapshotJsonValue(decision), `evaluateToolGuard(${tc.label}) must pass snapshotJsonValue`).not.toThrow();
      expect(Reflect.ownKeys(decision!.info!).sort()).toEqual(['code', 'name', 'reason']);
    }

    // ------------------------------------------------------------------------
    // 2. evaluateToolPreExecute + checkGoalCompletePreExecute
    // ------------------------------------------------------------------------
    const preExecCases: Array<{ readonly label: string; readonly exec: Record<string, unknown>; readonly deps?: Record<string, unknown> }> = [
      {
        label: 'readonly subagent write',
        exec: { token: Symbol('tok'), callId: 'p-ro', name: 'write', arguments: { file_path: 'src/allowed.ts' }, agent: roAgent },
      },
      {
        label: 'R1 .env write',
        exec: { token: Symbol('tok'), callId: 'p-r1', name: 'write', arguments: { file_path: '.env' }, agent: realAgent },
      },
      {
        label: 'R2 out-of-lease write',
        exec: { token: Symbol('tok'), callId: 'p-r2', name: 'write', arguments: { file_path: 'src/other.ts' }, agent: realAgent },
      },
      {
        label: 'async extension guard denial',
        exec: { token: Symbol('tok'), callId: 'p-ext', name: 'write', arguments: { file_path: 'src/allowed.ts' }, agent: realAgent },
        deps: {
          ...baseDeps,
          service: {
            getGuards: () => [
              {
                id: 'ext-async-guard',
                evaluate: async () => ({
                  ok: false,
                  violations: [{ code: 'R2_NON_GOAL', path: 'src/allowed.ts', detail: 'Async extension denial' }],
                }),
              },
            ],
          },
        },
      },
      {
        label: 'update_goal complete pre-execute',
        exec: { token: Symbol('tok'), callId: 'p-goal', name: 'update_goal', arguments: { action: 'complete' }, agent: realAgent },
      },
    ];

    for (const tc of preExecCases) {
      const decision = await hostMod.evaluateToolPreExecute(tc.exec, tc.deps ?? baseDeps);
      expect(decision?.kind, `evaluateToolPreExecute(${tc.label}) must deny`).toBe('deny');
      expect(() => assertDshSnapshotJsonValue(decision), `evaluateToolPreExecute(${tc.label}) must pass snapshotJsonValue`).not.toThrow();
    }

    const stopGateDeny = hostMod.checkGoalCompletePreExecute(
      { token: Symbol('tok'), callId: 'sg-goal', name: 'update_goal', arguments: { action: 'complete' }, agent: realAgent },
      state,
    );
    expect(stopGateDeny?.kind).toBe('deny');
    expect(() => assertDshSnapshotJsonValue(stopGateDeny)).not.toThrow();

    // ------------------------------------------------------------------------
    // 3. wrapToolExecution: locked-test rollback AND CONTROL_PLANE_TAMPERED
    // ------------------------------------------------------------------------
    const rollbackOkInner = await hostMod.wrapToolExecution(
      { token: Symbol('tok'), callId: 'w-rb-1', name: 'bash', arguments: { command: 'echo mutate' }, agent: realAgent },
      async () => ({ isError: false, content: [{ type: 'text', text: 'command finished' }] }),
      {
        state,
        dshHome,
        gitEngine: {
          capturePreDispatchSnapshot: async () => ({ tracked: new Map(), untracked: new Set(), locked: new Map() }),
          reconcilePostDispatch: async () => ({
            ok: false,
            controlPlaneTampered: false,
            violationCode: 'R4_LOCKED_TEST',
            detail: 'Locked test file modified during execution',
            rolledBackPaths: ['tests/locked.test.ts'],
            changedPaths: [],
          }),
        },
      },
    );
    expect(rollbackOkInner.isError).toBe(true);
    expect(rollbackOkInner.error?.info?.code).toBe('FIREWALL_BLOCKED');
    expect(Array.isArray(rollbackOkInner.content)).toBe(true);
    expect(Reflect.ownKeys(rollbackOkInner.content as unknown[])).toEqual(['0', 'length']);
    expect(() => assertDshSnapshotJsonValue(rollbackOkInner)).not.toThrow();

    const rollbackErrInner = await hostMod.wrapToolExecution(
      { token: Symbol('tok'), callId: 'w-rb-2', name: 'bash', arguments: { command: 'echo fail' }, agent: realAgent },
      async () => ({ isError: true, content: [{ type: 'text', text: 'exit code 1' }] }),
      {
        state,
        dshHome,
        gitEngine: {
          capturePreDispatchSnapshot: async () => ({ tracked: new Map(), untracked: new Set(), locked: new Map() }),
          reconcilePostDispatch: async () => ({
            ok: false,
            controlPlaneTampered: false,
            violationCode: 'R4_LOCKED_TEST',
            detail: 'Locked closure file modified',
            rolledBackPaths: ['tests/helper.ts'],
            changedPaths: [],
          }),
        },
      },
    );
    expect(rollbackErrInner.isError).toBe(true);
    expect(Array.isArray(rollbackErrInner.content)).toBe(true);
    expect(Reflect.ownKeys(rollbackErrInner.content as unknown[])).toEqual(['0', 'length']);
    expect(() => assertDshSnapshotJsonValue(rollbackErrInner)).not.toThrow();

    const tamperedFail = await hostMod.wrapToolExecution(
      { token: Symbol('tok'), callId: 'w-cp-1', name: 'bash', arguments: { command: 'git config core.hooksPath /evil' }, agent: realAgent },
      async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }),
      {
        state,
        dshHome,
        gitEngine: {
          capturePreDispatchSnapshot: async () => ({ tracked: new Map(), untracked: new Set(), locked: new Map() }),
          reconcilePostDispatch: async () => ({
            ok: false,
            controlPlaneTampered: true,
            detail: 'Git core.hooksPath tampered outside control plane',
            rolledBackPaths: [],
            changedPaths: [],
          }),
        },
      },
    );
    expect(tamperedFail.isError).toBe(true);
    expect(tamperedFail.error?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(Array.isArray(tamperedFail.content)).toBe(true);
    expect(Reflect.ownKeys(tamperedFail.content as unknown[])).toEqual(['0', 'length']);
    expect(() => assertDshSnapshotJsonValue(tamperedFail)).not.toThrow();

    // Also audit pre-dispatch tampered store path (when bundled SqliteStateStore sentinel is externally corrupted)
    const tamperRepo = initTempGitRepo(workDir, 'repo-tampered');
    const tamperDshHome = join(workDir, '.dsh-tampered');
    mkdirSync(tamperDshHome, { recursive: true });
    const tamperSid = `sess-tamper-${Date.now()}`;
    const tamperAgent = { id: tamperSid, session: { id: tamperSid, header: { cwd: tamperRepo } } };
    const tamperStart = await hostMod.executeBerryCommand(
      '/berry Tamper sentinel test',
      { sessionId: tamperSid, workspaceRoot: tamperRepo, agent: tamperAgent },
      { state, service, config: { dshHome: tamperDshHome } },
    );
    expect(tamperStart.ok).toBe(true);
    const tamperedBinding = state.sessionToRun.get(tamperSid)!;
    const tamperedStore = state.stores.get(tamperRepo) as { readonly dbPath: string };
    // Mutate the external SQLite DB from an out-of-band connection to trip the bundled RAM sentinel
    const { DatabaseSync } = await import('node:sqlite');
    const tamperDb = new DatabaseSync(tamperedStore.dbPath);
    tamperDb.prepare("UPDATE runs SET current_objective='tampered' WHERE run_id=?").run(tamperedBinding.runId);
    tamperDb.close();
    const preTamperedFail = await hostMod.wrapToolExecution(
      { token: Symbol('tok'), callId: 'w-cp-pre', name: 'write', arguments: { file_path: 'src/allowed.ts' }, agent: tamperAgent },
      async () => ({ isError: false, content: [{ type: 'text', text: 'should not run' }] }),
      { state, gitEngine: {}, dshHome: tamperDshHome },
    );
    expect(preTamperedFail.isError).toBe(true);
    expect(preTamperedFail.error?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(Array.isArray(preTamperedFail.content)).toBe(true);
    expect(Reflect.ownKeys(preTamperedFail.content as unknown[])).toEqual(['0', 'length']);
    expect(() => assertDshSnapshotJsonValue(preTamperedFail)).not.toThrow();
    const guardTampered = hostMod.evaluateToolGuard(
      { token: Symbol('tok'), callId: 'g-cp-pre', name: 'write', arguments: { file_path: 'src/allowed.ts' }, agent: tamperAgent },
      { state, gitEngine: {}, dshHome: tamperDshHome },
    );
    expect(guardTampered?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(() => assertDshSnapshotJsonValue(guardTampered)).not.toThrow();
    state.clearSessionRun(tamperSid);

    // ------------------------------------------------------------------------
    // 4. BERRY_TOOL_OUTPUT.render (across all 3 tools + live execution results)
    // ------------------------------------------------------------------------
    // Restore run state to EXECUTING after tamperedFail paused it
    store.runInShortTx((tx) => tx.updateRunState(runId, 'EXECUTING', null));
    state.pauseReasons.delete(runId);

    const toolDefs = hostMod.createBerryToolDefinitions(service, state, { runAnalyzers: false });
    expect(toolDefs.map((d) => d.name)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    const byName = new Map(toolDefs.map((d) => [d.name, d]));
    const liveExecOutputs: Array<{ readonly tool: BuiltToolDef; readonly args: Record<string, unknown>; readonly out: Record<string, unknown> }> = [
      {
        tool: byName.get('berry_recall')!,
        args: { action: 'search', query: 'lossless' },
        out: await byName.get('berry_recall')!.execute(
          { action: 'search', query: 'lossless' },
          { token: Symbol('tok'), callId: 't-recall-ok', name: 'berry_recall', arguments: { action: 'search', query: 'lossless' }, agent: realAgent },
        ),
      },
      {
        tool: byName.get('berry_recall')!,
        args: { action: 'invalid_action' },
        out: await byName.get('berry_recall')!.execute(
          { action: 'invalid_action' },
          { token: Symbol('tok'), callId: 't-recall-err', name: 'berry_recall', arguments: { action: 'invalid_action' }, agent: realAgent },
        ),
      },
      {
        tool: byName.get('berry_step')!,
        args: { action: 'record_ruling', scopePath: 'src/allowed.ts', title: 'JSON Contract', summary: 'Lossless JSON required' },
        out: await byName.get('berry_step')!.execute(
          { action: 'record_ruling', scopePath: 'src/allowed.ts', title: 'JSON Contract', summary: 'Lossless JSON required' },
          { token: Symbol('tok'), callId: 't-step-ok', name: 'berry_step', arguments: {}, agent: realAgent },
        ),
      },
      {
        tool: byName.get('berry_plan')!,
        args: { action: 'lock_plan', reqs: [], units: [], oracles: [] },
        out: await byName.get('berry_plan')!.execute(
          { action: 'lock_plan', reqs: [], units: [], oracles: [] },
          { token: Symbol('tok'), callId: 't-plan-err', name: 'berry_plan', arguments: {}, agent: realAgent },
        ),
      },
    ];

    for (const { tool, args, out } of liveExecOutputs) {
      if (args.action === 'lock_plan') {
        // This is the wrong-state guard in EXECUTING, not a missing SCOPING proof.
        expect(out.isError).toBe(true);
        expect(JSON.parse(String(out.content))).toMatchObject({
          code: 'GUARD_BLOCKED', detail: expect.stringContaining('active root session can clarify and lock a SCOPING run'),
        });
      }
      expect(() => assertDshSnapshotJsonValue(out), `${tool.name} raw execute result must pass snapshotJsonValue`).not.toThrow();
      const rendered = tool.output!.render!(args, out);
      expect(Array.isArray(rendered)).toBe(true);
      expect(() => assertDshSnapshotJsonValue(rendered), `${tool.name} BERRY_TOOL_OUTPUT.render(live) must pass snapshotJsonValue`).not.toThrow();
    }

    // Also test BERRY_TOOL_OUTPUT.render fallback branches (non-string content / raw object / primitive)
    for (const tool of toolDefs) {
      for (const sample of [
        { content: 'plain string payload', isError: false },
        { status: 'ok', count: 3, nested: { a: true } },
        { content: 'error payload', isError: true },
      ]) {
        const rendered = tool.output!.render!({}, sample);
        expect(() => assertDshSnapshotJsonValue(rendered), `${tool.name} render fallback must pass snapshotJsonValue`).not.toThrow();
      }
    }

    // ------------------------------------------------------------------------
    // 5. emitProjectionUpdate (appendPluginRecord payloads across all states)
    // ------------------------------------------------------------------------
    const capturedAppends: Array<{ readonly session: unknown; readonly type: string; readonly data: unknown }> = [];
    const projCtx: Record<string, unknown> = {
      get: (k: string) =>
        k === 'agents' ? { get: (id: string) => (id === sid ? realAgent : undefined), list: () => [realAgent] } : undefined,
    };
    const appendRecord = (session: unknown, type: string, data: unknown) => {
      capturedAppends.push({ session, type, data });
    };

    const projectionInputs: unknown[] = [
      service.getActiveRunSummary(sid),
      {
        ...service.getActiveRunSummary(sid)!,
        outcome: undefined,
        pauseReason: undefined,
        assessDue: undefined,
      },
      {
        runId,
        tier: 3,
        state: 'VERIFYING',
        objectiveRevision: 2,
        workspaceTreeEpoch: 5,
        activeUnitId: 'U-1',
        provenReqs: 1,
        totalReqs: 2,
        staleOracles: 2,
        assessDue: true,
        outcome: undefined,
      },
      {
        runId,
        tier: 3,
        state: 'PAUSED',
        objectiveRevision: 2,
        workspaceTreeEpoch: 5,
        activeUnitId: 'U-1',
        provenReqs: 1,
        totalReqs: 2,
        staleOracles: 0,
        pauseReason: 'CONTROL_PLANE_TAMPERED',
        outcome: undefined,
      },
      {
        runId: 'run-t0',
        tier: 0,
        state: 'EXECUTING',
        objectiveRevision: 0,
        workspaceTreeEpoch: 0,
        activeUnitId: null,
        provenReqs: 0,
        totalReqs: 0,
        staleOracles: 0,
      },
      {
        runId: 'run-t1',
        tier: 1,
        state: 'EXECUTING',
        objectiveRevision: 0,
        workspaceTreeEpoch: 0,
        activeUnitId: null,
        provenReqs: 0,
        totalReqs: 0,
        staleOracles: 0,
      },
      {
        runId: 'run-idle',
        tier: 3,
        state: 'IDLE',
        objectiveRevision: 1,
        workspaceTreeEpoch: 1,
        activeUnitId: null,
        provenReqs: 1,
        totalReqs: 1,
        staleOracles: 0,
      },
      null,
    ];

    for (const summary of projectionInputs) {
      const ok = await hostMod.emitProjectionUpdate(projCtx, sid, summary, appendRecord, state, { periodicAssessInterval: 3 });
      expect(ok).toBe(true);
    }
    expect(capturedAppends).toHaveLength(projectionInputs.length);
    for (const rec of capturedAppends) {
      expect(rec.session).toBe(realAgent.session);
      expect(rec.type).toBe('plugin:dsh-berrycode/projection');
      expect(() => assertDshSnapshotJsonValue(rec.data)).not.toThrow();
    }
    // Last 4 (T0, T1, IDLE, null) must all normalize to null
    expect(capturedAppends.slice(-4).map((r) => r.data)).toEqual([null, null, null, null]);

    // Also test native sessionProjections.appendPluginRecord path
    const nativeAppends: unknown[] = [];
    const nativeProjCtx: Record<string, unknown> = {
      get: (k: string) =>
        k === 'sessionProjections'
          ? {
              appendPluginRecord: (_sid: unknown, _key: string, payload: unknown) => {
                nativeAppends.push(payload);
              },
            }
          : undefined,
    };
    const nativeOk = await hostMod.emitProjectionUpdate(
      nativeProjCtx,
      sid,
      { ...service.getActiveRunSummary(sid)!, pauseReason: undefined, outcome: undefined },
      undefined,
      state,
      {},
    );
    expect(nativeOk).toBe(true);
    expect(nativeAppends).toHaveLength(1);
    expect(() => assertDshSnapshotJsonValue(nativeAppends[0])).not.toThrow();
  });
});

// ============================================================================
// Suite 2: Classic Browser BerryDock React Component Full Render & Interaction Tree
// ============================================================================

describe('Suite 2: Classic Browser BerryDock React Component Render & Interaction Tree (Built lib/client.js)', () => {
  function isReactElement(node: unknown): node is MockReactElement {
    return typeof node === 'object' && node !== null && (node as { $$typeof?: unknown }).$$typeof === 'react.element';
  }

  function findElements(root: unknown, predicate: (el: MockReactElement) => boolean): MockReactElement[] {
    const out: MockReactElement[] = [];
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (!isReactElement(node)) return;
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(root);
    return out;
  }

  function collectAllStrings(root: unknown): string[] {
    const strings: string[] = [];
    const visit = (node: unknown): void => {
      if (typeof node === 'string') {
        strings.push(node);
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (!isReactElement(node)) return;
      if (node.props) {
        for (const [k, v] of Object.entries(node.props)) {
          if (k === 'style' || typeof v === 'function') continue;
          if (typeof v === 'string') strings.push(v);
        }
      }
      for (const child of node.children) visit(child);
    };
    visit(root);
    return strings;
  }

  it('loads lib/client.js via __ModuleLoader__ in clean node:vm browser sandbox, mounts via slots.inject, renders all 8 states, sanitizes XSS/ANSI, clicks all commands, and degrades gracefully', () => {
    expect(existsSync(CLIENT_BUNDLE_PATH), 'packages/dsh-host/lib/client.js must exist').toBe(true);
    const source = readFileSync(CLIENT_BUNDLE_PATH, 'utf8');
    const script = new Script(source, { filename: 'dsh-berrycode/lib/client.js' });

    const loadedEntries: Array<{ readonly id: string; readonly factory: (req: (id: string) => unknown) => LoadedClientModule }> = [];
    const windowObj: Record<string, unknown> = {
      __ModuleLoader__: {
        load(entry: { readonly id: string; readonly factory: (req: (id: string) => unknown) => LoadedClientModule }) {
          loadedEntries.push(entry);
        },
      },
    };
    windowObj.window = windowObj;
    windowObj.self = windowObj;
    windowObj.globalThis = windowObj;

    // Clean Node-free browser sandbox
    const sandbox = createContext(windowObj);
    expect(() => script.runInContext(sandbox)).not.toThrow();
    expect(loadedEntries).toHaveLength(1);
    expect(loadedEntries[0]?.id).toBe('dsh-berrycode');

    const mockReact = {
      createElement(type: string, props: Record<string, unknown> | null, ...children: unknown[]): MockReactElement {
        return { $$typeof: 'react.element', type, props, children };
      },
    };
    const requestedModules: string[] = [];
    const clientMod = loadedEntries[0]!.factory((id: string) => {
      requestedModules.push(id);
      if (id === 'react') return mockReact;
      throw new Error(`Unexpected require("${id}") in browser sandbox`);
    });

    // Mount via ctx.slots.inject("conversation.input.dock", ...)
    const injectedSlotNames: string[] = [];
    const registeredSlots: Array<{ readonly meta: Record<string, unknown>; readonly component: LoadedClientModule['BerryDock'] }> = [];
    const slotsSvc = {
      inject(slotName: string, mountCb: () => void) {
        injectedSlotNames.push(slotName);
        mountCb();
      },
      register(meta: Record<string, unknown>, component: LoadedClientModule['BerryDock']) {
        registeredSlots.push({ meta, component });
        return () => {};
      },
    };

    clientMod.apply({
      get: (k: string) => (k === 'slots' ? slotsSvc : undefined),
    });

    expect(injectedSlotNames).toEqual(['conversation.input.dock']);
    expect(registeredSlots).toHaveLength(1);
    expect(registeredSlots[0]?.meta).toEqual({
      name: 'conversation.input.dock',
      id: 'dsh-berrycode-dock',
      order: 20,
    });
    const BerryDock = registeredSlots[0]!.component;
    expect(BerryDock).toBe(clientMod.BerryDock);

    // Helper to create recorded inputActions
    const makeActions = () => {
      const events: Array<{ readonly op: 'setDraft' | 'submit'; readonly value?: string }> = [];
      return {
        events,
        inputActions: {
          setDraft: (cmd: string) => {
            events.push({ op: 'setDraft', value: cmd });
          },
          submit: () => {
            events.push({ op: 'submit' });
          },
        },
      };
    };

    const renderWithProjection = (projection: unknown, inputActions?: Record<string, unknown>) =>
      BerryDock({
        useProjection: (key: string) => (key === 'dsh-berrycode' ? projection : null),
        ...(inputActions ? { inputActions } : {}),
      });

    // 1. Silent states: null, T0, T1, IDLE MUST return null
    const silentStates: Array<{ readonly label: string; readonly projection: unknown }> = [
      { label: 'null', projection: null },
      {
        label: 'T0',
        projection: {
          runId: 'run-t0',
          tier: 0,
          state: 'EXECUTING',
          objectiveRevision: 1,
          workspaceTreeEpoch: 1,
          activeUnitId: null,
          provenReqs: 0,
          totalReqs: 1,
          staleOracles: 0,
        },
      },
      {
        label: 'T1',
        projection: {
          runId: 'run-t1',
          tier: 1,
          state: 'EXECUTING',
          objectiveRevision: 1,
          workspaceTreeEpoch: 1,
          activeUnitId: null,
          provenReqs: 0,
          totalReqs: 1,
          staleOracles: 0,
        },
      },
      {
        label: 'T2 IDLE',
        projection: {
          runId: 'run-t2-idle',
          tier: 2,
          state: 'IDLE',
          objectiveRevision: 1,
          workspaceTreeEpoch: 2,
          activeUnitId: null,
          provenReqs: 2,
          totalReqs: 2,
          staleOracles: 0,
        },
      },
      {
        label: 'T3 IDLE',
        projection: {
          runId: 'run-t3-idle',
          tier: 3,
          state: 'IDLE',
          objectiveRevision: 2,
          workspaceTreeEpoch: 4,
          activeUnitId: null,
          provenReqs: 4,
          totalReqs: 4,
          staleOracles: 0,
        },
      },
    ];

    for (const tc of silentStates) {
      expect(renderWithProjection(tc.projection, makeActions().inputActions), `${tc.label} must return null`).toBeNull();
    }

    // 2. T2 SCOPING
    {
      const { events, inputActions } = makeActions();
      const tree = renderWithProjection(
        {
          runId: 'run-t2-scope',
          tier: 2,
          state: 'SCOPING',
          objectiveRevision: 1,
          workspaceTreeEpoch: 0,
          activeUnitId: null,
          provenReqs: 0,
          totalReqs: 3,
          staleOracles: 0,
          assessDue: false,
        },
        inputActions,
      );
      expect(tree).not.toBeNull();
      expect(tree!.$$typeof).toBe('react.element');
      expect(tree!.type).toBe('div');
      expect(tree!.props?.['data-berrycode-dock']).toBe('true');
      expect(tree!.props?.['data-run-id']).toBe('run-t2-scope');
      expect(tree!.props?.['data-tone']).toBe('scoping');

      const spans = findElements(tree, (el) => el.type === 'span');
      expect(spans.map((s) => s.children[0])).toEqual(['Berry T2', 'T2 · SCOPING · r1/e0 · req 0/3 · unit -']);

      const buttons = findElements(tree, (el) => el.type === 'button');
      expect(buttons.map((b) => b.children[0])).toEqual(['Pause', 'Status']);
      for (const btn of buttons) {
        (btn.props?.onClick as () => void)();
      }
      expect(events).toEqual([
        { op: 'setDraft', value: '/berry pause' },
        { op: 'submit' },
        { op: 'setDraft', value: '/berry status' },
        { op: 'submit' },
      ]);
    }

    // 3. T3 EXECUTING
    {
      const { events, inputActions } = makeActions();
      const tree = renderWithProjection(
        {
          runId: 'run-t3-exec',
          tier: 3,
          state: 'EXECUTING',
          objectiveRevision: 2,
          workspaceTreeEpoch: 6,
          activeUnitId: 'U-204',
          provenReqs: 3,
          totalReqs: 5,
          staleOracles: 0,
          assessDue: false,
        },
        inputActions,
      );
      expect(tree).not.toBeNull();
      expect(tree!.$$typeof).toBe('react.element');
      expect(tree!.props?.['data-tone']).toBe('running');
      const spans = findElements(tree, (el) => el.type === 'span');
      expect(spans.map((s) => s.children[0])).toEqual(['Berry T3', 'T3 · EXECUTING · r2/e6 · req 3/5 · unit U-204']);

      const buttons = findElements(tree, (el) => el.type === 'button');
      expect(buttons.map((b) => b.children[0])).toEqual(['Pause', 'Status']);
      (buttons[0]!.props?.onClick as () => void)();
      (buttons[1]!.props?.onClick as () => void)();
      expect(events).toEqual([
        { op: 'setDraft', value: '/berry pause' },
        { op: 'submit' },
        { op: 'setDraft', value: '/berry status' },
        { op: 'submit' },
      ]);
    }

    // 4. VERIFYING (staleOracles=2, assessDue=true)
    {
      const { events, inputActions } = makeActions();
      const tree = renderWithProjection(
        {
          runId: 'run-t3-verify',
          tier: 3,
          state: 'VERIFYING',
          objectiveRevision: 3,
          workspaceTreeEpoch: 9,
          activeUnitId: 'U-309',
          provenReqs: 4,
          totalReqs: 5,
          staleOracles: 2,
          assessDue: true,
        },
        inputActions,
      );
      expect(tree).not.toBeNull();
      expect(tree!.$$typeof).toBe('react.element');
      expect(tree!.props?.['data-tone']).toBe('verifying');
      const spans = findElements(tree, (el) => el.type === 'span');
      expect(spans[0]?.children[0]).toBe('Berry T3');
      expect(spans[1]?.children[0]).toBe('T3 · VERIFYING · r3/e9 · req 4/5 · unit U-309 · stale 2 · assess due');

      const buttons = findElements(tree, (el) => el.type === 'button');
      expect(buttons.map((b) => b.children[0])).toEqual(['Pause', 'Assess', 'Status']);
      for (const btn of buttons) {
        (btn.props?.onClick as () => void)();
      }
      expect(events).toEqual([
        { op: 'setDraft', value: '/berry pause' },
        { op: 'submit' },
        { op: 'setDraft', value: '/berry assess' },
        { op: 'submit' },
        { op: 'setDraft', value: '/berry status' },
        { op: 'submit' },
      ]);
    }

    // 5. PAUSED (CONTROL_PLANE_TAMPERED + <script>XSS</script> + ANSI)
    {
      const { events, inputActions } = makeActions();
      const tree = renderWithProjection(
        {
          runId: 'run-\x1b[31m<script>XSS</script>\x1b[0mpaused',
          tier: 3,
          state: 'PAUSED',
          objectiveRevision: 4,
          workspaceTreeEpoch: 11,
          activeUnitId: 'U-401\x1b[1;33m<script>XSS</script>\x1b[0m',
          provenReqs: 2,
          totalReqs: 4,
          staleOracles: 1,
          assessDue: true,
          pauseReason: 'CONTROL_PLANE_TAMPERED \x1b[31m<script>XSS</script>\x1b[0m\n\r\u202e',
        },
        inputActions,
      );
      expect(tree).not.toBeNull();
      expect(tree!.$$typeof).toBe('react.element');
      expect(tree!.props?.['data-tone']).toBe('paused');

      // Audit EVERY string in the rendered React tree for zero <script>, angle brackets, ESC, or control chars
      const allStrings = collectAllStrings(tree);
      expect(allStrings.length).toBeGreaterThanOrEqual(4);
      for (const str of allStrings) {
        expect(str).not.toContain('<script>');
        expect(str).not.toContain('</script>');
        expect(str).not.toContain('\x1b');
        expect(str).not.toMatch(/[<>]/);
        expect(str).not.toMatch(/[\r\n\t\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
      }

      const spans = findElements(tree, (el) => el.type === 'span');
      const statusText = String(spans[1]?.children[0] ?? '');
      expect(statusText).toContain('PAUSED');
      expect(statusText).toContain('paused: CONTROL_PLANE_TAMPERED');

      // PAUSED offers Resume + Status (no Pause, no Assess)
      const buttons = findElements(tree, (el) => el.type === 'button');
      expect(buttons.map((b) => b.children[0])).toEqual(['Resume', 'Status']);
      for (const btn of buttons) {
        (btn.props?.onClick as () => void)();
      }
      expect(events).toEqual([
        { op: 'setDraft', value: '/berry resume' },
        { op: 'submit' },
        { op: 'setDraft', value: '/berry status' },
        { op: 'submit' },
      ]);
    }

    // 6. Graceful handling when props.useProjection or props.inputActions are absent
    expect(() => BerryDock(undefined)).not.toThrow();
    expect(BerryDock(undefined)).toBeNull();
    expect(BerryDock({})).toBeNull();

    const activeSample = {
      runId: 'run-fallback-props',
      tier: 2,
      state: 'EXECUTING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: 'U-1',
      provenReqs: 0,
      totalReqs: 1,
      staleOracles: 0,
    };

    // Without props.useProjection: resolves from props.projection, props.projections, props.session.projections
    const viaDirectProp = BerryDock({ projection: activeSample });
    expect(viaDirectProp).not.toBeNull();
    expect(viaDirectProp!.$$typeof).toBe('react.element');
    // Without props.inputActions AND without any dispatch callback: clicking buttons must NOT throw
    for (const btn of findElements(viaDirectProp, (el) => el.type === 'button')) {
      expect(() => (btn.props?.onClick as () => void)()).not.toThrow();
    }

    const viaProjectionsMap = BerryDock({ projections: { 'dsh-berrycode': activeSample } });
    expect(viaProjectionsMap).not.toBeNull();

    // Fallback command sink when inputActions is absent
    const fallbackDispatched: string[] = [];
    const viaSessionMap = BerryDock({
      session: { projections: { 'dsh-berrycode': activeSample } },
      dispatchCommand: (cmd: string) => fallbackDispatched.push(cmd),
    });
    expect(viaSessionMap).not.toBeNull();
    for (const btn of findElements(viaSessionMap, (el) => el.type === 'button')) {
      (btn.props?.onClick as () => void)();
    }
    expect(fallbackDispatched).toEqual(['/berry pause', '/berry status']);

    // Partial inputActions (setDraft without submit) must NOT throw
    const draftOnly: string[] = [];
    const partialActionsTree = BerryDock({
      projection: activeSample,
      inputActions: { setDraft: (cmd: string) => draftOnly.push(cmd) },
    });
    expect(partialActionsTree).not.toBeNull();
    for (const btn of findElements(partialActionsTree, (el) => el.type === 'button')) {
      expect(() => (btn.props?.onClick as () => void)()).not.toThrow();
    }
    expect(draftOnly).toEqual(['/berry pause', '/berry status']);

    // Verify react was the ONLY module ever requested via require()
    expect(requestedModules.length).toBeGreaterThan(0);
    expect(new Set(requestedModules)).toEqual(new Set(['react']));
  });
});

// ============================================================================
// Suite 3: Real Cordis Strict Proxy Guard Check (ctx.get vs Direct Property Access)
// ============================================================================

describe('Suite 3: Real Cordis Strict Proxy Guard Check (ctx.get vs Direct Property Access on Built lib/index.js)', () => {
  interface StrictCordisHarness {
    readonly proxiedCtx: Record<string, unknown>;
    readonly proxyThrows: string[];
    readonly listeners: Map<string, Array<(...args: unknown[]) => unknown>>;
    readonly commandsMap: Map<string, BuiltCommandDef>;
    readonly promptContexts: Array<{ readonly name: string; readonly text: (arg?: unknown) => string }>;
    readonly projectionSpecs: Array<Record<string, unknown>>;
    readonly agentsById: Map<string, Record<string, unknown>>;
    readonly emit: (event: string, ...args: unknown[]) => Promise<void>;
    readonly emitPreExecute: (exec: Record<string, unknown>) => Promise<unknown>;
    readonly disposeEffects: () => void;
  }

  function createStrictCordisHost(opts: {
    readonly includeOptionalServices: boolean;
    readonly allowedDirectServices?: readonly string[];
  }): StrictCordisHarness {
    const allowedDirect = new Set(opts.allowedDirectServices ?? ['agents', 'tools']);
    const proxyThrows: string[] = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const commandsMap = new Map<string, BuiltCommandDef>();
    const promptContexts: Array<{ readonly name: string; readonly text: (arg?: unknown) => string }> = [];
    const projectionSpecs: Array<Record<string, unknown>> = [];
    const agentsById = new Map<string, Record<string, unknown>>();
    const effectDisposers: Array<() => void> = [];

    const services: Record<string, unknown> = {
      agents: {
        get: (id: string) => agentsById.get(id),
        list: () => [...agentsById.values()],
      },
      tools: {
        register: () => () => {},
        guard: () => () => {},
        get: () => undefined,
      },
    };

    if (opts.includeOptionalServices) {
      services.commands = {
        register: (def: BuiltCommandDef) => {
          commandsMap.set(def.name, def);
          return () => {
            commandsMap.delete(def.name);
          };
        },
      };
      services.systemPrompt = {
        context: (spec: { readonly name: string; readonly text: (arg?: unknown) => string }) => {
          promptContexts.push(spec);
          return () => {
            const idx = promptContexts.indexOf(spec);
            if (idx >= 0) promptContexts.splice(idx, 1);
          };
        },
      };
      services.sessionProjections = {
        register: (spec: Record<string, unknown>) => {
          projectionSpecs.push(spec);
          return { dispose: () => {} };
        },
      };
    }

    const wrapWithCordisProxy = (directSet: ReadonlySet<string>): Record<string, unknown> => {
      const rawCtx: Record<string, unknown> = {
        fiber: { uid: 7 },
        registry: { has: () => true },
        get: (serviceName: string) => services[serviceName],
        provide: (serviceName: string, value: unknown) => {
          services[serviceName] = value;
        },
        inject: (deps: readonly string[], cb: (subCtx: Record<string, unknown>) => unknown) => {
          // Real Cordis inject() only activates when all declared deps are present
          if (deps.every((d) => services[d] !== undefined)) {
            // Keep subCtx equally strict: ONLY root inject services permitted for direct access
            // so even inside ctx.inject callbacks, services are resolved safely via ctx.get()
            void cb(proxiedCtx);
          }
          return { dispose: () => {} };
        },
        on: (event: string, fn: (...args: unknown[]) => unknown, onOpts?: { readonly prepend?: boolean }) => {
          const list = listeners.get(event) ?? [];
          if (onOpts?.prepend) list.unshift(fn);
          else list.push(fn);
          listeners.set(event, list);
          return () => {
            const cur = listeners.get(event);
            if (!cur) return;
            const i = cur.indexOf(fn);
            if (i >= 0) cur.splice(i, 1);
          };
        },
        plugin: () => ({}),
        effect: (fn: () => (() => void) | void) => {
          const d = fn();
          if (typeof d === 'function') effectDisposers.push(d);
          return () => {};
        },
      };

      const proxy: Record<string, unknown> = new Proxy(rawCtx, {
        get(target, prop, receiver) {
          if (typeof prop === 'symbol' || prop === 'then') {
            return Reflect.get(target, prop, receiver);
          }
          if (prop in target) {
            return Reflect.get(target, prop, receiver);
          }
          if (directSet.has(prop)) {
            return services[prop];
          }
          const err = new Error(`cannot get property "${prop}" without inject`);
          proxyThrows.push(err.message);
          throw err;
        },
      });
      return proxy;
    };

    const proxiedCtx = wrapWithCordisProxy(allowedDirect);

    const emit = async (event: string, ...args: unknown[]): Promise<void> => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        await fn(...args);
      }
    };

    const emitPreExecute = async (exec: Record<string, unknown>): Promise<unknown> => {
      const fns = [...(listeners.get('tools/pre-execute') ?? [])];
      let idx = 0;
      const next = async (): Promise<unknown> => {
        const fn = fns[idx++];
        return fn ? fn(exec, next) : undefined;
      };
      return next();
    };

    return {
      proxiedCtx,
      proxyThrows,
      listeners,
      commandsMap,
      promptContexts,
      projectionSpecs,
      agentsById,
      emit,
      emitPreExecute,
      disposeEffects: () => {
        for (const d of effectDisposers.splice(0)) d();
      },
    };
  }

  it('enforces real Cordis ReflectService Proxy throws on uninjected direct access while apply() and all bridges run with ZERO proxy throws in headless & full-service profiles', async () => {
    expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must exist').toBe(true);
    const hostMod = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?cordis-s3=${Date.now()}`)) as BuiltHostModule;
    expect(hostMod.inject).toEqual(['agents', 'tools']);

    const workDir = makeTempDir('berry-cordis-proxy-');
    const repoDir = initTempGitRepo(workDir, 'repo');
    const dshHome = join(workDir, '.dsh');
    mkdirSync(dshHome, { recursive: true });

    // ------------------------------------------------------------------------
    // Part A: Strict Headless Profile (only inject=["agents","tools"] exist; all optional ctx.get() -> undefined)
    // ------------------------------------------------------------------------
    const headless = createStrictCordisHost({ includeOptionalServices: false });

    // Confirm the Cordis proxy trap is genuinely armed for uninjected services
    for (const uninjected of ['sessionProjections', 'systemPrompt', 'commands', 'goals', 'workingDirectory', 'subagents', 'workflowEngine', 'skills']) {
      expect(() => (headless.proxiedCtx as Record<string, unknown>)[uninjected]).toThrow(
        `cannot get property "${uninjected}" without inject`,
      );
      expect((headless.proxiedCtx.get as (k: string) => unknown)(uninjected)).toBeUndefined();
    }
    // Reset trap counter after self-check
    headless.proxyThrows.length = 0;

    const retained = hostMod.acquireRetainedState('dsh-berrycode').state;
    const headlessSid = `sess-cordis-headless-${Date.now()}`;
    const headlessInjected: unknown[] = [];
    const headlessAgent = {
      id: headlessSid,
      session: { id: headlessSid, header: { cwd: repoDir } },
      steer: (msg: unknown) => {
        headlessInjected.push(msg);
      },
    };
    headless.agentsById.set(headlessSid, headlessAgent);

    cleanups.push(() => {
      headless.disposeEffects();
      retained.clearSessionRun(headlessSid);
      retained.disposeAllStores();
    });

    // apply(proxiedCtx) + standalone bridge wiring in headless mode
    const headlessSvc = hostMod.apply(headless.proxiedCtx, { dshHome, runAnalyzers: false });
    const dProj = hostMod.attachSessionProjection(headless.proxiedCtx, headlessSvc, retained, { dshHome });
    const dPrompt = hostMod.attachPromptContextBridge(headless.proxiedCtx, headlessSvc, retained, { dshHome });
    const dStop = hostMod.attachStopGateBridge(headless.proxiedCtx, retained);
    const dCmd = hostMod.registerBerryCommands(headless.proxiedCtx, headlessSvc, retained, { dshHome });

    // Start a T2 run via executeBerryCommand and exercise emitProjectionUpdate + stop-gate
    const startHeadless = await hostMod.executeBerryCommand(
      '/berry Headless proxy check',
      { sessionId: headlessSid, workspaceRoot: repoDir, agent: headlessAgent },
      { state: retained, service: headlessSvc, config: { dshHome } },
    );
    expect(startHeadless.ok).toBe(true);

    const headlessSummary = headlessSvc.getActiveRunSummary(headlessSid);
    expect(headlessSummary).not.toBeNull();
    const headlessAppends: unknown[] = [];
    expect(
      await hostMod.emitProjectionUpdate(
        headless.proxiedCtx,
        headlessSid,
        headlessSummary,
        (_sess, _type, data) => {
          headlessAppends.push(data);
        },
        retained,
        { dshHome },
      ),
    ).toBe(true);
    expect(headlessAppends).toHaveLength(1);

    // Also test emitProjectionUpdate with a zero-inject proxy (even agents throws on direct access)
    const zeroInjectThrows: string[] = [];
    const zeroInjectCtx = new Proxy(
      {
        get: (k: string) => (k === 'agents' ? { get: (id: string) => (id === headlessSid ? headlessAgent : undefined) } : undefined),
      },
      {
        get(target, prop, receiver) {
          if (typeof prop === 'symbol' || prop === 'then' || prop in target) return Reflect.get(target, prop, receiver);
          const err = new Error(`cannot get property "${prop}" without inject`);
          zeroInjectThrows.push(err.message);
          throw err;
        },
      },
    );
    expect(
      await hostMod.emitProjectionUpdate(zeroInjectCtx as Record<string, unknown>, headlessSid, headlessSummary, () => {}, retained, {}),
    ).toBe(true);
    expect(zeroInjectThrows).toEqual([]);

    const headlessGoalDeny = (await headless.emitPreExecute({
      token: Symbol('tok'),
      name: 'update_goal',
      arguments: { action: 'complete' },
      agent: headlessAgent,
    })) as { readonly kind?: string } | undefined;
    expect(headlessGoalDeny?.kind).toBe('deny');

    await headless.emit('agent/turn-stopping', { agent: headlessAgent });
    expect(headlessInjected.length).toBeGreaterThanOrEqual(1);

    if (typeof dProj === 'function') dProj();
    if (typeof dPrompt === 'function') dPrompt();
    dStop();
    dCmd();
    headless.disposeEffects();
    retained.clearSessionRun(headlessSid);

    expect(headless.proxyThrows, `Headless Cordis proxy recorded throws: ${headless.proxyThrows.join('; ')}`).toEqual([]);

    // ------------------------------------------------------------------------
    // Part B: Full-Service Profile under Strict Cordis Proxy (root ONLY allows direct access to ["agents","tools"])
    // ------------------------------------------------------------------------
    const fullRepoDir = initTempGitRepo(workDir, 'repo-full');
    const full = createStrictCordisHost({ includeOptionalServices: true });
    const fullSid = `sess-cordis-full-${Date.now()}`;
    const fullSteers: unknown[] = [];
    const fullAgent = {
      id: fullSid,
      session: { id: fullSid, header: { cwd: fullRepoDir } },
      steer: (msg: unknown) => {
        fullSteers.push(msg);
      },
    };
    full.agentsById.set(fullSid, fullAgent);

    cleanups.push(() => {
      full.disposeEffects();
      retained.clearSessionRun(fullSid);
      retained.disposeAllStores();
    });

    const fullSvc = hostMod.apply(full.proxiedCtx, { dshHome, runAnalyzers: false });

    // 1. commands: /berry start, status, pause, resume through registered DSH command handler
    const berryCmd = full.commandsMap.get('berry');
    expect(berryCmd?.handler).toBeDefined();

    const startRes = await berryCmd!.handler!({
      rawInput: 'Verify strict Cordis proxy',
      agent: fullAgent,
    });
    expect(startRes.ok).toBe(true);
    expect(startRes.kind).toBe('success');

    const statusRes = await berryCmd!.handler!({
      rawInput: 'status',
      session: fullAgent.session,
    });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.text).toContain('state=SCOPING');

    const pauseRes = await berryCmd!.handler!({
      rawInput: 'pause',
      session: fullAgent.session,
    });
    expect(pauseRes.ok).toBe(true);

    const resumeRes = await berryCmd!.handler!({
      rawInput: 'resume replan',
      session: fullAgent.session,
    });
    expect(resumeRes.ok).toBe(true);

    // 2. prompt-context: berrycode-capsule text()
    const capsuleSpec = full.promptContexts.find((c) => c.name === 'berrycode-capsule');
    expect(capsuleSpec).toBeDefined();
    const capsuleText = capsuleSpec!.text({ agent: fullAgent });
    expect(capsuleText).toContain('[BERRY T2|SCOPING|');

    // 3. attachSessionProjection + emitProjectionUpdate
    expect(full.projectionSpecs).toHaveLength(1);
    const projSpec = full.projectionSpecs[0] as {
      readonly project: (s: unknown) => Record<string, unknown> | null;
      readonly apply: (prev: unknown, ev: Record<string, unknown>) => unknown;
      readonly wire: { readonly view: (s: unknown) => unknown };
    };
    const projected = projSpec.project(fullAgent.session);
    expect(projected).not.toBeNull();
    expect(projSpec.apply(null, { type: 'plugin:dsh-berrycode/projection', data: projected })).toEqual(projected);
    expect(projSpec.wire.view(projected)).toEqual(projected);

    const fullAppends: unknown[] = [];
    expect(
      await hostMod.emitProjectionUpdate(
        full.proxiedCtx,
        fullSid,
        fullSvc.getActiveRunSummary(fullSid),
        (_sess, _type, data) => {
          fullAppends.push(data);
        },
        retained,
        { dshHome },
      ),
    ).toBe(true);
    expect(fullAppends).toHaveLength(1);

    // 4. stop-gate: tools/pre-execute + agent/turn-stopping
    const fullGoalDeny = (await full.emitPreExecute({
      token: Symbol('tok'),
      name: 'update_goal',
      arguments: { action: 'complete' },
      agent: fullAgent,
    })) as { readonly kind?: string } | undefined;
    expect(fullGoalDeny?.kind).toBe('deny');

    await full.emit('agent/turn-stopping', { agent: fullAgent });
    expect(fullSteers).toHaveLength(1);

    full.disposeEffects();
    retained.clearSessionRun(fullSid);

    expect(full.proxyThrows, `Full-service Cordis proxy recorded throws: ${full.proxyThrows.join('; ')}`).toEqual([]);
  });
});
