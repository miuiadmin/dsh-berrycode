import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

function loadClassicClientBundle<T>(bundlePath: string): T {
  let loaded: { readonly id: string; readonly factory: (req: (id: string) => unknown) => T } | undefined;
  runInNewContext(readFileSync(bundlePath, 'utf8'), {
    window: { __ModuleLoader__: { load(entry: typeof loaded) { loaded = entry; } } },
  });
  expect(loaded?.id).toBe('dsh-berrycode');
  return loaded!.factory(() => { throw new Error('unexpected external require'); });
}
import { recoverCrashNonDestructively } from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DSH_HOST_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const CHECK_DOCS_SCRIPT = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

interface StandaloneAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
}

interface StandaloneExecCtx {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: StandaloneAgent;
}

interface StandaloneToolResult {
  readonly isError?: boolean;
  readonly content: string;
}

interface StandaloneToolDef {
  readonly name: string;
  readonly when?: (agent?: StandaloneAgent) => boolean;
  readonly execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<StandaloneToolResult>;
}

interface StandaloneCommandDef {
  readonly name: string;
  readonly execute: (execCtx: StandaloneExecCtx, args: string) => Promise<string>;
}

interface StandaloneHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => {
    readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
  };
  readonly acquireRetainedState: (pluginName: string) => {
    readonly state: {
      readonly stores: Map<string, { readonly dbPath: string }>;
      readonly disposeAllStores: () => void;
    };
  };
}

interface StandaloneDockRegistration {
  readonly id: string;
  readonly slot: string;
  readonly render: (props: { readonly projection: unknown }) => Record<string, unknown> | null;
}

interface StandaloneClientModule {
  readonly name: string;
  readonly DOCK_SLOT_NAME: string;
  readonly PROJECTION_KEY: string;
  readonly apply: (ctx: Record<string, unknown>) => void;
  readonly buildDockViewModel: (projection: unknown) => Record<string, unknown> | null;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function collectAllPathsRecursive(rootDir: string): {
  readonly dirs: string[];
  readonly files: string[];
  readonly symlinks: string[];
} {
  const dirs: string[] = [];
  const files: string[] = [];
  const symlinks: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        symlinks.push(full);
      } else if (st.isDirectory()) {
        dirs.push(full);
        walk(full);
      } else if (st.isFile()) {
        files.push(full);
      }
    }
  };

  walk(rootDir);
  return { dirs, files, symlinks };
}

function createStandaloneMockHost() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { def: StandaloneToolDef; when?: (agent?: StandaloneAgent) => boolean }>();
  const commandsMap = new Map<string, StandaloneCommandDef>();
  const guards: Array<(exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined> = [];
  const cleanups: Array<() => void> = [];
  let tokenSeq = 0;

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
    commands: {
      register: (def: StandaloneCommandDef) => {
        commandsMap.set(def.name, def);
        return () => {
          commandsMap.delete(def.name);
        };
      },
    },
    tools: {
      register: (def: StandaloneToolDef, options?: { readonly when?: (agent?: StandaloneAgent) => boolean }) => {
        toolsMap.set(def.name, { def, when: options?.when ?? def.when });
        return () => {
          toolsMap.delete(def.name);
        };
      },
      guard: (fn: (exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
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
    leaf: () => Promise<StandaloneToolResult>,
  ): Promise<StandaloneToolResult> {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = (await fn(exec)) as { kind?: string; reason?: string; info?: unknown } | undefined;
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async (): Promise<StandaloneToolResult> => {
      if (idx < middlewares.length) {
        return (await middlewares[idx++]!(exec, next)) as StandaloneToolResult;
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
    visibleToolsFor: (agent: StandaloneAgent): string[] =>
      [...toolsMap.values()].filter((entry) => entry.when?.(agent) === true).map((entry) => entry.def.name),
    runCommand: async (cmdName: string, args: string, execCtx: StandaloneExecCtx): Promise<string> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd) throw new Error(`Command not registered: ${cmdName}`);
      return cmd.execute(execCtx, args);
    },
    callTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: StandaloneExecCtx,
    ): Promise<StandaloneToolResult> => {
      const entry = toolsMap.get(toolName);
      if (!entry) throw new Error(`Tool not registered: ${toolName}`);
      const exec = {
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
      execCtx: StandaloneExecCtx,
      leaf: () => Promise<StandaloneToolResult>,
    ): Promise<StandaloneToolResult> => {
      const exec = {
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

describe('Full Release-Readiness Smoke Suite', () => {
  it(
    'Scenario 1: True Standalone Unpacked .tgz Execution Outside Monorepo (T2 Lifecycle, Real node --test, Dock T2 -> IDLE=null, Zero Repo Pollution)',
    async () => {
      const tmpPackDir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-smoke-pack-')));
      const tmpUnpackDir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-smoke-unpack-')));
      const tmpWorkspaceParent = realpathSync(mkdtempSync(join(tmpdir(), 'berry-smoke-ws-')));
      const repoRoot = join(tmpWorkspaceParent, 'repo');
      const dshHome = join(tmpWorkspaceParent, 'dsh-home');

      let host: ReturnType<typeof createStandaloneMockHost> | undefined;
      let hostMod: StandaloneHostModule | undefined;

      try {
        // 1. Confirm unpacked location is strictly outside the monorepo
        expect(tmpUnpackDir.startsWith(REPO_ROOT)).toBe(false);
        expect(tmpPackDir.startsWith(REPO_ROOT)).toBe(false);
        expect(tmpWorkspaceParent.startsWith(REPO_ROOT)).toBe(false);

        // 2. Pack packages/dsh-host into tmpPackDir (never mutating packages/)
        execFileSync('npm', ['pack', '--pack-destination', tmpPackDir], {
          cwd: DSH_HOST_DIR,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: Math.round(harnessBudget(20000)),
        });

        const tgzFiles = readdirSync(tmpPackDir).filter((name) => name.endsWith('.tgz'));
        expect(tgzFiles).toHaveLength(1);
        const tgzPath = join(tmpPackDir, tgzFiles[0]!);
        expect(existsSync(tgzPath)).toBe(true);

        // 3. Extract tarball completely outside the monorepo with zero node_modules and zero symlinks
        execFileSync('tar', ['-xzf', tgzPath, '-C', tmpUnpackDir], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: Math.round(harnessBudget(15000)),
        });

        const unpackedPkgDir = join(tmpUnpackDir, 'package');
        expect(existsSync(unpackedPkgDir)).toBe(true);
        expect(existsSync(join(tmpUnpackDir, 'node_modules'))).toBe(false);
        expect(existsSync(join(unpackedPkgDir, 'node_modules'))).toBe(false);

        const tree = collectAllPathsRecursive(tmpUnpackDir);
        expect(tree.symlinks).toEqual([]);
        expect(tree.dirs.some((d) => d.endsWith('/node_modules') || d.includes('/node_modules/'))).toBe(false);

        // 4. Verify cordis.patch.yml and all 4 SKILL.md files exist inside unpacked package
        const patchPath = join(unpackedPkgDir, 'cordis.patch.yml');
        expect(existsSync(patchPath)).toBe(true);
        expect(readFileSync(patchPath, 'utf8')).toContain('dsh-berrycode');

        const expectedSkills = [
          'skills/berry-scope/SKILL.md',
          'skills/berry-execute/SKILL.md',
          'skills/berry-review/SKILL.md',
          'skills/berry-debug/SKILL.md',
        ];
        for (const relSkill of expectedSkills) {
          const absSkill = join(unpackedPkgDir, relSkill);
          expect(existsSync(absSkill), `Missing unpacked skill: ${relSkill}`).toBe(true);
          expect(readFileSync(absSkill, 'utf8').trim().length).toBeGreaterThan(0);
        }

        // 5. Dynamically import ONLY the unpacked standalone lib/index.js & lib/client.js
        const unpackedIndexPath = join(unpackedPkgDir, 'lib', 'index.js');
        const unpackedClientPath = join(unpackedPkgDir, 'lib', 'client.js');
        expect(existsSync(unpackedIndexPath)).toBe(true);
        expect(existsSync(unpackedClientPath)).toBe(true);

        hostMod = (await import(pathToFileURL(unpackedIndexPath).href)) as StandaloneHostModule;
        const clientMod = loadClassicClientBundle<StandaloneClientModule>(unpackedClientPath);

        expect(hostMod.name).toBe('dsh-berrycode');
        expect(hostMod.provide).toEqual(['berrycode']);
        expect(typeof hostMod.apply).toBe('function');
        expect(clientMod.name).toBe('dsh-berrycode-client');
        expect(clientMod.DOCK_SLOT_NAME).toBe('conversation.input.dock');

        // 6. Seed fresh temp Git repo + external $DSH_HOME
        mkdirSync(join(repoRoot, 'src'), { recursive: true });
        mkdirSync(join(repoRoot, 'tests'), { recursive: true });
        mkdirSync(dshHome, { recursive: true });

        writeFileSync(
          join(repoRoot, 'src', 'discount.mjs'),
          'export function applyDiscount(price) {\n  return price;\n}\n',
          'utf8',
        );
        writeFileSync(
          join(repoRoot, 'tests', 'discount.test.mjs'),
          [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            '',
            "test('applyDiscount applies percentage discount and rounds to 2 decimals', async () => {",
            "  const { applyDiscount } = await import(new URL('../src/discount.mjs', import.meta.url));",
            '  assert.equal(applyDiscount(100, 0.15), 85);',
            '  assert.equal(applyDiscount(49.99, 0.1), 44.99);',
            '  assert.equal(applyDiscount(20, 0), 20);',
            '});',
            '',
          ].join('\n'),
          'utf8',
        );

        gitSync(repoRoot, ['init', '-b', 'main']);
        gitSync(repoRoot, ['config', 'user.name', 'Berry Release Smoke']);
        gitSync(repoRoot, ['config', 'user.email', 'smoke@berrycode.local']);
        gitSync(repoRoot, ['add', '-A']);
        gitSync(repoRoot, ['commit', '-m', 'chore: seed standalone t2 smoke repo']);

        // 7. Wire unpacked host & client modules
        host = createStandaloneMockHost();
        const service = hostMod.apply(host.ctx, { dshHome });
        const state = hostMod.acquireRetainedState(hostMod.name).state;

        let mountedDock: StandaloneDockRegistration | null = null;
        clientMod.apply({
          conversation: {
            registerInputDock: (reg: StandaloneDockRegistration) => {
              mountedDock = reg;
            },
            submitCommand: () => {},
          },
        });
        expect(mountedDock).not.toBeNull();
        expect(mountedDock!.slot).toBe('conversation.input.dock');

        const sessionId = 'sess-standalone-t2-smoke';
        const agent: StandaloneAgent = { id: 'lead-standalone', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
        const execCtx: StandaloneExecCtx = { sessionId, workspaceRoot: repoRoot, agent };
        const renderDock = () => mountedDock!.render({ projection: service.getActiveRunSummary(sessionId) });

        // T0 baseline: zero latched tools, Dock hidden
        expect(host.visibleToolsFor(agent)).toEqual(['berry_plan']);
        expect(renderDock()).toBeNull();
        expect(clientMod.buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();

        // 8. Start /berry (T2 Deep-Track)
        const startReply = await host.runCommand('berry', '"Implement checkout discount helper"', execCtx);
        expect(startReply).toContain('Started T2 run');
        expect(host.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step']);

        const store = state.stores.get(repoRoot);
        expect(store).toBeDefined();
        expect(store!.dbPath.startsWith(dshHome)).toBe(true);
        expect(store!.dbPath.startsWith(repoRoot)).toBe(false);

        const t2ScopingDock = renderDock();
        expect(t2ScopingDock).not.toBeNull();
        expect(t2ScopingDock).toMatchObject({
          kind: 'berrycode-dock',
          singleLine: true,
          viewModel: {
            visible: true,
            badge: 'Berry T2',
            tone: 'scoping',
          },
        });

        const t2Preflight = await host.callTool('berry_plan', {
          action: 'preflight', evidence: ['The discount fixture specifies the rate and rounding to two decimal places'], blockingQuestions: [],
        }, execCtx);
        expect(t2Preflight.isError, String(t2Preflight.content)).toBe(false);
        expect(JSON.parse(t2Preflight.content)).toMatchObject({ ok: true, clarification: { status: 'closed' } });

        // 9. Lock plan via unpacked berry_plan
        const lockRes = JSON.parse(
          (
            await host.callTool(
              'berry_plan',
              {
                action: 'lock_plan',
                reqs: [
                  {
                    reqId: 'REQ-DISC-1',
                    kind: 'REQ',
                    statement: 'Implement applyDiscount(price, rate) rounded to 2 decimal places in src/discount.mjs',
                  },
                ],
                units: [
                  {
                    unitId: 'u-discount',
                    kind: 'task',
                    seq: 1,
                    wave: 1,
                    title: 'Implement discount helper',
                    reqIds: ['REQ-DISC-1'],
                    allowedWriteGlobs: ['src/discount.mjs'],
                  },
                ],
                oracles: [
                  {
                    oracleId: 'orc-discount',
                    reqIds: ['REQ-DISC-1'],
                    kind: 'unit',
                    argv: [process.execPath, '--test', 'tests/discount.test.mjs'],
                    lockedTestPaths: ['tests/discount.test.mjs'],
                    timeoutTier: 'fast_30s',
                  },
                ],
              },
              execCtx,
            )
          ).content,
        ) as { ok: boolean; state: string };

        expect(lockRes.ok).toBe(true);
        expect(lockRes.state).toBe('EXECUTING');

        // 10. Claim unit, write implementation, and execute real node --test oracle via submit_unit
        const claimRes = JSON.parse(
          (await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-discount' }, execCtx)).content,
        ) as { ok: boolean; status: string };
        expect(claimRes.ok).toBe(true);
        expect(claimRes.status).toBe('in_progress');

        const t2ExecDock = renderDock();
        expect(t2ExecDock).toMatchObject({
          kind: 'berrycode-dock',
          singleLine: true,
          viewModel: {
            visible: true,
            badge: 'Berry T2',
            tone: 'running',
          },
        });

        const discountImpl = [
          'export function applyDiscount(price, rate = 0) {',
          '  return Math.round(price * (1 - rate) * 100) / 100;',
          '}',
          '',
        ].join('\n');

        const writeRes = await host.dispatchTool(
          'write',
          { file_path: 'src/discount.mjs', content: discountImpl },
          execCtx,
          async () => {
            writeFileSync(join(repoRoot, 'src', 'discount.mjs'), discountImpl, 'utf8');
            return { isError: false, content: 'wrote src/discount.mjs' };
          },
        );
        expect(writeRes.isError).toBe(false);

        const submitRes = JSON.parse(
          (
            await host.callTool(
              'berry_step',
              { action: 'submit_unit', unitId: 'u-discount', changedPaths: ['src/discount.mjs'] },
              execCtx,
            )
          ).content,
        ) as {
          ok: boolean;
          unitStatus: string;
          state: string;
          receipts: Array<{ ok: boolean; exitCode: number; passedCount: number; failedCount: number }>;
        };

        expect(submitRes.ok).toBe(true);
        expect(submitRes.unitStatus).toBe('done');
        expect(submitRes.state).toBe('VERIFYING');
        expect(submitRes.receipts).toHaveLength(1);
        expect(submitRes.receipts[0]).toMatchObject({
          ok: true,
          exitCode: 0,
          failedCount: 0,
        });
        expect(submitRes.receipts[0]!.passedCount).toBeGreaterThanOrEqual(1);

        const t2VerifyDock = renderDock();
        expect(t2VerifyDock).toMatchObject({
          kind: 'berrycode-dock',
          singleLine: true,
          viewModel: {
            visible: true,
            badge: 'Berry T2',
            tone: 'verifying',
          },
        });

        // 11. Close Run (IDLE / completed) and verify Dock transitions T2 -> IDLE=null
        const closeRes = JSON.parse(
          (
            await host.callTool(
              'berry_step',
              { action: 'close', finalSummary: 'Standalone unpacked T2 discount helper verified via node --test.' },
              execCtx,
            )
          ).content,
        ) as { ok: boolean; state: string; outcome: string };

        expect(closeRes.ok).toBe(true);
        expect(closeRes.state).toBe('IDLE');
        expect(closeRes.outcome).toBe('completed');

        expect(renderDock()).toBeNull();
        expect(clientMod.buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();
        expect(host.visibleToolsFor(agent)).toEqual(['berry_plan']);

        // 12. Zero .dsh/berrycode inside the repo; external DB stays under $DSH_HOME
        expect(existsSync(join(repoRoot, '.dsh', 'berrycode'))).toBe(false);
        expect(existsSync(join(repoRoot, '.dsh'))).toBe(false);
        expect(existsSync(store!.dbPath)).toBe(true);
      } finally {
        host?.dispose();
        if (hostMod) {
          const retainerMap = (
            globalThis as Record<
              symbol,
              Map<string, { state?: { disposeAllStores?: () => void } }> | undefined
            >
          )[hostMod.HMR_RETAINER_SYMBOL];
          const bucket = retainerMap?.get(hostMod.name);
          bucket?.state?.disposeAllStores?.();
          retainerMap?.delete(hostMod.name);
        }
        for (const dir of [tmpPackDir, tmpUnpackDir, tmpWorkspaceParent]) {
          if (existsSync(dir)) {
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
  }, Math.round(harnessBudget(30000)));

  it('Scenario 2: Multi-Branch & Hidden Ref Isolation (refs/berrycode/crash/* never pollutes git branch --list or .git/info/exclude)', async () => {
    const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-smoke-multibranch-')));

    try {
      mkdirSync(join(repoRoot, 'src'), { recursive: true });
      mkdirSync(join(repoRoot, 'notes'), { recursive: true });

      // Seed main branch
      writeFileSync(join(repoRoot, 'src', 'core.ts'), 'export const branch = "main";\n', 'utf8');
      gitSync(repoRoot, ['init', '-b', 'main']);
      gitSync(repoRoot, ['config', 'user.name', 'Berry MultiBranch Smoke']);
      gitSync(repoRoot, ['config', 'user.email', 'multibranch@berrycode.local']);
      gitSync(repoRoot, ['add', '-A']);
      gitSync(repoRoot, ['commit', '-m', 'chore: initial main commit']);

      // Create feat-alpha branch
      gitSync(repoRoot, ['checkout', '-b', 'feat-alpha']);
      writeFileSync(join(repoRoot, 'src', 'alpha.ts'), 'export const alpha = 1;\n', 'utf8');
      gitSync(repoRoot, ['add', 'src/alpha.ts']);
      gitSync(repoRoot, ['commit', '-m', 'feat(alpha): seed alpha module']);
      const alphaHeadBefore = gitSync(repoRoot, ['rev-parse', 'HEAD']);

      // Create feat-beta branch from main
      gitSync(repoRoot, ['checkout', 'main']);
      gitSync(repoRoot, ['checkout', '-b', 'feat-beta']);
      writeFileSync(join(repoRoot, 'src', 'beta.ts'), 'export const beta = 2;\n', 'utf8');
      gitSync(repoRoot, ['add', 'src/beta.ts']);
      gitSync(repoRoot, ['commit', '-m', 'feat(beta): seed beta module']);

      // Switch back to feat-alpha and snapshot .git/info/exclude state
      gitSync(repoRoot, ['checkout', 'feat-alpha']);
      expect(gitSync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat-alpha');

      const excludePath = join(repoRoot, '.git', 'info', 'exclude');
      const excludeExistedBefore = existsSync(excludePath);
      const excludeContentBefore = excludeExistedBefore ? readFileSync(excludePath, 'utf8') : null;

      // Simulate mid-run crash on feat-alpha (dirty managed file, untracked managed file, human WIP, stale lock)
      writeFileSync(join(repoRoot, 'src', 'alpha.ts'), 'export const alpha = 999; // crashed partial edit\n', 'utf8');
      writeFileSync(join(repoRoot, 'src', 'alpha-temp.ts'), 'export const temp = true;\n', 'utf8');
      writeFileSync(join(repoRoot, 'notes', 'alpha-wip.txt'), 'human draft notes\n', 'utf8');

      const staleLockPath = join(repoRoot, '.git', 'index.lock');
      // W100：带已死 PID 的锁立即回收；这里用死 PID 模拟崩溃进程遗留的锁（无主锁则应等过 60s 年龄门槛）。
      writeFileSync(staleLockPath, 'pid=999999\n', 'utf8');
      const staleEpochSec = Date.now() / 1000 - 120;
      utimesSync(staleLockPath, staleEpochSec, staleEpochSec);

      const plan = await recoverCrashNonDestructively({
        repoRoot,
        runId: 'run-alpha-crash',
        state: 'EXECUTING',
        activeUnitId: 'u-alpha-1',
        managedPaths: ['src/alpha.ts', 'src/alpha-temp.ts'],
        preRunWipPaths: ['notes/alpha-wip.txt'],
        isPidAlive: () => false,
      });

      // Hidden crash ref created under refs/berrycode/crash/... and resolves to the crashed tree.
      // W99：ref 命名契约为 `<runId>/<毫秒>`；同毫秒并发时以 `<毫秒>-<pid>` 退避（create-only update-ref 防覆盖）。
      expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-alpha-crash\/[0-9]+(?:-[0-9]+)?$/);
      const crashCommitSha = gitSync(repoRoot, ['rev-parse', '--verify', plan.crashRef!]);
      expect(crashCommitSha).toMatch(/^[0-9a-f]{40,64}$/i);
      expect(gitSync(repoRoot, ['show', `${plan.crashRef!}:src/alpha.ts`])).toContain('crashed partial edit');
      expect(gitSync(repoRoot, ['show', `${plan.crashRef!}:src/alpha-temp.ts`])).toContain('temp = true');

      // HEAD stayed pinned on feat-alpha; managed files restored; human WIP preserved
      expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(alphaHeadBefore);
      expect(gitSync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat-alpha');
      expect(readFileSync(join(repoRoot, 'src', 'alpha.ts'), 'utf8')).toBe('export const alpha = 1;\n');
      expect(existsSync(join(repoRoot, 'src', 'alpha-temp.ts'))).toBe(false);
      expect(readFileSync(join(repoRoot, 'notes', 'alpha-wip.txt'), 'utf8')).toBe('human draft notes\n');
      expect(existsSync(staleLockPath)).toBe(false);

      // git branch --list contains ONLY main, feat-alpha, feat-beta (ZERO berrycode branches)
      const branchListRaw = gitSync(repoRoot, ['branch', '--list']);
      const branches = branchListRaw
        .split(/\r?\n/)
        .map((line) => line.replace(/^\*?\s+/, '').trim())
        .filter(Boolean)
        .sort();
      expect(branches).toEqual(['feat-alpha', 'feat-beta', 'main']);
      expect(branchListRaw.toLowerCase()).not.toContain('berrycode');

      // Hidden ref lives strictly under refs/berrycode/crash/ and NOT refs/heads/
      const headRefs = gitSync(repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      expect(headRefs).toEqual(['refs/heads/feat-alpha', 'refs/heads/feat-beta', 'refs/heads/main']);

      const crashRefs = gitSync(repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/berrycode/crash/'])
        .split(/\r?\n/)
        .filter(Boolean);
      expect(crashRefs).toContain(plan.crashRef!);

      // Switching to feat-beta works cleanly
      const switchRes = spawnSync('git', ['checkout', 'feat-beta'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(switchRes.status, `git checkout feat-beta failed:\n${switchRes.stderr}`).toBe(0);
      expect(gitSync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat-beta');
      expect(readFileSync(join(repoRoot, 'src', 'beta.ts'), 'utf8')).toBe('export const beta = 2;\n');
      expect(readFileSync(join(repoRoot, 'notes', 'alpha-wip.txt'), 'utf8')).toBe('human draft notes\n');

      // .git/info/exclude was NEVER modified
      expect(existsSync(excludePath)).toBe(excludeExistedBefore);
      if (excludeExistedBefore) {
        expect(readFileSync(excludePath, 'utf8')).toBe(excludeContentBefore);
      }
    } finally {
      if (existsSync(repoRoot)) {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    }
  });

  it('Scenario 3: Curia 2.7 Workspace Self-Integrity (check-docs.mjs --strict, --health, --links-to)', () => {
    expect(existsSync(CHECK_DOCS_SCRIPT)).toBe(true);
    const hasPrivateCuria = existsSync(join(REPO_ROOT, '.agents'));

    // 1. --strict: exit 0 and 0 warnings
    const strictArgs = hasPrivateCuria
      ? [CHECK_DOCS_SCRIPT, '--strict']
      : [CHECK_DOCS_SCRIPT, '--strict', 'README.md', 'README.en.md', 'docs/ARCHITECTURE.md', 'docs/ULTRACODE_SPEC.md', 'examples/README.md'];
    const strictRes = spawnSync(process.execPath, strictArgs, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });
    expect(strictRes.status, `--strict stderr:\n${strictRes.stderr}\nstdout:\n${strictRes.stdout}`).toBe(0);
    expect(strictRes.stderr.trim()).toBe('');
    expect(strictRes.stdout).toMatch(/告警\s+0\s+条/);
    if (!hasPrivateCuria) return;

    // 2. --health: exit 0, 10/10 upstream payloads, AGENTS.md linked, and symlink-ok across CLAUDE.md, .claude/skills, .codex/skills
    const healthRes = spawnSync(process.execPath, [CHECK_DOCS_SCRIPT, '--health'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });
    expect(healthRes.status, `--health stderr:\n${healthRes.stderr}\nstdout:\n${healthRes.stdout}`).toBe(0);
    expect(healthRes.stderr.trim()).toBe('');
    expect(healthRes.stdout).toContain('10/10');
    expect(healthRes.stdout).toContain('AGENTS.md：linked');
    expect(healthRes.stdout).toContain('CLAUDE.md=symlink-ok');
    expect(healthRes.stdout).toContain('.claude/skills=symlink-ok');
    expect(healthRes.stdout).toContain('.codex/skills=symlink-ok');

    // 3. --links-to: exit 0 and resolves inbound/outbound links for docs/ARCHITECTURE.md
    const linksToRes = spawnSync(process.execPath, [CHECK_DOCS_SCRIPT, '--links-to', 'docs/ARCHITECTURE.md'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });
    expect(linksToRes.status, `--links-to stderr:\n${linksToRes.stderr}\nstdout:\n${linksToRes.stdout}`).toBe(0);
    expect(linksToRes.stderr.trim()).toBe('');
    expect(linksToRes.stdout).toContain('链接关系（只读）：docs/ARCHITECTURE.md');
    expect(linksToRes.stdout).toContain('入链（');
  });
});
