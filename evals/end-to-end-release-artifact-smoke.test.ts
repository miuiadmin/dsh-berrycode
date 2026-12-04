import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { DshPreStepDecision, DshPreStepPayload } from '../packages/dsh-host/src/index.js';
import type { ClarificationView } from '../packages/dsh-host/src/tiered-clarification.js';

function loadClassicClientBundle<T>(bundlePath: string): T {
  let loaded: { readonly id: string; readonly factory: (req: (id: string) => unknown) => T } | undefined;
  runInNewContext(readFileSync(bundlePath, 'utf8'), {
    window: { __ModuleLoader__: { load(entry: typeof loaded) { loaded = entry; } } },
  });
  expect(loaded?.id).toBe('dsh-berrycode');
  return loaded!.factory(() => { throw new Error('unexpected external require'); });
}

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PACK_RELEASE_SCRIPT = join(REPO_ROOT, 'scripts', 'pack-release.mjs');
const HOST_PKG_DIR = join(REPO_ROOT, 'packages', 'dsh-host');
const CLI_PKG_DIR = join(REPO_ROOT, 'packages', 'cli');
const CHECK_DOCS_SRC = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

interface PackReleaseManifest {
  readonly version: string;
  readonly tag: string;
  readonly checksumFile: string;
  readonly files: readonly {
    readonly name: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
}

interface UnpackedPackageManifest {
  readonly name?: string;
  readonly version?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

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
  readonly execute: (
    args: Record<string, unknown>,
    exec: Record<string, unknown>,
  ) => Promise<StandaloneToolResult>;
}

interface StandaloneCommandDef {
  readonly name: string;
  readonly execute: (execCtx: StandaloneExecCtx, args: string) => Promise<string>;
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

interface UnpackedHostModule {
  readonly name: string;
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly PREFLIGHT_WORKFLOW_SCRIPT: string;
  readonly PREFLIGHT_WORKFLOW_META: Record<string, unknown>;
  readonly ASSESSMENT_WORKFLOW_SCRIPT: string;
  readonly ASSESSMENT_WORKFLOW_META: Record<string, unknown>;
  readonly apply: (
    ctx: Record<string, unknown>,
    config?: Record<string, unknown>,
  ) => {
    readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
  };
  readonly acquireRetainedState: (pluginName: string) => {
    readonly state: {
      readonly stores: Map<string, { readonly dbPath: string }>;
      readonly disposeAllStores: () => void;
    };
  };
  readonly isHostAttestedWorkflowId: (state: unknown, runId: string, workflowId: string) => boolean;
}

interface StandaloneDockViewModel {
  readonly visible: true;
  readonly tone: string;
  readonly badge: string;
  readonly text: string;
}

interface StandaloneDockDescriptor {
  readonly kind: string;
  readonly slot: string;
  readonly runId: string;
  readonly singleLine: boolean;
  readonly viewModel: StandaloneDockViewModel;
}

interface StandaloneDockRegistration {
  readonly id: string;
  readonly slot: string;
  readonly render: (props?: { readonly projection?: unknown }) => StandaloneDockDescriptor | null;
}

interface UnpackedClientModule {
  readonly name: string;
  readonly DOCK_SLOT_NAME: string;
  readonly PROJECTION_KEY: string;
  readonly apply: (ctx: Record<string, unknown>) => void;
  readonly buildDockViewModel: (projection: unknown) => StandaloneDockViewModel | null;
}

interface CliRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ExportJsonOutput {
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly curiaReportPath: string | null;
  readonly curiaNotePath: string | null;
  readonly durationMs: number;
  readonly eventChainValid: boolean;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(15000)),
  }).trim();
}

function collectTreeEntries(rootDir: string): {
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

function hasPathSegment(rootDir: string, absPath: string, segment: string): boolean {
  return relative(rootDir, absPath).split(sep).includes(segment);
}

function assertZeroRuntimeDeps(pkgJsonPath: string): void {
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as UnpackedPackageManifest;
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const deps = pkg[field] ?? {};
    expect(Object.keys(deps), `${pkgJsonPath} must have zero runtime ${field}`).toEqual([]);
  }
}

function parseToolJson<T>(res: StandaloneToolResult): T {
  return JSON.parse(res.content) as T;
}

function createStandaloneT3MockHost() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { def: StandaloneToolDef; when?: (agent?: StandaloneAgent) => boolean }>();
  const commandsMap = new Map<string, StandaloneCommandDef>();
  const guards: Array<(exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined> = [];
  const cleanups: Array<() => void> = [];
  const workflowCalls: WorkflowStartOpts[] = [];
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
        id: 'goal-release-interop',
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: {
      start: (opts: WorkflowStartOpts) => {
        workflowCalls.push(opts);
        return workflowHandler(opts);
      },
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
    leaf: () => Promise<StandaloneToolResult> | StandaloneToolResult,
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
    workflowCalls,
    setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle): void => {
      workflowHandler = fn;
    },
    emit: (event: string, ...args: unknown[]): void => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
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
    dispatchWriteTool: async (
      relPath: string,
      content: string,
      execCtx: StandaloneExecCtx,
    ): Promise<StandaloneToolResult> => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchAskUserTool: async (
      result: StandaloneToolResult,
      execCtx: StandaloneExecCtx,
    ): Promise<StandaloneToolResult> => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'ask_user_question',
        arguments: {},
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => result);
    },
    dispatchHumanClarificationReply: async (text: string, execCtx: StandaloneExecCtx): Promise<DshPreStepDecision> => {
      const payload: DshPreStepPayload = {
        agent: execCtx.agent, turn: 2, step: 1,
        messages: [{
          id: 'human-clarification-reply', role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text }],
        }],
      };
      const hooks = [...(listeners.get('agent/pre-step') ?? [])] as Array<
        (input: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>
      >;
      const next = async (): Promise<DshPreStepDecision> => {
        const hook = hooks.shift();
        return hook ? hook(payload, next) : { kind: 'enter', messages: payload.messages };
      };
      return next();
    },
    dispose: (): void => {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    },
  };
}

function invokeUnpackedCli(
  unpackedCliBin: string,
  args: readonly string[],
  cwd: string,
  dshHome: string,
  timeoutMs = 20_000,
): CliRunResult {
  const proc = spawnSync(process.execPath, ['--no-warnings', unpackedCliBin, ...args], {
    cwd,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
    },
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (proc.error) {
    throw proc.error;
  }
  expect(proc.signal, `Unpacked CLI terminated by signal for args [${args.join(' ')}]`).toBeNull();
  return {
    status: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

describe('End-to-End Release Artifact Binary-to-Binary Smoke', () => {
  it(
    'packs real GitHub Release tarballs, verifies OS SHA-256 checksums, extracts outside monorepo with zero node_modules/symlinks, and proves full T3 host <-> CLI binary interoperability',
    async () => {
      // 0. Verify prebuilt lib/ artifacts already exist before running --ignore-scripts
      expect(existsSync(PACK_RELEASE_SCRIPT), 'scripts/pack-release.mjs must exist').toBe(true);
      expect(existsSync(join(HOST_PKG_DIR, 'lib', 'index.js')), 'packages/dsh-host/lib/index.js must exist').toBe(true);
      expect(existsSync(join(HOST_PKG_DIR, 'lib', 'client.js')), 'packages/dsh-host/lib/client.js must exist').toBe(true);
      expect(existsSync(join(CLI_PKG_DIR, 'lib', 'bin.js')), 'packages/cli/lib/bin.js must exist').toBe(true);
      expect(existsSync(CHECK_DOCS_SRC), '.agents/tools/check-docs.mjs must exist').toBe(true);

      const hostPkg = JSON.parse(readFileSync(join(HOST_PKG_DIR, 'package.json'), 'utf8')) as { version: string };
      const cliPkg = JSON.parse(readFileSync(join(CLI_PKG_DIR, 'package.json'), 'utf8')) as { version: string };
      expect(hostPkg.version).toBe(cliPkg.version);
      const version = hostPkg.version;
      const releaseTag = `v${version}`;
      const hostTgzName = `dsh-berrycode-${version}.tgz`;
      const cliTgzName = `berrycode-cli-${version}.tgz`;

      const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-release-interop-')));
      const tmpRelease = join(tmpRoot, 'release');
      const tmpUnpack = join(tmpRoot, 'unpack');
      const tmpHostUnpack = join(tmpUnpack, 'host');
      const tmpCliUnpack = join(tmpUnpack, 'cli');
      const repoRoot = join(tmpRoot, 'repo');
      const dshHome = join(tmpRoot, 'dsh-home');

      let host: ReturnType<typeof createStandaloneT3MockHost> | undefined;
      let hostMod: UnpackedHostModule | undefined;

      try {
        expect(tmpRoot.startsWith(REPO_ROOT)).toBe(false);

        // 1. Run scripts/pack-release.mjs --out <tmpRelease> --tag v<ver> --ignore-scripts
        const packProc = spawnSync(
          process.execPath,
          [PACK_RELEASE_SCRIPT, '--out', tmpRelease, '--tag', releaseTag, '--ignore-scripts'],
          {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            timeout: Math.round(harnessBudget(25000)),
          },
        );
        expect(packProc.error, `pack-release.mjs spawn error: ${String(packProc.error)}`).toBeUndefined();
        expect(packProc.signal).toBeNull();
        expect(
          packProc.status,
          `pack-release.mjs failed:\nSTDOUT:\n${packProc.stdout}\nSTDERR:\n${packProc.stderr}`,
        ).toBe(0);

        const manifest = JSON.parse(packProc.stdout) as PackReleaseManifest;
        expect(manifest.version).toBe(version);
        expect(manifest.tag).toBe(releaseTag);
        expect(manifest.checksumFile).toBe('SHA256SUMS.txt');
        expect(manifest.files.map((f) => f.name).sort()).toEqual([cliTgzName, hostTgzName].sort());

        const hostTgzPath = join(tmpRelease, hostTgzName);
        const cliTgzPath = join(tmpRelease, cliTgzName);
        const checksumPath = join(tmpRelease, 'SHA256SUMS.txt');
        expect(existsSync(hostTgzPath)).toBe(true);
        expect(existsSync(cliTgzPath)).toBe(true);
        expect(existsSync(checksumPath)).toBe(true);
        expect(statSync(hostTgzPath).size).toBeGreaterThan(0);
        expect(statSync(cliTgzPath).size).toBeGreaterThan(0);

        // 2. Verify SHA256SUMS.txt via real OS checksum verifier (shasum -a 256 -c on macOS / sha256sum -c on Linux)
        const checksumCmd = process.platform === 'darwin' ? 'shasum' : 'sha256sum';
        const checksumArgs =
          process.platform === 'darwin' ? ['-a', '256', '-c', 'SHA256SUMS.txt'] : ['-c', 'SHA256SUMS.txt'];
        const checksumProc = spawnSync(checksumCmd, checksumArgs, {
          cwd: tmpRelease,
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(15000)),
        });
        expect(checksumProc.error, `OS checksum verifier spawn error: ${String(checksumProc.error)}`).toBeUndefined();
        expect(checksumProc.signal).toBeNull();
        expect(
          checksumProc.status,
          `${checksumCmd} ${checksumArgs.join(' ')} failed:\nSTDOUT:\n${checksumProc.stdout}\nSTDERR:\n${checksumProc.stderr}`,
        ).toBe(0);
        expect(checksumProc.stdout).toContain(`${hostTgzName}: OK`);
        expect(checksumProc.stdout).toContain(`${cliTgzName}: OK`);

        // 3. Extract BOTH release tarballs outside monorepo and verify ZERO node_modules and ZERO symlinks
        mkdirSync(tmpHostUnpack, { recursive: true });
        mkdirSync(tmpCliUnpack, { recursive: true });

        execFileSync('tar', ['-xzf', hostTgzPath, '-C', tmpHostUnpack], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: Math.round(harnessBudget(15000)),
        });
        execFileSync('tar', ['-xzf', cliTgzPath, '-C', tmpCliUnpack], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: Math.round(harnessBudget(15000)),
        });

        const unpackTree = collectTreeEntries(tmpUnpack);
        expect(unpackTree.symlinks, 'Zero symlinks may exist anywhere in unpacked release artifacts').toEqual([]);
        expect(
          [...unpackTree.dirs, ...unpackTree.files].some((p) => hasPathSegment(tmpUnpack, p, 'node_modules')),
          'Zero node_modules may exist anywhere in unpacked release artifacts',
        ).toBe(false);

        const unpackedHostIndex = join(tmpHostUnpack, 'package', 'lib', 'index.js');
        const unpackedHostClient = join(tmpHostUnpack, 'package', 'lib', 'client.js');
        const unpackedCliBin = join(tmpCliUnpack, 'package', 'lib', 'bin.js');
        expect(existsSync(unpackedHostIndex)).toBe(true);
        expect(existsSync(unpackedHostClient)).toBe(true);
        expect(existsSync(unpackedCliBin)).toBe(true);
        assertZeroRuntimeDeps(join(tmpHostUnpack, 'package', 'package.json'));
        assertZeroRuntimeDeps(join(tmpCliUnpack, 'package', 'package.json'));

        // 4. Dynamically import unpacked host lib/index.js & evaluate classic-script lib/client.js outside the monorepo
        hostMod = (await import(/* @vite-ignore */ pathToFileURL(unpackedHostIndex).href)) as UnpackedHostModule;
        const clientMod = loadClassicClientBundle<UnpackedClientModule>(unpackedHostClient);

        expect(hostMod.name).toBe('dsh-berrycode');
        expect(hostMod.provide).toEqual(['berrycode']);
        expect(clientMod.name).toBe('dsh-berrycode-client');
        expect(clientMod.DOCK_SLOT_NAME).toBe('conversation.input.dock');

        // Seed fresh isolated temp Git repo + external $DSH_HOME + sentinel .git/hooks/pre-commit
        mkdirSync(join(repoRoot, 'src'), { recursive: true });
        mkdirSync(join(repoRoot, 'tests'), { recursive: true });
        mkdirSync(dshHome, { recursive: true });

        writeFileSync(
          join(repoRoot, 'src', 'pricing.mjs'),
          'export function computeInvoiceTotal(subtotal) {\n  return subtotal;\n}\n',
          'utf8',
        );
        writeFileSync(
          join(repoRoot, 'tests', 'pricing.test.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "import test from 'node:test';",
            '',
            "test('computeInvoiceTotal computes subtotal plus tax rounded to 2 decimals', async () => {",
            "  const { computeInvoiceTotal } = await import(new URL('../src/pricing.mjs', import.meta.url));",
            '  assert.equal(computeInvoiceTotal(100, 0.08), 108);',
            '  assert.equal(computeInvoiceTotal(19.99, 0.075), 21.49);',
            '  assert.equal(computeInvoiceTotal(50, 0), 50);',
            '});',
            '',
          ].join('\n'),
          'utf8',
        );

        gitSync(repoRoot, ['init', '-b', 'main']);
        gitSync(repoRoot, ['config', 'user.name', 'Berry Release Interop']);
        gitSync(repoRoot, ['config', 'user.email', 'release-interop@berrycode.local']);

        const hooksDir = join(repoRoot, '.git', 'hooks');
        mkdirSync(hooksDir, { recursive: true });
        const preCommitPath = join(hooksDir, 'pre-commit');
        const customHookBody = '#!/bin/sh\necho release-interop-custom-hook\n';
        writeFileSync(preCommitPath, customHookBody, 'utf8');
        const hooksBefore = readdirSync(hooksDir).sort();

        gitSync(repoRoot, ['add', '-A']);
        gitSync(repoRoot, ['commit', '-m', 'chore: seed isolated T3 interop repo']);

        // Wire unpacked host + client Dock registration
        host = createStandaloneT3MockHost();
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

        const sessionId = 'sess-release-interop-t3';
        const leadAgent: StandaloneAgent = {
          id: 'lead-release-interop',
          sessionId,
          workspaceRoot: repoRoot,
          cwd: repoRoot,
        };
        const execCtx: StandaloneExecCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };
        const renderDock = (): StandaloneDockDescriptor | null =>
          mountedDock!.render({ projection: service.getActiveRunSummary(sessionId) });

        // T0 baseline: zero latched tools and hidden Dock
        expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan']);
        expect(renderDock()).toBeNull();

        // Start real T3 UltraCode run via /berry ultracode
        const startReply = await host.runCommand(
          'berry',
          'ultracode "Implement invoice pricing calculator" --budget 15 --hours 2',
          execCtx,
        );
        expect(startReply).toContain('Started T3 run');
        expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

        const activeSummary = service.getActiveRunSummary(sessionId);
        expect(activeSummary).not.toBeNull();
        const runId = String(activeSummary!.runId);
        expect(runId.length).toBeGreaterThan(0);
        expect(activeSummary!.tier).toBe(3);
        expect(activeSummary!.state).toBe('SCOPING');

        const hostStore = state.stores.get(repoRoot);
        expect(hostStore).toBeDefined();
        expect(hostStore!.dbPath.startsWith(dshHome)).toBe(true);
        expect(hostStore!.dbPath.startsWith(repoRoot)).toBe(false);
        expect(existsSync(hostStore!.dbPath)).toBe(true);

        // Stage 0: Preflight workflow (agentsStarted: 4)
        host.setWorkflowHandler(async (opts) => {
          expect(opts.script).toBe(hostMod!.PREFLIGHT_WORKFLOW_SCRIPT);
          expect(opts.meta).toEqual(hostMod!.PREFLIGHT_WORKFLOW_META);
          for (let i = 1; i <= 3; i += 1) {
            host.emit('session/event', { type: 'tool/executed', agentId: `pf-endtoendre686-reader-${i}`, toolName: 'read', payload: { callId: `pf-endtoendre686-read-${i}` } });
          }
          return {
            id: 'wf-preflight-release-interop',
            agentsStarted: 4,
            result: Promise.resolve({
              codebaseSummary: 'Mapped src/pricing.mjs and tests/pricing.test.mjs.',
              candidateRequirements: [
                {
                  id: 'REQ-1',
                  kind: 'REQ',
                  statement: 'Compute subtotal + tax rounded to 2 decimal places in src/pricing.mjs',
                  source: 'objective',
                },
              ],
              autoResolvedDecisions: [
                { topic: 'Test runner', decision: 'node --test', evidence: 'tests/pricing.test.mjs:1' },
              ],
              blockingQuestions: [
                {
                  id: 'Q1',
                  header: 'Rounding Mode',
                  question: 'Should invoice totals round to nearest cent (2 decimal places)?',
                  recommendedOptionId: 'A',
                  options: [
                    { id: 'A', label: 'Yes', description: 'Standard half-up cent rounding' },
                    { id: 'B', label: 'No', description: 'Return unrounded floating point value' },
                  ],
                },
              ],
            }),
          };
        });

        const preflightRes = await host.callTool('berry_plan', { action: 'preflight' }, execCtx);
        expect(preflightRes.isError, preflightRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; workflowId: string }>(preflightRes)).toMatchObject({
          ok: true,
          workflowId: 'wf-preflight-release-interop',
        });

        // Stage 1: Reject a synthetic tool answer, then record an authenticated human text choice
        await host.dispatchAskUserTool(
          {
            isError: false,
            content: JSON.stringify({
              status: 'answered',
              answers: [{ id: 'Q1', selected: ['Yes (Recommended)'], custom: 'Round totals to 2 decimals' }],
            }),
          },
          execCtx,
        );

        const round = parseToolJson<{ clarification: ClarificationView }>(preflightRes).clarification;
        expect(round).toMatchObject({ status: 'awaiting', questions: [{ id: 'Q1' }] });
        if (round.status !== 'awaiting') throw new Error('Expected an awaiting clarification round');

        // A synthetic tool result and model-authored items cannot settle the round.
        const forged = await host.callTool('berry_plan', {
          action: 'record_clarification', items: [{ reqId: 'CLAR-FORGED', statement: 'Model-authored choice' }],
        }, execCtx);
        expect(forged.isError, forged.content).toBe(true);
        expect(parseToolJson<{ code: string; detail: string }>(forged)).toMatchObject({
          code: 'GUARD_BLOCKED', detail: expect.stringContaining('model-authored CLAR items'),
        });
        const stillAwaiting = await host.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
        expect(stillAwaiting.isError, stillAwaiting.content).toBe(false);
        expect(parseToolJson<{ clarification: ClarificationView }>(stillAwaiting).clarification).toEqual(round);

        // Explicit user-origin text passes through the registered host ingress, not the model tool.
        const reply = await host.dispatchHumanClarificationReply(`berry reply ${round.roundId} Q1=A`, execCtx);
        expect(reply).toMatchObject({ kind: 'enter', messages: [{ source: { kind: 'dsh-berrycode' } }] });
        const clarRes = await host.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
        expect(clarRes.isError, clarRes.content).toBe(false);
        const closed = parseToolJson<{ clarification: ClarificationView }>(clarRes).clarification;
        expect(closed).toMatchObject({ status: 'closed', clarityReqIds: [`CLAR-${runId}-${activeSummary!.objectiveRevision}-Q1`] });
        if (closed.status !== 'closed') throw new Error('Expected a host-closed clarification');
        const clarReqId = closed.clarityReqIds[0]!;

        // Stage 2: lock_plan with REQ-1, u-1, and real node --test oracle
        const lockRes = await host.callTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [
              {
                reqId: 'REQ-1',
                kind: 'REQ',
                statement: 'Implement computeInvoiceTotal(subtotal, taxRate) rounded to 2 decimals in src/pricing.mjs',
              },
            ],
            units: [
              {
                unitId: 'u-1',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Implement invoice pricing calculator',
                reqIds: ['REQ-1', clarReqId],
                dependsOn: [],
                allowedWriteGlobs: ['src/pricing.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-pricing',
                reqIds: ['REQ-1', clarReqId],
                kind: 'unit',
                argv: [process.execPath, '--test', 'tests/pricing.test.mjs'],
                lockedTestPaths: ['tests/pricing.test.mjs'],
                timeoutTier: 'fast_30s',
              },
            ],
          },
          execCtx,
        );
        expect(lockRes.isError, lockRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; state: string }>(lockRes)).toMatchObject({
          ok: true,
          state: 'EXECUTING',
        });

        // Claim u-1, write implementation through firewall hooks, and complete u-1 with real node --test + V8 coverage
        const claimRes = await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx);
        expect(claimRes.isError, claimRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; status: string }>(claimRes)).toMatchObject({
          ok: true,
          status: 'in_progress',
        });

        const pricingImpl = [
          'export function computeInvoiceTotal(subtotal, taxRate = 0) {',
          '  const gross = subtotal * (1 + taxRate);',
          '  return Math.round((gross + Number.EPSILON) * 100) / 100;',
          '}',
          '',
        ].join('\n');
        const writeRes = await host.dispatchWriteTool('src/pricing.mjs', pricingImpl, execCtx);
        expect(writeRes.isError, writeRes.content).toBe(false);

        const submitRes = await host.callTool(
          'berry_step',
          {
            action: 'submit_unit',
            unitId: 'u-1',
            changedPaths: ['src/pricing.mjs'],
            enforceCoverage: true,
            minCoverage: 0.8,
          },
          execCtx,
        );
        expect(submitRes.isError, submitRes.content).toBe(false);
        const submitBody = parseToolJson<{
          ok: boolean;
          unitId: string;
          unitStatus: string;
          state: string;
          receipts: Array<{
            ok: boolean;
            exitCode: number | null;
            passedCount: number;
            failedCount: number;
            coveredPaths: string[];
            v8DiffCoverage: number | null;
          }>;
        }>(submitRes);
        expect(submitBody.ok).toBe(true);
        expect(submitBody.unitId).toBe('u-1');
        expect(submitBody.unitStatus).toBe('done');
        expect(submitBody.state).toBe('VERIFYING');
        expect(submitBody.receipts).toHaveLength(1);
        expect(submitBody.receipts[0]).toMatchObject({
          ok: true,
          exitCode: 0,
          failedCount: 0,
        });
        expect(submitBody.receipts[0]!.passedCount).toBeGreaterThanOrEqual(1);
        expect(submitBody.receipts[0]!.v8DiffCoverage).not.toBeNull();
        expect(submitBody.receipts[0]!.v8DiffCoverage!).toBeGreaterThanOrEqual(0.8);
        expect(submitBody.receipts[0]!.coveredPaths).toContain('src/pricing.mjs');

        // Record an active debt note (`debt-release-interop`) via unpacked berry_recall
        const debtRecordRes = await host.callTool(
          'berry_recall',
          {
            action: 'record_debt',
            scopePath: 'src/pricing.mjs',
            title: 'debt-release-interop',
            summary: 'Temporary floating-point rounding helper tracked for binary-to-binary release interop',
            ceiling: 'v0.2.0',
            upgradePlan: 'Replace with integer minor-unit currency calculator in v0.2.0',
          },
          execCtx,
        );
        expect(debtRecordRes.isError, debtRecordRes.content).toBe(false);
        const debtRecordBody = parseToolJson<{ ok: boolean; noteId: string; kind: string; title: string }>(
          debtRecordRes,
        );
        expect(debtRecordBody.ok).toBe(true);
        expect(debtRecordBody.kind).toBe('debt');
        expect(debtRecordBody.title).toBe('debt-release-interop');

        // Verify compiled Dock renders active `T3 · VERIFYING`
        const verifyingDock = renderDock();
        expect(verifyingDock).not.toBeNull();
        expect(verifyingDock).toMatchObject({
          kind: 'berrycode-dock',
          slot: 'conversation.input.dock',
          runId,
          singleLine: true,
          viewModel: {
            visible: true,
            badge: 'Berry T3',
            tone: 'verifying',
          },
        });
        expect(verifyingDock!.viewModel.text).toContain('T3 · VERIFYING');
        expect(verifyingDock!.viewModel.text).not.toContain('\n');

        // 5a. Active state binary-to-binary interop: invoke UNPACKED CLI `status` and `debt`
        const activeStatusCli = invokeUnpackedCli(unpackedCliBin, ['status'], repoRoot, dshHome);
        expect(activeStatusCli.status, activeStatusCli.stderr).toBe(0);
        expect(activeStatusCli.stderr).toBe('');
        expect(activeStatusCli.stdout).toContain(`run=${runId}`);
        expect(activeStatusCli.stdout).toContain('state=VERIFYING');
        expect(activeStatusCli.stdout).toContain('tier=T3');
        expect(activeStatusCli.stdout).toMatch(/sentinel=(?:OK|PINNED@open)/);

        const activeDebtCli = invokeUnpackedCli(unpackedCliBin, ['debt'], repoRoot, dshHome);
        expect(activeDebtCli.status, activeDebtCli.stderr).toBe(0);
        expect(activeDebtCli.stderr).toBe('');
        expect(activeDebtCli.stdout).toContain('Active debt ledger (1):');
        expect(activeDebtCli.stdout).toContain(debtRecordBody.noteId);
        expect(activeDebtCli.stdout).toContain('debt-release-interop');

        // 5b. Close Run via unpacked host (P1-P4 assess -> close -> IDLE / completed, Dock=null)
        host.setWorkflowHandler(async (opts) => {
          expect(opts.script).toBe(hostMod!.ASSESSMENT_WORKFLOW_SCRIPT);
          expect(opts.meta).toEqual(hostMod!.ASSESSMENT_WORKFLOW_META);
          host!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-req-release',
            toolName: 'read',
            payload: { callId: 'release-aud-1' },
          });
          host!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-ev-release',
            toolName: 'grep',
            payload: { callId: 'release-aud-2' },
          });
          return {
            id: 'wf-final-release-interop',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'READY_FOR_100PCT_CLOSEOUT',
              requirementAudit: [
                { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:1', evidenceSymbol: 'computeInvoiceTotal', gap: '' },
                { reqId: clarReqId, status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:3', evidenceSymbol: 'computeInvoiceTotal', gap: '' },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        });

        const assessRes = await host.callTool(
          'berry_step',
          { action: 'assess', checkpoint: 'final_100pct' },
          execCtx,
        );
        expect(assessRes.isError, assessRes.content).toBe(false);
        expect(
          parseToolJson<{ ok: boolean; verdict: string; workflowId: string }>(assessRes),
        ).toMatchObject({
          ok: true,
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          workflowId: 'wf-final-release-interop',
        });
        expect(hostMod.isHostAttestedWorkflowId(state, runId, 'wf-final-release-interop')).toBe(true);

        const closeRes = await host.callTool(
          'berry_step',
          {
            action: 'close',
            finalSummary: 'Unpacked release tarball T3 host <-> CLI interoperability verified.',
          },
          execCtx,
        );
        expect(closeRes.isError, closeRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; runId: string; state: string; outcome: string }>(closeRes)).toMatchObject({
          ok: true,
          runId,
          state: 'IDLE',
          outcome: 'completed',
        });

        expect(renderDock()).toBeNull();
        expect(clientMod.buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();
        expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan']);

        // 5c. Post-close state binary-to-binary interop: check, status, export --json, selftest
        const checkCli = invokeUnpackedCli(unpackedCliBin, ['check'], repoRoot, dshHome);
        expect(checkCli.status, `${checkCli.stdout}\n${checkCli.stderr}`).toBe(0);
        expect(checkCli.stderr).toBe('');
        expect(checkCli.stdout).toContain('PASS');

        const postCloseStatusCli = invokeUnpackedCli(unpackedCliBin, ['status'], repoRoot, dshHome);
        expect(postCloseStatusCli.status, postCloseStatusCli.stderr).toBe(0);
        expect(postCloseStatusCli.stderr).toBe('');
        expect(postCloseStatusCli.stdout).toContain('IDLE');
        expect(postCloseStatusCli.stdout).toMatch(/sentinel=(?:OK|PINNED@open)/);

        const exportCli = invokeUnpackedCli(unpackedCliBin, ['export', '--json'], repoRoot, dshHome);
        expect(exportCli.status, exportCli.stderr).toBe(0);
        expect(exportCli.stderr).toBe('');
        const exported = JSON.parse(exportCli.stdout) as ExportJsonOutput;
        expect(exported.eventChainValid).toBe(true);
        expect(exported.jsonPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
        expect(exported.mdPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
        expect(existsSync(exported.jsonPath)).toBe(true);
        expect(existsSync(exported.mdPath)).toBe(true);

        const flightJson = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as {
          run: { runId: string; tier: number; state: string; outcome: string | null };
          eventChain: { valid: boolean; count: number };
          ledgerNotes: Array<{ noteId: string; title: string; status: string }>;
        };
        expect(flightJson.run.runId).toBe(runId);
        expect(flightJson.run.tier).toBe(3);
        expect(flightJson.run.state).toBe('IDLE');
        expect(flightJson.run.outcome).toBe('completed');
        expect(flightJson.eventChain.valid).toBe(true);
        expect(flightJson.eventChain.count).toBeGreaterThanOrEqual(6);
        expect(
          flightJson.ledgerNotes.some(
            (n) => n.noteId === debtRecordBody.noteId && n.title === 'debt-release-interop' && n.status === 'active',
          ),
        ).toBe(true);

        // Provide .agents/tools/check-docs.mjs in repoRoot for unpacked CLI selftest Leg 12 (verifying selftest does not mutate repo)
        const checkDocsDst = join(repoRoot, '.agents', 'tools', 'check-docs.mjs');
        mkdirSync(dirname(checkDocsDst), { recursive: true });
        copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
        const gitStatusBeforeSelftest = gitSync(repoRoot, ['status', '--porcelain']);

        const selftestCli = invokeUnpackedCli(unpackedCliBin, ['selftest'], repoRoot, dshHome, 25_000);
        expect(selftestCli.status, `${selftestCli.stdout}\n${selftestCli.stderr}`).toBe(0);
        expect(selftestCli.stderr).toBe('');
        expect(selftestCli.stdout).toContain('PASS (17/17)');
        expect(gitSync(repoRoot, ['status', '--porcelain'])).toBe(gitStatusBeforeSelftest);

        // 5d. Verify ZERO .dsh/berrycode or .git/hooks/ modifications inside the temp Git repo
        expect(existsSync(join(repoRoot, '.dsh', 'berrycode'))).toBe(false);
        expect(existsSync(join(repoRoot, '.dsh'))).toBe(false);
        expect(readdirSync(hooksDir).sort()).toEqual(hooksBefore);
        expect(readFileSync(preCommitPath, 'utf8')).toBe(customHookBody);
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
        if (existsSync(tmpRoot)) {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
  }, Math.round(harnessBudget(45000)));
});
